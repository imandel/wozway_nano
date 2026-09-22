import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import worker from './r2-worker/worker.js';
import { PART_SIZE, validImport } from './r2-worker/browser-uploads.js';
import { uploadFile, validateFile } from './frontend/upload-client.js';
import { createSHA256 } from 'hash-wasm';
const hash = (b: any) => createHash('sha256').update(b).digest('hex');
const ORIGIN = 'https://rig.example';
function bucket() {
    const objects = new Map<string, any>(), uploads = new Map<string, any>();
    const api: any = { objects, uploads,
        head: async (key: string) => objects.get(key) || null,
        get: async (key: string) => { const o = objects.get(key); return o ? { ...o, body: new Blob([o.bytes]).stream(), json: async () => JSON.parse(o.bytes.toString()) } : null; },
        put: async (key: string, value: any, options: any = {}) => {
            const old = objects.get(key), condition = options.onlyIf;
            if (condition?.etagDoesNotMatch === '*' && old || condition?.etagMatches && old?.etag !== condition.etagMatches) return null;
            const bytes = Buffer.from(value), o = { key, bytes, size: bytes.length, etag: hash(bytes), customMetadata: options.customMetadata || {}, httpMetadata: options.httpMetadata || {} };
            objects.set(key, o); return o;
        },
        list: async ({ prefix, cursor = '0', limit = 1000 }: any) => {
            const all = [...objects.values()].filter(x => x.key.startsWith(prefix)).sort((a, b) => a.key.localeCompare(b.key));
            const start = Number(cursor), values = all.slice(start, start + limit);
            return { objects: values, truncated: start + values.length < all.length, cursor: String(start + values.length) };
        },
        createMultipartUpload: async (key: string, options: any) => {
            const uploadId = crypto.randomUUID(); uploads.set(uploadId, { key, options, parts: new Map() });
            return { uploadId, abort: async () => { uploads.delete(uploadId); } };
        },
        resumeMultipartUpload: (key: string, id: string) => ({
            uploadPart: async (n: number, bytes: Uint8Array) => {
                const u = uploads.get(id); if (!u || u.key !== key) throw Error('missing upload');
                u.parts.set(n, Buffer.from(bytes)); return { partNumber: n, etag: hash(bytes) };
            },
            complete: async (parts: any[]) => {
                const u = uploads.get(id); if (!u || u.key !== key) throw Error('missing upload');
                for (const p of parts) if (hash(u.parts.get(p.partNumber)) !== p.etag) throw Error('wrong ETag');
                const bytes = Buffer.concat(parts.map(p => u.parts.get(p.partNumber)));
                await api.put(key, bytes, u.options); uploads.delete(id);
            }
        })
    }; return api;
}
function rig() {
    const b = bucket(), env = { RECORDINGS: b, ARCHIVE_TOKEN: 'never-send-to-browser', RIG_KEY: 'rig-key', UPLOAD_ORIGIN: ORIGIN };
    const call = (path: string, method = 'GET', body?: any, token = 'rig-key', origin = ORIGIN) => worker.fetch(new Request(`https://archive.example${path}`, {
        method, body, headers: { Authorization: `Bearer ${token}`, Origin: origin }
    }), env);
    const api: any = async (path: string, options: any = {}) => {
        options.signal?.throwIfAborted();
        // Bun 1.3's Request(Blob.slice()) stream leaks bytes beyond the slice; Chromium does not.
        const payload = options.body instanceof Blob ? await options.body.arrayBuffer() : options.body;
        const response = await call(path, options.method || 'GET', payload, options.token || 'rig-key');
        const result: any = await response.json(); if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status }); return result;
    };
    return { b, env, call, api };
}
function sample(bytes = Buffer.from('original camera media'), name = 'VID_test.insv') {
    const file: any = new File([bytes], name), hashes = [];
    for (let n = 0; n < bytes.length; n += PART_SIZE) hashes.push(hash(bytes.subarray(n, n + PART_SIZE)));
    return { file, bytes, manifest: { sha256: hash(bytes), hashes, recordingId: null } };
}
async function begin(r: ReturnType<typeof rig>, s = sample()) {
    return r.api('/browser/uploads', { method: 'POST', body: JSON.stringify({ name: s.file.name, size: s.file.size, ...s.manifest }) });
}
test('browser imports require rig key, trusted origin, and scoped capabilities; legacy reader cannot write originals', async () => {
    const r = rig();
    expect((await r.call('/browser/files', 'GET', undefined, 'wrong')).status).toBe(401);
    expect((await r.call('/browser/files', 'GET', undefined, 'rig-key', 'https://evil.example')).status).toBe(403);
    expect((await r.call('/browser/uploads', 'POST', '{}', 'wrong')).status).toBe(401);
    expect((await r.call('/v1/uploads/wozway%2Fmasters%2Fexisting.insv', 'POST', '{}')).status).toBe(401);
    const state = await begin(r), path = `/browser/uploads/${state.id}`;
    expect((await r.call(path + '/parts/1', 'PUT', 'original camera media')).status).toBe(401);
    expect((await r.call(path + '/complete', 'POST', undefined, state.token + 'x')).status).toBe(401);
    expect((await r.call('/browser/files', 'GET', undefined, state.token)).status).toBe(401);
    const preflight = await r.call('/browser/uploads', 'OPTIONS', undefined, '');
    expect(preflight.status).toBe(204); expect(preflight.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(preflight.headers.has('access-control-allow-credentials')).toBe(false);
});
test('strict filenames, size, checksum manifest and optional association validation', () => {
    const s = sample(), value = { name: s.file.name, size: s.file.size, ...s.manifest };
    expect(validImport(value)).toBe(true); expect(validateFile(s.file)).toBeNull();
    for (const invalid of [{ name: '../x.insv' }, { name: 'x.html' }, { size: 0 }, { size: PART_SIZE * 10000 + 1 }, { hashes: [] }, { recordingId: 'not-a-recording' }]) expect(validImport({ ...value, ...invalid })).toBe(false);
});
test('parallel browser upload is verified, private, downloadable with a separate short-lived POST grant, and idempotent', async () => {
    const r = rig(), s = sample(Buffer.alloc(PART_SIZE * 2 + 19, 7)); const progress: number[] = [];
    const result = await uploadFile(s.file, s.manifest, r.api, new AbortController().signal, (n: number) => progress.push(n), () => {});
    expect(result.complete).toBe(true); expect(result.receipt.sha256).toBe(hash(s.bytes)); expect(result.receipt.provenance).toBe('operator-import');
    expect(result.receipt).not.toHaveProperty('phase'); expect(result.receipt).not.toHaveProperty('uploadId');
    expect(progress.at(-1)).toBe(s.file.size);
    const stored = [...r.b.objects.values()].find((o: any) => o.key.includes('/imports/'));
    expect(stored.bytes).toEqual(s.bytes);
    const list = await r.api('/browser/files'); expect(list.files).toHaveLength(1);
    const path = `/browser/uploads/${result.receipt.id}/download`;
    expect((await r.call(path, 'POST', 'token=wrong')).status).toBe(401);
    const download = await r.call(path, 'POST', new URLSearchParams({ token: result.downloadToken }).toString(), '');
    expect(download.status).toBe(200); expect(Buffer.from(await download.arrayBuffer())).toEqual(s.bytes);
    expect(download.headers.get('content-disposition')).toContain('VID_test.insv');
    const again = await begin(r, s); expect(again.complete).toBe(true); expect(again.receipt).toEqual(result.receipt); expect(r.b.uploads.size).toBe(0);
    expect(JSON.stringify(again)).not.toContain('never-send-to-browser');
});
test('wrong chunk, wrong length, incomplete completion, and cross-file capability are rejected', async () => {
    const r = rig(), state = await begin(r), base = `/browser/uploads/${state.id}`;
    expect((await r.call(base + '/parts/1', 'PUT', 'bad', state.token)).status).toBe(422);
    expect((await r.call(base + '/parts/2', 'PUT', 'bad', state.token)).status).toBe(400);
    expect((await r.call(base + '/complete', 'POST', undefined, state.token)).status).toBe(409);
    const other = await begin(r, sample(Buffer.from('other')));
    expect((await r.call(`/browser/uploads/${other.id}/parts/1`, 'PUT', 'other', state.token)).status).toBe(401);
    expect((await r.api('/browser/files')).files).toHaveLength(0);
});
test('durable resume skips acknowledged parts after client failure; no laptop storage required', async () => {
    const r = rig(), s = sample(Buffer.alloc(PART_SIZE + 9, 5));
    const first = await begin(r, s);
    await r.api(`/browser/uploads/${first.id}/parts/1`, { method: 'PUT', token: first.token, body: s.file.slice(0, PART_SIZE) });
    const seen: string[] = [];
    const api: any = (p: string, o: any) => { seen.push(p); return r.api(p, o); };
    const done = await uploadFile(s.file, s.manifest, api, new AbortController().signal, () => {}, () => {});
    expect(done.complete).toBe(true); expect(seen.some(p => p.endsWith('/parts/1'))).toBe(false); expect(seen.some(p => p.endsWith('/parts/2'))).toBe(true);
});
test('operator association is immutable and never silently relabelled', async () => {
    const r = rig(), s = sample(), record = '11111111-1111-4111-8111-111111111111';
    const manifest = { ...s.manifest, recordingId: record };
    await r.api('/browser/uploads', { method: 'POST', body: JSON.stringify({ name: s.file.name, size: s.file.size, ...manifest }) });
    await expect(r.api('/browser/uploads', { method: 'POST', body: JSON.stringify({ name: s.file.name, size: s.file.size, ...manifest, recordingId: '22222222-2222-4222-8222-222222222222' }) })).rejects.toThrow('different association');
    expect((await begin(r, s)).recordingId).toBe(record);
});
test('expired multipart state safely restarts with a new generation; old upload capability cannot write', async () => {
    const r = rig(), s = sample(), old = await begin(r, s), key = `wozway/masters/import-state/${old.id}/session.json`;
    const state = JSON.parse(r.b.objects.get(key).bytes.toString()); state.createdAt -= 7 * 86400000;
    await r.b.put(key, JSON.stringify(state)); const fresh = await begin(r, s);
    expect(fresh.token).not.toBe(old.token); expect(fresh.uploaded).toEqual([]);
    expect((await r.call(`/browser/uploads/${old.id}/parts/1`, 'PUT', s.bytes, old.token)).status).toBe(401);
});
test('client cancellation stops scheduling and settles all workers; invalid files never become completed', async () => {
    const s = sample(Buffer.alloc(PART_SIZE + 2, 4)), abort = new AbortController(); let active = 0;
    const api: any = async (path: string) => {
        if (path === '/browser/uploads') return { id: 'a'.repeat(64), token: 'scoped', partSize: PART_SIZE, uploaded: [] };
        active++; await new Promise(resolve => setTimeout(resolve, 5)); active--; abort.abort(); throw Object.assign(new Error('Paused'), { name: 'AbortError' });
    };
    await expect(uploadFile(s.file, s.manifest, api, abort.signal, () => {}, () => {})).rejects.toThrow(); expect(active).toBe(0);
});
test('incremental browser SHA-256 matches independent whole-file and chunk hashes', async () => {
    const full = await createSHA256(); full.update(new TextEncoder().encode('abc')); full.update(new TextEncoder().encode('def'));
    expect(full.digest('hex')).toBe(hash('abcdef'));
});
test('the rig phone (no page Origin) imports with the rig key; several rig origins are allowed, others are not', async () => {
    const r = rig(), env = { ...r.env, UPLOAD_ORIGIN: 'https://wozway.farlab.me, https://wozway-jp.farlab.me' };
    const call = (path: string, init: { method?: string; body?: any; token?: string; origin?: string } = {}) => worker.fetch(new Request(`https://archive.example${path}`,
        { method: init.method ?? 'GET', body: init.body, headers: { Authorization: `Bearer ${init.token ?? 'rig-key'}`, ...(init.origin ? { Origin: init.origin } : {}) } }), env);
    expect((await call('/browser/files')).status).toBe(200);
    expect((await call('/browser/files', { token: 'wrong' })).status).toBe(401); // no Origin is not a bypass of the key
    expect((await call('/browser/files', { origin: 'https://wozway-jp.farlab.me' })).status).toBe(200);
    expect((await call('/browser/files', { origin: 'https://wozway.farlab.me' })).status).toBe(200);
    expect((await call('/browser/files', { origin: 'https://evil.example' })).status).toBe(403);
    const log = Buffer.from('{"type":"phone_log_header"}\n{"type":"sensor_update"}\n'), name = 'phone-log_11111111-2222-4333-8444-555555555555_1795880000000.jsonl';
    const manifest = { name, size: log.length, sha256: hash(log), hashes: [hash(log)], recordingId: '11111111-2222-4333-8444-555555555555', uploader: 'phone' };
    const state: any = await (await call('/browser/uploads', { method: 'POST', body: JSON.stringify(manifest) })).json();
    expect((await call(`/browser/uploads/${state.id}/parts/1`, { method: 'PUT', body: log, token: state.token })).status).toBe(200);
    const done: any = await (await call(`/browser/uploads/${state.id}/complete`, { method: 'POST', token: state.token })).json();
    expect(done.receipt).toMatchObject({ name, uploader: 'phone', provenance: 'rig-phone', sha256: hash(log), recordingId: manifest.recordingId });
    expect(validImport({ ...manifest, uploader: 'server' })).toBe(false);
    expect(validImport({ ...manifest, name: 'phone-log.json' })).toBe(false);
    // The import id the phone computes locally (to resume or confirm an existing import) is this exact JSON.
    expect(state.id).toBe(hash(`{"name":"${name}","size":${log.length},"sha256":"${hash(log)}"}`));
});
