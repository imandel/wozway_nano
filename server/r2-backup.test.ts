import { test, expect, afterEach } from 'bun:test';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import worker, { safeKey } from './r2-worker/worker.js';
import { R2Archive } from './r2-archive';
import { StateBackup } from './r2-backup';
import { previewKey } from './r2-previews';

const roots: string[] = [];
afterEach(async () => { for (const p of roots.splice(0)) await rm(p, { recursive: true, force: true }); });
const sha = (b: any) => createHash('sha256').update(b).digest('hex');
const MASTER = '11111111-2222-4333-8444-555555555555', RING = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SESSION = 'live_stream/2026-11-28T15-00-00-000Z-abcd1234_events.jsonl';

/** In-memory R2 bucket with the subset of the binding the gateway uses, including paged listing. */
function bucket() {
    const objects = new Map<string, any>(), uploads = new Map<string, any>();
    return { objects,
        head: async (k: string) => objects.get(k) ?? null,
        get: async (k: string, o: any) => { const x = objects.get(k); return x && { ...x, body: new Blob([x.bytes.subarray(o.range.offset, o.range.offset + o.range.length)]).stream() }; },
        list: async ({ prefix, cursor }: any) => {
            const keys = [...objects.keys()].filter(k => k.startsWith(prefix)).sort(), start = Number(cursor ?? 0), page = 2;
            return { objects: keys.slice(start, start + page).map(k => ({ key: k, size: objects.get(k).size, customMetadata: objects.get(k).customMetadata })),
                truncated: start + page < keys.length, cursor: String(start + page) };
        },
        createMultipartUpload: async (k: string, meta: any) => { const uploadId = crypto.randomUUID(); uploads.set(uploadId, { key: k, meta, parts: new Map() }); return { uploadId }; },
        resumeMultipartUpload: (k: string, id: string) => ({
            uploadPart: async (n: number, b: Uint8Array) => { const u = uploads.get(id); if (!u || u.key !== k) throw Error(); u.parts.set(n, b); return { partNumber: n, etag: sha(b) }; },
            complete: async (parts: any[]) => { const u = uploads.get(id); const bytes = Buffer.concat(parts.map(p => u.parts.get(p.partNumber))); objects.set(k, { ...u.meta, bytes, size: bytes.length, etag: sha(bytes), httpEtag: `"${sha(bytes)}"` }); uploads.delete(id); },
            abort: async () => { uploads.delete(id); } }) };
}
const env = (b: any) => ({ RECORDINGS: b, ARCHIVE_TOKEN: 'internal-writer', RIG_KEY: 'rig-reader' });

/** One server's disk and archive client. Several can share a bucket: the old one and its replacement. */
async function server(b: ReturnType<typeof bucket>) {
    const root = await mkdtemp(join(tmpdir(), 'backup-')); roots.push(root);
    const dirs = { recordings: join(root, 'recordings'), previews: join(root, 'previews'), masters: join(root, 'masters') };
    for (const d of Object.values(dirs)) await mkdir(d, { recursive: true });
    const control = { down: false, clock: Date.parse('2026-11-28T15:00:00Z') };
    const transport: any = (url: string, init: any) => control.down ? Promise.resolve(new Response(null, { status: 503 })) : worker.fetch(new Request(url, init), env(b));
    const state = join(dirs.recordings, 'r2-state'); // the deployed layout keeps receipts inside the recordings root
    const archive = new R2Archive('https://archive.example', 'internal-writer', state, transport);
    return { dirs, state, archive, control, backup: new StateBackup(archive, dirs, state, () => control.clock),
        write: async (root: keyof typeof dirs, path: string, text: string) => { await mkdir(dirname(join(dirs[root], path)), { recursive: true }); await writeFile(join(dirs[root], path), text); },
        read: (root: keyof typeof dirs, path: string) => readFile(join(dirs[root], path), 'utf8') };
}
const keys = (b: ReturnType<typeof bucket>, prefix: string) => [...b.objects.keys()].filter(k => k.startsWith(prefix)).sort();
/** What the archive holds for one log generation, in order. */
const archived = (b: ReturnType<typeof bucket>, path: string) =>
    keys(b, `wozway/logs/recordings/${path}/`).map(k => b.objects.get(k).bytes.toString()).join('');

