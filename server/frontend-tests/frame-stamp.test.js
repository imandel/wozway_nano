import { describe, expect, test } from 'bun:test';
import { crc8, stampCrc, stampBlockSize, stampPitches, readFrameStamp, drawFrameStamp, decodeStampBlocks, stampDelta, STAMP_COLUMNS, STAMP_ROWS } from '../frontend/frame-stamp.js';
import { STAMP_FRAGMENT_SHADER } from '../frontend/packed-viewer.js';

// Deterministic noise so failures reproduce.
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function scene(width, height, seed = 1) {
    // A busy camera-like background: gradients plus texture, never flat.
    const r = rng(seed), out = new Uint8Array(width * height), sx = Float32Array.from({ length: width }, (_, x) => Math.sin(x / 37 + seed));
    for (let y = 0; y < height; y++) { const cy = 60 * Math.cos(y / 23 + seed); for (let x = 0; x < width; x++)
        out[y * width + x] = Math.max(0, Math.min(255, 90 + sx[x] * cy + 40 * r())); }
    return out;
}
function boxBlur(src, width, height, radius) {
    const tmp = new Float32Array(width * height), out = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        let s = 0, n = 0; for (let k = -radius; k <= radius; k++) { const xx = x + k; if (xx >= 0 && xx < width) { s += src[y * width + xx]; n++; } }
        tmp[y * width + x] = s / n;
    }
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        let s = 0, n = 0; for (let k = -radius; k <= radius; k++) { const yy = y + k; if (yy >= 0 && yy < height) { s += tmp[yy * width + x]; n++; } }
        out[y * width + x] = Math.round(s / n);
    }
    return out;
}
/** Area-average resample (what a decent scaler does to a downscaled WebRTC layer). */
function resize(src, width, height, w2, h2) {
    const out = new Uint8Array(w2 * h2), sx = width / w2, sy = height / h2;
    for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
        let s = 0, n = 0;
        for (let yy = Math.floor(y * sy); yy < Math.min(height, Math.ceil((y + 1) * sy)); yy++)
            for (let xx = Math.floor(x * sx); xx < Math.min(width, Math.ceil((x + 1) * sx)); xx++) { s += src[yy * width + xx]; n++; }
        out[y * w2 + x] = Math.round(s / n);
    }
    return out;
}
/** Codec-like damage: limited-range luma (16–235), ringing-ish noise, 8×8 block quantization of the mean. */
function degrade(src, width, height, seed = 7, noise = 12) {
    const r = rng(seed), out = new Uint8Array(src.length);
    for (let by = 0; by < height; by += 8) for (let bx = 0; bx < width; bx += 8) {
        const offset = Math.round((r() - .5) * 6); // per-block DC error
        for (let y = by; y < Math.min(height, by + 8); y++) for (let x = bx; x < Math.min(width, bx + 8); x++) {
            const v = 16 + src[y * width + x] * 219 / 255 + offset + (r() - .5) * 2 * noise;
            out[y * width + x] = Math.max(0, Math.min(255, Math.round(v)));
        }
    }
    return out;
}
function stamped(width, height, stamp, seed) {
    const frame = scene(width, height, seed);
    drawFrameStamp(frame, width, height, stamp);
    return frame;
}

describe('frame stamp format', () => {
    test('CRC-8/SMBUS check value and the spec vectors', () => {
        expect(crc8([...'123456789'].map(c => c.charCodeAt(0)))).toBe(0xF4);
        expect(stampCrc(0x00000000)).toBe(0x00);
        expect(stampCrc(0x12345678)).toBe(0x1C);
        expect(stampCrc(0xFFFFFFFF)).toBe(0xDE);
    });
    test('block size: round(H/60) half up, unreadable below 210 px', () => {
        expect([960, 1328, 832, 640, 720, 480, 270, 240, 210, 209, 0, NaN].map(stampBlockSize)).toEqual([16, 22, 14, 11, 12, 8, 5, 4, 4, 0, 0, 0]);
    });
    test('bit layout: sync row, then stamp and CRC MSB first, row-major (spec vector 0x12345678)', () => {
        const frame = new Uint8Array(1920 * 960);
        drawFrameStamp(frame, 1920, 960, 0x12345678);
        const rows = [];
        for (let r = 0; r < STAMP_ROWS; r++) {
            let bits = '';
            for (let c = 0; c < STAMP_COLUMNS; c++) bits += frame[(r * 16 + 8) * 1920 + c * 16 + 8] ? '1' : '0';
            rows.push(bits);
        }
        expect(rows).toEqual(['10101010', '00010010', '00110100', '01010110', '01111000', '00011100']);
        expect(frame[96 * 1920]).toBe(0); expect(frame[128]).toBe(0); // nothing outside the 128×96 region
    });
    test('stampDelta is forward distance on the 32-bit clock, across the wrap', () => {
        expect(stampDelta(100, 300)).toBe(200);
        expect(stampDelta(0xFFFFFF00, 0x40)).toBe(0x140);
        expect(stampDelta(300, 100)).toBe(4294967096);
    });
});

