import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, unlink, link } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseOfflinePreview, readOfflinePreviews, offlinePreviewId, offlineMasterAsset } from './offline-previews';
import { RecordingLibrary } from './library';
import { R2Archive } from './r2-archive';

const MASTER = '11111111-1111-4111-8111-111111111111';
const name = 'VID_20260921_170747_00_005.insv';
const proxyName = 'LRV_20260921_170747_01_005.lrv';
const bytes = Buffer.from('0123456789');
function receipt(masterRecordingId: string | null = null): any {
    return { version: 1, provenance: 'offline-camera-proxy-remux', createdAt: '2026-09-22T19:20:00.000Z', masterRecordingId,
        sourceMaster: { id: 'a'.repeat(64), name, size: 1000, sha256: 'b'.repeat(64) },
        sourceProxy: { id: 'c'.repeat(64), name: proxyName, size: 20, sha256: 'd'.repeat(64), key: `wozway/masters/imports/${'c'.repeat(64)}/${proxyName}` },
        output: { key: `wozway/previews/offline-backfill/${'d'.repeat(64)}/${name.replace('.insv', '.preview.mp4')}`,
            size: bytes.length, sha256: 'e'.repeat(64), durationSeconds: 1799.808, width: 1664, height: 832,
            projection: 'dual-fisheye', videoCodec: 'h264', audioCodec: 'aac', transcoded: false, faststart: true, fullDecodeVerified: true } };
}
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture(catalog: any = { version: 1, previews: [receipt()] }, withR2 = true) {
    const root = await mkdtemp(join(tmpdir(), 'offline-previews-')); roots.push(root);
    if (catalog !== null) await writeFile(join(root, 'offline-previews.json'), JSON.stringify(catalog));
    const calls: { key: string; method: string; range: string | null }[] = [];
    const transport = (async (url: any, init: any = {}) => {
        const key = decodeURIComponent(new URL(String(url)).pathname.replace('/v1/objects/', ''));
        const h = new Headers(init.headers), range = h.get('range');
        expect(h.get('authorization')).toBe('Bearer private-writer');
        calls.push({ key, method: init.method || 'GET', range });
        if (key !== receipt().output.key && key !== offlineMasterAsset(receipt()).key) return new Response(null, { status: 404 });
        const partial = range === 'bytes=2-4', payload = partial ? bytes.subarray(2, 5) : bytes;
        return new Response(init.method === 'HEAD' ? null : payload, { status: partial ? 206 : 200,
            headers: { 'content-type': key.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream', 'content-length': String(payload.length),
                'accept-ranges': 'bytes', ...(partial ? { 'content-range': 'bytes 2-4/10' } : {}) } });
    }) as typeof fetch;
    const r2 = withR2 ? new R2Archive('https://archive.example', 'private-writer', join(root, 'r2'), transport) : null;
    const library = new RecordingLibrary(root, join(root, 'masters'), join(root, 'previews'), null, 'rig-key', 'https://rig.example', undefined, r2);
    const req = (path = '/api/library', init: RequestInit = {}) => library.handle(new Request(`https://rig.example${path}`, { ...init, headers: init.headers ?? { Authorization: 'Bearer rig-key' } }));
    const detail = async () => (await req(`/api/library/${offlinePreviewId(receipt())}`)).json() as Promise<any>;
    return { root, library, req, detail, calls };
}

test('offline catalog accepts only verified packed proxy remuxes and strips unrelated runtime fields', () => {
    const value = receipt(); value.startedAt = '1000000000'; value.previewProjection = { calibration: 'wrong' }; value.root = '/private';
    value.sourceMaster.path = '/private/native'; value.output.audioSource = 'untrusted free text';
    const parsed = parseOfflinePreview(value);
    expect(offlinePreviewId(parsed)).toBe(`offline-preview-${'d'.repeat(64)}`);
    expect(JSON.stringify(parsed)).not.toContain('/private');
    expect(parsed).not.toHaveProperty('startedAt'); expect(parsed).not.toHaveProperty('previewProjection');
    const bad: Array<(v: any) => void> = [
        v => v.provenance = 'livekit', v => v.createdAt = 'unknown', v => v.masterRecordingId = '../escape',
        v => v.sourceMaster.name = '../escape.insv', v => v.sourceMaster.id = 'bad', v => v.sourceMaster.size = -1,
        v => v.sourceProxy.name = 'LRV_20260921_170747_01_006.lrv', v => v.sourceProxy.key = 'wozway/masters/other',
        v => v.output.key = 'https://external.example/file.mp4', v => v.output.key = 'wozway/previews/other.mp4',
        v => v.output.key = v.output.key.replace('offline-backfill/', 'offline-backfill/../'),
        v => v.output.fullDecodeVerified = false, v => v.output.transcoded = true, v => v.output.faststart = false,
        v => v.output.width = 1920, v => v.output.height = 833, v => v.output.durationSeconds = 0,
        v => v.output.durationSeconds = 86401, v => v.output.videoCodec = 'hevc', v => v.output.projection = 'equirectangular',
    ];
    for (const mutate of bad) { const v = receipt(); mutate(v); expect(() => parseOfflinePreview(v)).toThrow(); }
});