test('a session log is archived as contiguous whole lines and restores byte-for-byte on a new server', async () => {
    const b = bucket(), old = await server(b);
    await old.write('recordings', SESSION, '{"type":"session_header"}\n{"type":"sensor","n":1}\n{"type":"sen');
    expect((await old.backup.run()).failures).toEqual([]);
    // The half-written last line waits for its newline instead of being split across segments.
    expect(archived(b, SESSION)).toBe('{"type":"session_header"}\n{"type":"sensor","n":1}\n');
    await appendFile(join(old.dirs.recordings, SESSION), 'sor","n":2}\n{"type":"session_end"}\n');
    expect((await old.backup.run()).uploaded).toBe(1);
    expect((await old.backup.run()).uploaded).toBe(0); // nothing new, nothing sent
    expect(archived(b, SESSION)).toBe(await old.read('recordings', SESSION));

    const replacement = await server(b); // the old disk is gone
    const report = await replacement.backup.restore();
    expect(report.conflicts).toEqual([]); expect(report.incomplete).toEqual([]);
    expect(await replacement.read('recordings', SESSION)).toBe(await old.read('recordings', SESSION));
    // Receipts were restored too: later appends continue the same archived log, not a duplicate.
    const before = keys(b, 'wozway/logs/');
    await appendFile(join(replacement.dirs.recordings, SESSION), '{"type":"preview_complete"}\n');
    expect((await replacement.backup.run()).uploaded).toBe(1);
    const added = keys(b, 'wozway/logs/').filter(k => !before.includes(k));
    expect(added).toHaveLength(1); expect(dirname(added[0]!)).toBe(dirname(before[0]!));
    expect(archived(b, SESSION)).toBe(await replacement.read('recordings', SESSION));
});

test('records are versioned only when they change, and restore takes the newest without overwriting local differences', async () => {
    const b = bucket(), old = await server(b);
    await old.write('recordings', 'session-purpose.json', '{"version":1,"sessions":{"a":"test"}}');
    await old.write('previews', 'journal.json', '{"version":1,"previews":[]}');
    await old.write('masters', `${MASTER}/recording.json`, '{"id":"m","phase":"recording"}');
    expect((await old.backup.run()).uploaded).toBe(3);
    expect((await old.backup.run()).uploaded).toBe(0);
    old.control.clock += 60_000;
    await old.write('masters', `${MASTER}/recording.json`, '{"id":"m","phase":"finalized"}');
    expect((await old.backup.run()).uploaded).toBe(1);
    expect(keys(b, `wozway/state/masters/${MASTER}/recording.json/`)).toHaveLength(2);

    const replacement = await server(b);
    await replacement.write('previews', 'journal.json', '{"version":1,"previews":["newer local work"]}');
    const report = await replacement.backup.restore();
    expect(await replacement.read('masters', `${MASTER}/recording.json`)).toBe('{"id":"m","phase":"finalized"}');
    expect(await replacement.read('recordings', 'session-purpose.json')).toBe('{"version":1,"sessions":{"a":"test"}}');
    expect(report.conflicts).toEqual(['previews/journal.json']);
    expect(await replacement.read('previews', 'journal.json')).toBe('{"version":1,"previews":["newer local work"]}');
});

test('a gateway outage or lost staging loses nothing and duplicates nothing', async () => {
    const b = bucket(), a = await server(b);
    await a.write('recordings', SESSION, '{"n":1}\n');
    a.control.down = true;
    const failed = await a.backup.run();
    expect(failed.failures.map(f => f.file)).toEqual([`recordings/${SESSION}`]); expect(b.objects.size).toBe(0);
    await appendFile(join(a.dirs.recordings, SESSION), '{"n":2}\n');
    await rm(join(a.state, 'backup-staging'), { recursive: true, force: true }); // e.g. crash before staging was durable
    a.control.down = false;
    expect((await a.backup.run()).failures).toEqual([]);
    expect(archived(b, SESSION)).toBe('{"n":1}\n{"n":2}\n');
    expect(keys(b, 'wozway/logs/')).toHaveLength(2); // the retried segment, then only the new bytes
});

test('a cleared diagnostics ring starts a new generation; restore keeps both', async () => {
    const b = bucket(), a = await server(b), ring = `diagnostics/${RING}.jsonl`;
    await a.write('recordings', ring, '{"seq":1}\n{"seq":2}\n');
    await a.backup.run();
    await rm(join(a.dirs.recordings, ring)); a.control.clock += 3600_000;
    await a.write('recordings', ring, '{"seq":40}\n');
    await a.backup.run();
    const generations = [...new Set(keys(b, `wozway/logs/recordings/${ring}/`).map(k => k.split('/').at(-2)))];
    expect(generations).toHaveLength(2);
    const replacement = await server(b);
    await replacement.backup.restore();
    expect(await replacement.read('recordings', ring)).toBe('{"seq":40}\n');
    expect(await replacement.read('recordings', `${ring}.${generations[0]}`)).toBe('{"seq":1}\n{"seq":2}\n');
});

