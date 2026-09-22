// Browser imports are a separate namespace. They never create camera finalization/deletion authority.
export const PART_SIZE = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const digest = async b => hex(await crypto.subtle.digest('SHA-256', b));
const json = (v, status = 200) => Response.json(v, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const stateKey = id => `wozway/masters/import-state/${id}/session.json`;
const receiptKey = id => `wozway/masters/import-receipts/${id}.json`;
const prefix = s => `wozway/masters/import-state/${s.id}/${s.generation}/parts/`;
async function body(req, limit) {
    if (Number(req.headers.get('content-length')) > limit) fail(413, 'Request too large');
    const r = req.body?.getReader(); if (!r) return new Uint8Array();
    const chunks = []; let size = 0;
    try { for (;;) { const { done, value } = await r.read(); if (done) break; size += value.length; if (size > limit) fail(413, 'Request too large'); chunks.push(value); } }
    catch (e) { await r.cancel(); throw e; }
    const bytes = new Uint8Array(size); let at = 0; for (const c of chunks) { bytes.set(c, at); at += c.length; } return bytes;
}
async function input(req, limit = 1024 * 1024) {
    try { return JSON.parse(new TextDecoder().decode(await body(req, limit))); }
    catch (e) { if (e.status) throw e; fail(400, 'Invalid JSON'); }
}
// `uploader` is declared by the client: 'phone' for the rig app's own SD sync and session logs.
const UPLOADERS = ['browser', 'phone'];
export function validImport(v) {
    return v && typeof v.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_. -]{0,159}\.(insv|lrv|mp4|mov|webm|wav|jsonl)$/i.test(v.name) &&
        (v.uploader === undefined || UPLOADERS.includes(v.uploader)) &&
        Number.isSafeInteger(v.size) && v.size > 0 && v.size <= PART_SIZE * 10000 && /^[a-f0-9]{64}$/.test(v.sha256) &&
        (v.recordingId === null || /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v.recordingId)) &&
        Array.isArray(v.hashes) && v.hashes.length === Math.ceil(v.size / PART_SIZE) && v.hashes.every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x));
}
async function mac(secret, value) {
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
}
function equal(a, b) { if (typeof a !== 'string' || a.length !== b.length) return false; let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i); return diff === 0; }
async function grant(env, s, purpose, ttl) {
    const payload = `${s.id}.${s.generation}.${Math.floor(Date.now() / 1000) + ttl}`;
    return `${payload}.${await mac(env.ARCHIVE_TOKEN, `${purpose}:${payload}`)}`;
}
async function permitted(env, s, value, purpose, ttl) {
    if (typeof value !== 'string' || value.length > 400) return false;
    const p = value.split('.'), expiry = Number(p[2]);
    return p.length === 4 && p[0] === s.id && p[1] === s.generation && Number.isSafeInteger(expiry) && expiry > Date.now() / 1000 && expiry <= Date.now() / 1000 + ttl + 5 && equal(p[3], await mac(env.ARCHIVE_TOKEN, `${purpose}:${p.slice(0, 3).join('.')}`));
}
async function load(env, id) {
    const object = await env.RECORDINGS.get(stateKey(id)); if (!object) fail(404, 'Upload not found; select the file again');
    return { state: await object.json(), etag: object.etag };
}
async function parts(env, s) {
    const found = []; let cursor;
    do {
        const page = await env.RECORDINGS.list({ prefix: prefix(s), limit: 1000, cursor, include: ['customMetadata'] });
        for (const o of page.objects) {
            const m = o.customMetadata, number = Number(m?.partNumber);
            if (!Number.isInteger(number) || number < 1 || number > s.hashes.length || m.sha256 !== s.hashes[number - 1] || !m.etag) fail(409, 'Invalid stored part receipt');
            found.push({ partNumber: number, etag: m.etag });
        }
        cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return found.sort((a, b) => a.partNumber - b.partNumber);
}
async function completed(env, s) {
    const o = await env.RECORDINGS.head(s.key); if (!o) return false;
    if (o.size !== s.size || o.customMetadata?.sha256 !== s.sha256) fail(409, 'Stored object does not match; keep the source file');
    return true;
}
function publicReceipt(s) {
    const phone = s.uploader === 'phone';
    return { id: s.id, name: s.name, size: s.size, sha256: s.sha256, recordingId: s.recordingId, uploader: phone ? 'phone' : 'browser',
        provenance: phone ? 'rig-phone' : 'operator-import',
        association: !s.recordingId ? 'unassociated' : phone ? 'declared by the rig phone from its recording journal' : 'operator-declared, not camera-verified',
        completedAt: s.completedAt,
        integrity: `Every part SHA-256 checked against the client manifest; R2 completion size checked. Whole-file SHA-256 computed by the ${phone ? 'phone' : 'browser'}.` };
}
async function commit(env, s) {
    // Idempotent recovery after a lost completion response. Metadata failure never acknowledges success.
    const existing = await env.RECORDINGS.get(receiptKey(s.id));
    if (existing) return existing.json();
    s.completedAt = Date.now(); const receipt = publicReceipt(s);
    await env.RECORDINGS.put(receiptKey(s.id), JSON.stringify(receipt), { httpMetadata: { contentType: 'application/json' },
        customMetadata: { receipt: JSON.stringify(receipt) }, onlyIf: { etagDoesNotMatch: '*' } });
    const saved = await env.RECORDINGS.get(receiptKey(s.id)); if (!saved) fail(502, 'Receipt not confirmed; retry');
    return saved.json();
}
async function status(env, s) {
    if (await completed(env, s)) return { complete: true, receipt: await commit(env, s), downloadToken: await grant(env, s, 'download', 300) };
    if (Date.now() - s.createdAt > 6 * 86400000) fail(410, 'Upload expired. Select the file again to restart safely.');
    return { id: s.id, name: s.name, size: s.size, recordingId: s.recordingId, complete: false, partSize: PART_SIZE,
        uploaded: (await parts(env, s)).map(p => p.partNumber), token: await grant(env, s, 'upload', 3600) };
}
export async function browserUploads(req, env, rigAuthorized) {
    const url = new URL(req.url), origin = req.headers.get('origin');
    // Browsers must come from a rig's own page (one per region, comma-separated). A request with no
    // Origin is not from a browser page (e.g. the rig phone); the rig key or capability still applies.
    const origins = String(env.UPLOAD_ORIGIN ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const allowed = !origin || origins.includes(origin) || origin === url.origin;
    const headers = { 'Access-Control-Allow-Origin': origin || '', 'Vary': 'Origin', 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600' };
    if (!allowed) return json({ error: 'Allowed page origin required' }, 403);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    let response;
    try {
        if (!env.ARCHIVE_TOKEN) fail(503, 'Upload service unavailable');
        const route = /^\/browser\/uploads\/([a-f0-9]{64})(?:\/(complete|download|parts\/([0-9]+)))?$/.exec(url.pathname);
        if (url.pathname === '/browser/files' && req.method === 'GET') {
            if (!rigAuthorized) fail(401, 'Rig key required');
            const cursor = url.searchParams.get('cursor') || undefined; if (cursor?.length > 2048) fail(400, 'Invalid cursor');
            const page = await env.RECORDINGS.list({ prefix: 'wozway/masters/import-receipts/', limit: 100, cursor, include: ['customMetadata'] });
            response = json({ files: page.objects.map(o => JSON.parse(o.customMetadata.receipt)), cursor: page.truncated ? page.cursor : null });
        } else if (url.pathname === '/browser/uploads' && req.method === 'POST') {
            if (!rigAuthorized) fail(401, 'Rig key required');
            const v = await input(req); if (!validImport(v)) fail(400, 'Invalid file, checksum manifest, or recording ID (limit 78 GiB)');
            const id = await digest(encoder.encode(JSON.stringify({ name: v.name, size: v.size, sha256: v.sha256 })));
            let old; try { old = await load(env, id); } catch (e) { if (e.status !== 404) throw e; }
            if (old && v.recordingId && old.state.recordingId !== v.recordingId) fail(409, 'This file already has a different association. Leave recording ID blank to resume its existing import.');
            if (old && (await completed(env, old.state) || Date.now() - old.state.createdAt <= 6 * 86400000)) {
                response = json(await status(env, old.state));
            } else {
                const key = `wozway/masters/imports/${id}/${v.name.replace(/[^A-Za-z0-9_.-]/g, '_')}`;
                const upload = await env.RECORDINGS.createMultipartUpload(key, { httpMetadata: { contentType: 'application/octet-stream' }, customMetadata: { sha256: v.sha256, size: String(v.size) } });
                const s = { id, key, name: v.name, size: v.size, sha256: v.sha256, hashes: v.hashes, recordingId: v.recordingId,
                    uploader: v.uploader ?? 'browser', uploadId: upload.uploadId, generation: crypto.randomUUID(), createdAt: Date.now() };
                const saved = await env.RECORDINGS.put(stateKey(id), JSON.stringify(s), { httpMetadata: { contentType: 'application/json' },
                    onlyIf: old ? { etagMatches: old.etag } : { etagDoesNotMatch: '*' } });
                if (!saved) { await upload.abort(); response = json(await status(env, (await load(env, id)).state)); }
                else response = json(await status(env, s), 201);
            }
        } else if (route) {
            // Fail unauthenticated requests before consulting storage (except bounded capability verification).
            const bearer = req.headers.get('authorization')?.replace(/^Bearer /, '');
            if (!rigAuthorized && !bearer && route[2] !== 'download') fail(401, 'Upload authorization required');
            const { state: s } = await load(env, route[1]);
            if (req.method === 'GET' && !route[2]) {
                if (!rigAuthorized) fail(401, 'Rig key required'); response = json(await status(env, s));
            } else if (req.method === 'POST' && route[2] === 'download') {
                const form = new URLSearchParams(new TextDecoder().decode(await body(req, 2048)));
                if (!await permitted(env, s, form.get('token'), 'download', 300)) fail(401, 'Download authorization expired; refresh and retry');
                if (!await completed(env, s)) fail(409, 'Upload not complete');
                const object = await env.RECORDINGS.get(s.key);
                if (!object?.body) fail(404, 'Archived file unavailable');
                response = new Response(object.body, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(s.size),
                    'Content-Disposition': `attachment; filename="${s.name}"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
            } else {
                if (!await permitted(env, s, bearer, 'upload', 3600)) fail(401, 'Upload authorization expired; resume to renew');
                if (Date.now() - s.createdAt > 6 * 86400000) fail(410, 'Upload expired; select the file again');
                if (req.method === 'POST' && route[2] === 'complete') {
                    if (!await completed(env, s)) {
                        const uploaded = await parts(env, s);
                        if (uploaded.length !== s.hashes.length || uploaded.some((p, i) => p.partNumber !== i + 1)) fail(409, 'Parts missing; resume before completing');
                        await env.RECORDINGS.resumeMultipartUpload(s.key, s.uploadId).complete(uploaded);
                        if (!await completed(env, s)) fail(502, 'R2 completion unconfirmed; retry');
                    }
                    response = json({ complete: true, receipt: await commit(env, s), downloadToken: await grant(env, s, 'download', 300) });
                } else if (req.method === 'PUT' && route[3]) {
                    const n = Number(route[3]); if (!Number.isInteger(n) || n < 1 || n > s.hashes.length) fail(400, 'Invalid part');
                    if (await completed(env, s)) fail(409, 'Already complete; refresh status');
                    const bytes = await body(req, PART_SIZE), length = Math.min(PART_SIZE, s.size - (n - 1) * PART_SIZE);
                    if (bytes.length !== length || await digest(bytes) !== s.hashes[n - 1]) fail(422, 'File content changed or checksum mismatch; keep the original');
                    const part = await env.RECORDINGS.resumeMultipartUpload(s.key, s.uploadId).uploadPart(n, bytes);
                    const m = { partNumber: String(n), etag: part.etag, sha256: s.hashes[n - 1] };
                    await env.RECORDINGS.put(`${prefix(s)}${String(n).padStart(5, '0')}.json`, JSON.stringify(m), { customMetadata: m });
                    response = json({ partNumber: n });
                } else fail(405, 'Method not allowed');
            }
        } else fail(404, 'Unknown upload route');
    } catch (e) { response = json({ error: e.status ? e.message : 'Storage request failed. Keep your file and resume to retry.' }, e.status || 502); }
    const out = new Headers(response.headers); for (const [key, value] of Object.entries(headers)) out.set(key, value);
    return new Response(response.body, { status: response.status, headers: out });
}