test('missing catalog is optional; bounded catalogs reject duplicates and unsafe files', async () => {
    const ctx = await fixture(null);
    expect(await readOfflinePreviews(ctx.root)).toEqual([]);
    const file = join(ctx.root, 'offline-previews.json');
    await writeFile(file, JSON.stringify({ version: 1, previews: [receipt(), receipt()] }));
    await expect(readOfflinePreviews(ctx.root)).rejects.toThrow('Duplicate');
    await writeFile(file, JSON.stringify({ version: 1, previews: Array(513).fill(receipt()) }));
    await expect(readOfflinePreviews(ctx.root)).rejects.toThrow();
    await writeFile(file, ' '.repeat(1024 * 1024 + 1));
    await expect(readOfflinePreviews(ctx.root)).rejects.toThrow('Metadata too large');
    await unlink(file); await writeFile(join(ctx.root, 'target.json'), JSON.stringify({ version: 1, previews: [] }));
    await symlink(join(ctx.root, 'target.json'), file); await expect(readOfflinePreviews(ctx.root)).rejects.toThrow('Unsafe');
    await unlink(file); await link(join(ctx.root, 'target.json'), file); await expect(readOfflinePreviews(ctx.root)).rejects.toThrow('Unsafe');
});

test('unassociated original gets a standalone offline preview, original download, and no invented clocks', async () => {
    const ctx = await fixture();
    const listing: any = await (await ctx.req()).json();
    expect(listing.items).toHaveLength(1); expect(listing.items[0].kind).toBe('offline-preview');
    const detail = await ctx.detail();
    expect(detail.files).toHaveLength(2); expect(detail.files[0]).toMatchObject({ id: 'video', kind: 'preview', browserPlayable: true, projection: 'dual-fisheye', storage: 'r2' });
    expect(detail.files[1]).toMatchObject({ id: 'source', kind: 'import', browserPlayable: false, name });
    expect(detail.alignment).toEqual({ timeBasis: 'source-proxy', sensorAligned: false, frameExact: false, audioSource: 'camera-proxy' });
    expect(detail.sessions).toEqual([]); expect(detail.compatibilityRequests).toBe(false); expect(detail.compatibility).toBeNull();
    for (const key of ['startedAt', 'streamStartTime', 'previewProjection', 'videoTrackId', 'masterRecordingId']) expect(detail).not.toHaveProperty(key);
    expect(JSON.stringify(detail)).not.toContain(ctx.root); expect(ctx.calls).toHaveLength(0);
    expect((await ctx.req(detail.metadataUrl)).headers.get('content-disposition')).toContain('attachment');
});

test('offline media keeps authenticated streaming, ranges, HEAD, download disposition and cookie scope', async () => {
    const ctx = await fixture(); const detail = await ctx.detail(), url = detail.files[0].url;
    expect((await ctx.req(url, { headers: {} })).status).toBe(401);
    expect((await ctx.req(url + '?key=rig-key', { headers: {} })).status).toBe(401);
    const partial = await ctx.req(url, { headers: { Authorization: 'Bearer rig-key', Range: 'bytes=2-4' } });
    expect(partial.status).toBe(206); expect(partial.headers.get('content-range')).toBe('bytes 2-4/10'); expect(await partial.text()).toBe('234');
    const head = await ctx.req(url, { method: 'HEAD' }); expect(head.status).toBe(200); expect(await head.text()).toBe('');
    const download = await ctx.req(url + '?download=1'); expect(download.headers.get('content-disposition')).toContain('.preview.mp4'); await download.body?.cancel();
    const auth = await ctx.req('/api/library/playback-session', { method: 'POST', headers: { Authorization: 'Bearer rig-key', Origin: 'https://rig.example' } });
    const cookie = auth.headers.get('set-cookie')!.split(';')[0]!;
    const playback = await ctx.req(url, { headers: { Cookie: cookie } }); expect(playback.status).toBe(200); await playback.body?.cancel();
    expect((await ctx.req(url, { headers: { Cookie: cookie, Origin: 'https://other.example' } })).status).toBe(401);
    const original = await ctx.req(detail.files[1].downloadUrl); expect(await original.text()).toBe('0123456789');
    expect(ctx.calls.every(c => ['GET', 'HEAD'].includes(c.method))).toBe(true);
});