describe('reading', () => {
    const stamps = [0, 0x12345678, 0xFFFFFFFF, 0x80000001, 3141592653, 1796345239011 % 4294967296];
    test('round trip at every transmitted size, grey and RGBA', () => {
        for (const [w, h] of [[1920, 960], [2656, 1328], [1664, 832], [1280, 640]]) for (const stamp of stamps) {
            const frame = stamped(w, h, stamp, stamp & 0xff);
            expect(readFrameStamp(frame, w, h)).toBe(stamp);
            const rgba = new Uint8Array(w * h * 4);
            for (let i = 0; i < w * h; i++) { rgba[4 * i] = rgba[4 * i + 1] = rgba[4 * i + 2] = frame[i]; rgba[4 * i + 3] = 255; }
            expect(readFrameStamp(rgba, w, h, { channels: 4 })).toBe(stamp);
        }
    });
    test('the corner region alone is enough when the frame height is given', () => {
        const frame = stamped(1920, 960, 0x12345678), region = new Uint8Array(128 * 96);
        for (let y = 0; y < 96; y++) region.set(frame.subarray(y * 1920, y * 1920 + 128), y * 128);
        expect(readFrameStamp(region, 128, 96, { frameHeight: 960 })).toBe(0x12345678);
        expect(readFrameStamp(region, 128, 96)).toBeNull(); // b from a 96-px "frame" is 0
    });
    test('survives blur, limited range, noise and block errors (H.264-like), and WebRTC downscales', () => {
        for (const stamp of stamps.slice(0, 4)) {
            const frame = degrade(boxBlur(stamped(1920, 960, stamp, 3), 1920, 960, 3), 1920, 960, stamp & 0xffff);
            expect(readFrameStamp(frame, 1920, 960)).toBe(stamp);
            for (const [w, h] of [[1440, 720], [960, 480], [1280, 640], [720, 360], [480, 240]])
                expect(readFrameStamp(degrade(resize(frame, 1920, 960, w, h), w, h, 5, 8), w, h)).toBe(stamp);
            const full = boxBlur(stamped(2656, 1328, stamp, 4), 2656, 1328, 2);
            for (const [w, h] of [[1992, 996], [1328, 664], [996, 498], [664, 332]]) expect(readFrameStamp(degrade(resize(full, 2656, 1328, w, h), w, h, 3, 6), w, h)).toBe(stamp);
        }
    });
    test('never guesses: unstamped, damaged, low-contrast and too-small frames give null', () => {
        const r = rng(99);
        // The reader only looks at the corner: 2000 camera-like corners of a 960-px frame.
        for (let i = 0; i < 2000; i++) expect(readFrameStamp(scene(128, 96, i + 1), 128, 96, { frameHeight: 960 })).toBeNull();
        let accepted = 0;
        for (let i = 0; i < 200; i++) { // random block patterns with a valid sync row: CRC must reject almost all
            const frame = new Uint8Array(256 * 240);
            drawFrameStamp(frame, 256, 240, 0); // sync row
            for (let b = 8; b < 48; b++) if (r() < .5) for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) frame[(Math.floor(b / 8) * 4 + y) * 256 + (b % 8) * 4 + x] = 255;
            if (readFrameStamp(frame, 256, 240) !== null) accepted++;
        }
        expect(accepted).toBeLessThan(6); // random data passes CRC-8 about 1 in 256
        const flipped = stamped(1920, 960, 0x12345678);
        for (let y = 16; y < 32; y++) for (let x = 0; x < 16; x++) flipped[y * 1920 + x] = 255; // stamp bit 0: 0 → 1
        expect(readFrameStamp(flipped, 1920, 960)).toBeNull();
        const faint = stamped(1920, 960, 0x12345678).map(v => 100 + Math.round(v * 30 / 255)); // gap 30 < 40
        expect(readFrameStamp(faint, 1920, 960)).toBeNull();
        const inverted = stamped(1920, 960, 0x12345678).map(v => 255 - v);
        expect(readFrameStamp(inverted, 1920, 960)).toBeNull();
        const tiny = scene(400, 200); drawFrameStamp(tiny, 400, 200, 0x12345678, { blockSize: 3 });
        expect(readFrameStamp(tiny, 400, 200)).toBeNull(); // 200 px high: below 210, no stamp read
    });
    test('decodeStampBlocks on means equals the pixel reader', () => {
        const values = [];
        const frame = stamped(1920, 960, 0xCAFEBABE);
        for (let r = 0; r < 6; r++) for (let c = 0; c < 8; c++) values.push(frame[(r * 16 + 8) * 1920 + c * 16 + 8]);
        expect(decodeStampBlocks(values)).toBe(0xCAFEBABE);
        values[0] = 20; // a sync white gone dark
        expect(decodeStampBlocks(values)).toBeNull();
    });
});

