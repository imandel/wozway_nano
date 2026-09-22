import { createSHA256 } from 'hash-wasm';
self.onmessage = async ({ data: { file, partSize } }) => {
    try {
        const full = await createSHA256(), part = await createSHA256(), hashes = [];
        for (let offset = 0; offset < file.size; offset += partSize) {
            const bytes = new Uint8Array(await file.slice(offset, offset + partSize).arrayBuffer());
            full.update(bytes); part.init(); part.update(bytes); hashes.push(part.digest('hex'));
            self.postMessage({ bytes: Math.min(file.size, offset + partSize) });
        }
        self.postMessage({ sha256: full.digest('hex'), hashes });
    } catch { self.postMessage({ error: 'Could not read the local file. Copy it to the laptop first, then reselect it.' }); }
};
