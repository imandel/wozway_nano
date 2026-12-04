// Read frame stamps (docs/frame-stamp.md) from PGM (P5, grey) / PPM (P6, RGB) files with the console's reader.
//   bun tools/read-frame-stamps.ts frame-a.ppm frame-b.pgm …   → one JSON object { file: stamp | null }
// Used by wizbots/test_wozway.py to check that the Python and JS readers agree; handy for phone dumps too.
import { readFrameStamp } from '../frontend/frame-stamp.js';

function parseNetpbm(bytes: Uint8Array) {
    let at = 0;
    const token = () => {
        while (at < bytes.length) {
            if (bytes[at] === 35) while (at < bytes.length && bytes[at] !== 10) at++; // # comment
            else if (/\s/.test(String.fromCharCode(bytes[at]!))) at++;
            else break;
        }
        const start = at;
        while (at < bytes.length && !/\s/.test(String.fromCharCode(bytes[at]!))) at++;
        return new TextDecoder().decode(bytes.subarray(start, at));
    };
    const magic = token(), width = Number(token()), height = Number(token()), max = Number(token());
    if (!['P5', 'P6'].includes(magic) || max !== 255 || !(width > 0 && height > 0)) throw new Error('Expected 8-bit P5/P6');
    const channels = magic === 'P5' ? 1 : 3;
    return { width, height, channels, pixels: bytes.subarray(at + 1, at + 1 + width * height * channels) };
}

const out: Record<string, number | null> = {};
for (const file of Bun.argv.slice(2)) {
    const { width, height, channels, pixels } = parseNetpbm(new Uint8Array(await Bun.file(file).arrayBuffer()));
    out[file] = readFrameStamp(pixels, width, height, { channels });
}
console.log(JSON.stringify(out));