// The console reads stamps on the GPU (packed-viewer STAMP_FRAGMENT_SHADER). Emulate that shader exactly:
// texture uploaded with UNPACK_FLIP_Y (v = 1 at the top row), LINEAR filtering, CLAMP_TO_EDGE.
function shaderStamp(frame, width, height) {
    for (const pitch of stampPitches(height)) { const v = shaderStampAt(frame, width, height, pitch); if (v !== null) return v; }
    return null;
}
function shaderStampAt(frame, width, height, b) {
    const block = [b / width, b / height], values = [];
    const texel = (x, y) => frame[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))];
    const sample = (u, v) => { // GL bilinear: texel centres at (i + .5) / size; row 0 of the texture is the image's bottom
        const x = u * width - .5, yb = v * height - .5, x0 = Math.floor(x), y0 = Math.floor(yb), fx = x - x0, fy = yb - y0;
        const at = (i, j) => texel(i, height - 1 - j);
        return (1 - fy) * ((1 - fx) * at(x0, y0) + fx * at(x0 + 1, y0)) + fy * ((1 - fx) * at(x0, y0 + 1) + fx * at(x0 + 1, y0 + 1));
    };
    for (let r = 0; r < 6; r++) for (let c = 0; c < 8; c++) { // gl_FragCoord = (c + .5, r + .5)
        const cu = (c + .5) * block[0], cv = 1 - (r + .5) * block[1];
        let sum = 0;
        for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) sum += sample(cu + (i - 1.5) * block[0] * .125, cv + (j - 1.5) * block[1] * .125);
        values.push(Math.round(sum / 16)); // readPixels quantizes to bytes
    }
    return decodeStampBlocks(values, 1);
}
test('the GPU stamp pass (emulated) reads what the CPU reader reads', () => {
    expect(STAMP_FRAGMENT_SHADER).toContain('vec2 centre=vec2((cell.x+.5)*block.x,1.-(cell.y+.5)*block.y)');
    expect(STAMP_FRAGMENT_SHADER).toContain('(vec2(float(i),float(j))-1.5)*block*.125');
    for (const stamp of [0x12345678, 0, 0xFFFFFFFF, 2718281828]) {
        const frame = degrade(boxBlur(stamped(1920, 960, stamp, 9), 1920, 960, 2), 1920, 960, 11);
        expect(shaderStamp(frame, 1920, 960)).toBe(stamp);
        const small = resize(frame, 1920, 960, 960, 480);
        expect(shaderStamp(small, 960, 480)).toBe(readFrameStamp(small, 960, 480));
    }
    expect(shaderStamp(scene(1920, 960, 5), 1920, 960)).toBeNull();
    // Full (b = 22) downscaled to 1/4: only the exact pitch 5.53 reads it.
    const full = resize(boxBlur(stamped(2656, 1328, 0x12345678, 2), 2656, 1328, 2), 2656, 1328, 664, 332);
    expect(stampPitches(332)).toEqual([6, 332 / 60]);
    expect(shaderStampAt(full, 664, 332, 6)).toBeNull();
    expect(shaderStamp(full, 664, 332)).toBe(0x12345678);
    expect(readFrameStamp(full, 664, 332, { blockSize: 6 })).toBeNull();
    expect(readFrameStamp(full, 664, 332)).toBe(0x12345678);
    expect(stampPitches(960)).toEqual([16]); expect(stampPitches(100)).toEqual([]);
});