test('only allowlisted server records are archived: no media, partial transfers, receipts or configuration', async () => {
    const b = bucket(), a = await server(b);
    await a.write('recordings', 'backend.env', 'WIZARD_SHARED_SECRET=never');
    await a.write('recordings', 'live_stream/notes.txt', 'not a session log');
    await a.write('previews', 'files/preview-x.mp4', 'media');
    await a.write('masters', `${MASTER}/abc.partial`, 'half an original');
    await a.write('masters', `${MASTER}/manifest.json`, '{"complete":false}');
    await a.write('recordings', `r2-state/${'0'.repeat(64)}.json`, '{"ref":{}}');
    await a.backup.run();
    expect([...b.objects.keys()].map(k => k.replace(/\/[^/]+$/, ''))).toEqual([`wozway/state/masters/${MASTER}/manifest.json`]);
});

test('a backup requested during a pass runs again afterwards, so shutdown archives the final lines', async () => {
    const b = bucket(), a = await server(b);
    await a.write('recordings', SESSION, '{"n":1}\n');
    const first = a.backup.run();
    await appendFile(join(a.dirs.recordings, SESSION), '{"type":"session_end"}\n');
    const second = a.backup.run();
    await Promise.all([first, second]);
    expect(archived(b, SESSION)).toBe('{"n":1}\n{"type":"session_end"}\n');
});

test('restore re-registers archived recordings so library reads find them again', async () => {
    const b = bucket(), old = await server(b), id = 'preview-11111111-2222-4333-8444-555555555555';
    await old.write('previews', `files/${id}.mp4`, 'packed preview');
    await old.archive.upload(old.dirs.previews, `files/${id}.mp4`, previewKey(id), 'video/mp4');
    const replacement = await server(b);
    expect(await replacement.archive.reference(previewKey(id))).toBeNull();
    expect((await replacement.backup.restore({ dryRun: true })).adopted).toBe(1);
    expect(await replacement.archive.reference(previewKey(id))).toBeNull(); // a dry run writes nothing
    expect((await replacement.backup.restore()).adopted).toBe(1);
    expect(await replacement.archive.reference(previewKey(id))).toEqual({ key: previewKey(id), size: 14, sha256: sha('packed preview') });
});

test('gateway: listing is writer-only and prefix-scoped; archived records cannot be overwritten', async () => {
    const b = bucket();
    const call = (path: string, key: string, method = 'GET', body?: string) =>
        worker.fetch(new Request(`https://archive.example${path}`, { method, headers: { Authorization: `Bearer ${key}` }, body }), env(b));
    expect((await call('/v1/list?prefix=wozway/logs/', 'rig-reader')).status).toBe(403);
    expect((await call('/v1/list?prefix=wozway/logs/', 'wrong')).status).toBe(401);
    for (const prefix of ['other/', 'wozway/logs/../masters/', 'wozway/secrets/']) expect((await call(`/v1/list?prefix=${encodeURIComponent(prefix)}`, 'internal-writer')).status).toBe(400);
    expect((await call('/v1/list?prefix=wozway/logs/', 'internal-writer')).status).toBe(200);
    expect(safeKey('wozway/logs/recordings/live_stream/x_events.jsonl/g/0000000000000.jsonl')).toBe(true);
    expect(safeKey('wozway/state/recordings/session-purpose.json/v.json')).toBe(true);
    expect(safeKey('wozway/config/backend.env')).toBe(false);
    const key = encodeURIComponent('wozway/state/recordings/session-purpose.json/v.json'), first = Buffer.from('{"a":1}');
    const begin = (body: Buffer) => call(`/v1/uploads/${key}`, 'internal-writer', 'POST', JSON.stringify({ size: body.length, sha256: sha(body), contentType: 'application/json' }));
    const v: any = await (await begin(first)).json();
    const part: any = await (await worker.fetch(new Request(`https://archive.example/v1/uploads/${key}?uploadId=${v.uploadId}&partNumber=1`,
        { method: 'PUT', headers: { Authorization: 'Bearer internal-writer', 'X-Chunk-SHA256': sha(first) }, body: first }), env(b))).json();
    expect((await call(`/v1/uploads/${key}?uploadId=${v.uploadId}&complete=1`, 'internal-writer', 'POST', JSON.stringify({ parts: [part] }))).status).toBe(200);
    expect((await begin(Buffer.from('{"a":2}'))).status).toBe(409);
});