test('master and session link offline preview by validated master association, never by nearby timestamps', async () => {
    const ctx = await fixture({ version: 1, previews: [receipt(MASTER)] });
    const masterRoot = join(ctx.root, 'masters', MASTER); await mkdir(masterRoot, { recursive: true });
    const clock = { phoneBeforeMs: 1000, phoneAfterMs: 1001, cameraMediaTime: '1', cameraTimeUnit: 'sdk-native' };
    const master = { version: 1, id: MASTER, serial: 'test-camera', streamId: 'live/stream', profile: '8k30', phase: 'finalized', files: [`/DCIM/${name}`], start: clock, stop: clock };
    const masterFile = join(masterRoot, 'recording.json'); await writeFile(masterFile, JSON.stringify(master));
    await mkdir(join(ctx.root, 'live_stream')); const logPath = join(ctx.root, 'live_stream', 'one_events.jsonl');
    await writeFile(logPath, [{ type: 'session_header', session_id: 'one', stream_id: 'live/stream', server_timestamp: 123 },
        { type: 'stream_lifecycle', master_recording_id: MASTER, stream_start_time: 1000 }].map(r => JSON.stringify(r)).join('\n') + '\n');
    const original = await readFile(masterFile, 'utf8'), originalLog = await readFile(logPath, 'utf8');
    const listing: any = await (await ctx.req()).json(); const session = listing.items.find((i: any) => i.kind === 'session');
    for (const id of [`master-${MASTER}`, session.id]) {
        const detail: any = await (await ctx.req(`/api/library/${id}`)).json();
        expect(detail.previews.some((p: any) => p.id === offlinePreviewId(receipt()))).toBe(true);
    }
    const detail = await ctx.detail(); expect(detail.masterRecordingId).toBe(MASTER); expect(detail.sessions).toHaveLength(1);
    expect(detail).not.toHaveProperty('sessionId'); expect(detail).not.toHaveProperty('startedAt'); expect(detail).not.toHaveProperty('streamStartTime');
    expect(await readFile(masterFile, 'utf8')).toBe(original); expect(await readFile(logPath, 'utf8')).toBe(originalLog);
    await writeFile(masterFile, JSON.stringify({ ...master, files: ['/DCIM/other.insv'] }));
    const unlinked = await ctx.detail(); expect(unlinked).not.toHaveProperty('masterRecordingId'); expect(unlinked.sessions).toEqual([]);
});

test('offline records cannot invoke live compatibility jobs and do not change Egress journal', async () => {
    const ctx = await fixture(); await mkdir(join(ctx.root, 'previews'));
    const journal = JSON.stringify({ version: 1, previews: [] }); await writeFile(join(ctx.root, 'previews', 'journal.json'), journal);
    const result = await ctx.req(`/api/library/${offlinePreviewId(receipt())}/compatibility`, {
        method: 'POST', headers: { Authorization: 'Bearer rig-key', Origin: 'https://rig.example' },
    });
    expect(result.status).toBe(409); expect((await result.json() as any).error).toContain('Offline previews');
    await ctx.detail(); expect(await readFile(join(ctx.root, 'previews', 'journal.json'), 'utf8')).toBe(journal);
    expect(ctx.calls).toEqual([]);
});

test('catalog refresh needs no restart, and missing archive never advertises playable local files', async () => {
    const ctx = await fixture(null); expect((await (await ctx.req()).json() as any).items).toEqual([]);
    await writeFile(join(ctx.root, 'offline-previews.json'), JSON.stringify({ version: 1, previews: [receipt()] }));
    expect((await (await ctx.req()).json() as any).items).toHaveLength(1);
    const unavailable = await fixture({ version: 1, previews: [receipt()] }, false);
    expect((await unavailable.req()).status).toBe(503);
});
