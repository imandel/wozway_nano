// Frame stamps (docs/frame-stamp.md): a 32-bit ID drawn as grey blocks in the top-left corner of
// the packed frame. Pure functions only: no DOM, no allocation per read beyond a few numbers.
// Must agree bit for bit with wizbots/wozway.py (read_frame_stamp) and the Kotlin writer.

export const STAMP_COLUMNS = 8;
export const STAMP_ROWS = 6;
/** Minimum (darkest sync white − brightest sync black), in grey levels. */
export const STAMP_MIN_GAP = 40;
const BLOCKS = STAMP_COLUMNS * STAMP_ROWS;

/** Block size in pixels for a frame of this height, or 0 when no stamp is readable (height < 210). */
export function stampBlockSize(height) {
    if (!Number.isFinite(height) || height <= 0) return 0;
    const b = Math.floor(height / 60 + 0.5); // round half up, as Kotlin roundToInt and JS Math.round
    return b >= 4 ? b : 0;
}

/** CRC-8/SMBUS: poly 0x07, init 0, no reflection, no final XOR. */
export function crc8(bytes) {
    let crc = 0;
    for (const byte of bytes) {
        crc ^= byte & 0xff;
        for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
    return crc;
}
export const stampCrc = stamp => crc8([(stamp >>> 24) & 255, (stamp >>> 16) & 255, (stamp >>> 8) & 255, stamp & 255]);

/** The central averaging window of a block: [offset, offset + size) on both axes. */
export function stampWindow(blockSize) {
    const size = Math.max(2, Math.floor(blockSize / 2));
    return { offset: Math.floor((blockSize - size) / 2), size };
}

/**
 * Grid pitches to try for a frame of this height: the block size, then the exact H/60 when it is not
 * whole. A downscaled stream keeps the SOURCE block size scaled (2656×1328 has b = 22; at 664×332 that is
 * 5.5 px, where round(332/60) = 6 drifts 3.75 px by column 7). Both reads are CRC-checked.
 */
export function stampPitches(height) {
    const b = stampBlockSize(height), exact = height / 60;
    return !b ? [] : Math.abs(exact - b) >= 0.1 ? [b, exact] : [b];
}

/**
 * Decode 48 block values (row-major, row 0 = sync) into the stamp, or null. `values` are block sums
 * (or means) over `area` pixels each; integer sums keep the JS and Python readers bit-identical.
 */
export function decodeStampBlocks(values, area = 1) {
    let white = 0, black = 0, minWhite = Infinity, maxBlack = -Infinity;
    for (let c = 0; c < STAMP_COLUMNS; c++) {
        const v = values[c];
        if (!Number.isFinite(v)) return null;
        if (c % 2 === 0) { white += v; if (v < minWhite) minWhite = v; }
        else { black += v; if (v > maxBlack) maxBlack = v; }
    }
    // Threshold T = (mean white + mean black) / 2, i.e. a block is white when 8·v > Σwhite + Σblack.
    const twice = white + black;
    if (minWhite - maxBlack < STAMP_MIN_GAP * area) return null;
    for (let c = 0; c < STAMP_COLUMNS; c++) {
        const above = 8 * values[c] > twice;
        if (above !== (c % 2 === 0)) return null;
    }
    let stamp = 0, crc = 0;
    for (let i = 0; i < 40; i++) {
        const v = values[STAMP_COLUMNS + i];
        if (!Number.isFinite(v)) return null;
        const bit = 8 * v > twice ? 1 : 0;
        if (i < 32) stamp = (stamp * 2 + bit) >>> 0; else crc = (crc << 1) | bit;
    }
    return stampCrc(stamp) === crc ? stamp : null;
}

/** Block sums at pitch p (whole or fractional): block (r, c) sums rows floor(r·p) + offset … + size, columns likewise. */
function readAtPitch(pixels, width, height, channels, stride, p, values) {
    const { offset, size } = stampWindow(p);
    if (width < Math.floor(7 * p) + offset + size || height < Math.floor(5 * p) + offset + size) return null;
    for (let r = 0; r < STAMP_ROWS; r++) for (let c = 0; c < STAMP_COLUMNS; c++) {
        let sum = 0;
        const x0 = Math.floor(c * p) + offset, y0 = Math.floor(r * p) + offset;
        for (let y = y0; y < y0 + size; y++) {
            let i = y * stride + x0 * channels;
            for (let x = 0; x < size; x++, i += channels)
                sum += channels >= 3 ? (77 * pixels[i] + 150 * pixels[i + 1] + 29 * pixels[i + 2] + 128) >> 8 : pixels[i];
        }
        values[r * STAMP_COLUMNS + c] = sum;
    }
    return decodeStampBlocks(values, size * size);
}

/**
 * Read the stamp from pixels whose top-left is the frame's top-left. `pixels` may be the whole frame or
 * just the corner region (at least 8b × 6b). Channels: 1 (grey/luma), 3 (RGB) or 4 (RGBA).
 * `frameHeight` sets the pitches when `pixels` is only the corner; `blockSize` forces a single pitch.
 */
export function readFrameStamp(pixels, width, height, { channels = 1, stride = width * channels, frameHeight = height, blockSize } = {}) {
    if (!pixels) return null;
    const values = new Array(BLOCKS);
    for (const p of blockSize !== undefined ? [blockSize] : stampPitches(frameHeight)) {
        if (!(p >= 2)) continue;
        const stamp = readAtPitch(pixels, width, height, channels, stride, p, values);
        if (stamp !== null) return stamp;
    }
    return null;
}

/** Test/simulation writer: draw `stamp` into the frame (grey 0/255; RGB(A) channels set equal). */
export function drawFrameStamp(pixels, width, height, stamp, { channels = 1, stride = width * channels, blockSize = stampBlockSize(height) } = {}) {
    const b = blockSize;
    if (!(b >= 1)) throw new Error('Frame too small for a stamp');
    stamp = stamp >>> 0;
    const crc = stampCrc(stamp);
    const bitAt = (r, c) => {
        if (r === 0) return c % 2 === 0 ? 1 : 0;
        const i = (r - 1) * STAMP_COLUMNS + c;
        return i < 32 ? (stamp >>> (31 - i)) & 1 : (crc >>> (39 - i)) & 1;
    };
    for (let r = 0; r < STAMP_ROWS; r++) for (let c = 0; c < STAMP_COLUMNS; c++) {
        const value = bitAt(r, c) ? 255 : 0;
        for (let y = r * b; y < (r + 1) * b; y++) for (let x = c * b; x < (c + 1) * b; x++) {
            const i = y * stride + x * channels;
            for (let k = 0; k < Math.min(channels, 3); k++) pixels[i + k] = value;
            if (channels === 4) pixels[i + 3] = 255;
        }
    }
    return pixels;
}

/** Forward distance a → b on the 32-bit stamp clock, in ms (0 … 2^32−1). */
export const stampDelta = (from, to) => ((to - from) % 4294967296 + 4294967296) % 4294967296;