test('with no archived journal, restore rebuilds the recording index from per-recording metadata', async () => {
    const b = bucket(), old = await server(b);
    const entry = (id: string, status = 'complete', createdAt = 1000) => ({ id, output: `files/${id}.mp4`, streamId: 'live/stream', roomSid: 'RM_a', participantSid: 'PA_a',
        videoTrackId: 'TR_v', audioTrackId: 'TR_a', status, createdAt, updatedAt: createdAt, width: 1280, height: 640, sessionId: 'session-1' });
    const ids = ['preview-11111111-2222-4333-8444-555555555555', 'preview-22222222-2222-4333-8444-555555555555', 'preview-33333333-2222-4333-8444-555555555555'];
    for (const [i, id] of ids.entries()) {
        await old.write('previews', `files/${id}.mp4`, `video ${i}`);
        await old.write('previews', `meta/${id}.json`, JSON.stringify(entry(id, i === 2 ? 'active' : 'complete', 2000 - i)));
        await old.archive.upload(old.dirs.previews, `meta/${id}.json`, `wozway/previews/${id}.json`, 'application/json');
        if (i !== 1) await old.archive.upload(old.dirs.previews, `files/${id}.mp4`, previewKey(id), 'video/mp4');
    }
    const replacement = await server(b);
    const report = await replacement.backup.restore();
    expect(report.restored).toContain('previews/journal.json (rebuilt from 1 archived recording records)');
    const journal = JSON.parse(await replacement.read('previews', 'journal.json'));
    // Only the finished recording whose video is in R2: not the one missing its video, not the unfinished one.
    expect(journal.previews.map((p: any) => p.id)).toEqual([ids[0]]);
    expect(journal).toMatchObject({ version: 1, bindings: {}, seen: [] });
    // The rebuilt journal is then backed up like any other record.
    expect((await replacement.backup.run()).uploaded).toBeGreaterThanOrEqual(1);
    expect(keys(b, 'wozway/state/previews/journal.json/')).toHaveLength(1);
});

test('analysis logs are backed up and restorable like event logs', async () => {
    const { LOG_FILE } = await import('./r2-backup');
    expect(LOG_FILE.test('live_stream/2026-12-03T22-01-30-848Z-3a3d02a2_analysis.jsonl')).toBe(true);
    expect(LOG_FILE.test('live_stream/2026-12-03T22-01-30-848Z-3a3d02a2_events.jsonl')).toBe(true);
    expect(LOG_FILE.test('live_stream/2026-12-03T22-01-30-848Z-3a3d02a2_other.jsonl')).toBe(false);
});

test('parallel segment downloads that finish out of order still reassemble logs in exact offset order', async () => {
    const b = bucket(), old = await server(b);
    let expected = '';
    for (let i = 0; i < 8; i++) {
        const line = `{"seq":${i}}\n`; expected += line;
        if (i === 0) await old.write('recordings', SESSION, line);
        else await appendFile(join(old.dirs.recordings, SESSION), line);
        expect((await old.backup.run()).failures).toEqual([]);
    }
    expect(keys(b, `wozway/logs/recordings/${SESSION}/`)).toHaveLength(8);
    // Delay earlier segments longer than later ones so parallel downloads complete in reverse order.
    const origGet = b.get;
    let inFlight = 0, peakInFlight = 0;
    b.get = async (k: string, o: any) => {
        const m = /\/(\d{13})\.jsonl$/.exec(k);
        inFlight++; peakInFlight = Math.max(peakInFlight, inFlight);
        try {
            if (m) await Bun.sleep(Math.max(0, 40 - Number(m[1]) / 3));
            return await origGet(k, o);
        } finally { inFlight--; }
    };
    const replacement = await server(b);
    const report = await replacement.backup.restore();
    expect(report.conflicts).toEqual([]); expect(report.incomplete).toEqual([]);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(await replacement.read('recordings', SESSION)).toBe(expected);
});

test('boot restore (logs: diagnostics) skips historical session logs while keeping state, receipts and diagnostics', async () => {
    const b = bucket(), old = await server(b);
    await old.write('recordings', SESSION, '{"type":"session_header"}\n');
    await old.write('recordings', `diagnostics/${RING}.jsonl`, '{"event":"service_started"}\n');
    await old.write('recordings', 'session-purpose.json', '{"version":1,"sessions":{"a":"test"}}');
    expect((await old.backup.run()).failures).toEqual([]);
    const replacement = await server(b);
    const report = await replacement.backup.restore({ logs: 'diagnostics' });
    expect(report.conflicts).toEqual([]); expect(report.incomplete).toEqual([]);
    expect(report.restored).toContain('recordings/session-purpose.json');
    expect(report.restored).toContain(`recordings/diagnostics/${RING}.jsonl`);
    expect(report.restored).not.toContain(`recordings/${SESSION}`);
    // Subsequent backups on the fresh server never touch or delete the un-restored session log in R2.
    expect((await replacement.backup.run()).failures).toEqual([]);
    expect(archived(b, SESSION)).toBe('{"type":"session_header"}\n');
    // On-demand single-log restore fetches it when opened for replay, and does not re-upload on later backups.
    expect(await replacement.backup.restoreLog(SESSION)).toBe('restored');
    expect(await replacement.read('recordings', SESSION)).toBe('{"type":"session_header"}\n');
    expect(await replacement.backup.restoreLog(SESSION)).toBe('present');
    expect(await replacement.backup.restoreLog('../escape_events.jsonl')).toBe('missing');
    expect((await replacement.backup.run()).uploaded).toBe(0);
});
