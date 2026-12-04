import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, rm, readFile, writeFile, symlink, mkdir, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { MasterArchive, MASTER_CHUNK, validManifest, validRecording } from './masters';
import { validateCommand } from './validation';
import { validCameraStatus } from './camera-status';
import { cameraFlags, createCameraPanel } from './frontend/camera-panel';

const secret = 'test-rig-secret-not-a-real-credential';
const id = '00000000-0000-0000-0000-000000000001';
const path = '/DCIM/master.insv';
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const fileId = sha(path);
const clock = { phoneBeforeMs: 1000, phoneAfterMs: 1001, cameraMediaTime: '9007199254740993', cameraTimeUnit: 'sdk-native' };
const record = { version: 1, id, serial: 'test-camera', firmware: null, streamId: 'live/rig', profile: '8k30', phase: 'finalized', files: [path], start: clock, stop: clock };
const manifest = (size = 7) => ({ record, files: [{ id: fileId, path, size }] });
const roots: string[] = [];
afterEach(async () => { for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }); });
async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'wozway-master-test-')); roots.push(root);
    return { root, archive: new MasterArchive(join(root, 'masters')) };
}
function request(route = '', method = 'GET', body?: string | Uint8Array, headers: Record<string, string> = {}) {
    return new Request(`http://localhost/api/masters/${id}${route}`, { method, body, headers: { Authorization: `Bearer ${secret}`, ...headers } });
}
async function begin(archive: MasterArchive, size = 7) { return archive.handle(request('', 'POST', JSON.stringify(manifest(size))), secret); }
async function put(archive: MasterArchive, data: Uint8Array, offset = 0, digest = sha(data)) {
    return archive.handle(request(`/files/${fileId}`, 'PUT', data, { 'X-Upload-Offset': `${offset}`, 'X-Chunk-Sha256': digest }), secret);
}
async function complete(archive: MasterArchive, digest: string) {
    return archive.handle(request(`/files/${fileId}/complete`, 'POST', JSON.stringify({ sha256: digest })), secret);
}

test('archive requires configured Bearer auth; query key cannot authorize master bytes', async () => {
    const { archive } = await setup();
    expect((await archive.handle(request(), null)).status).toBe(503);
    expect((await archive.handle(new Request(`http://localhost/api/masters/${id}?key=${secret}`), secret)).status).toBe(401);
    expect((await archive.handle(request('', 'GET', undefined, { Authorization: 'Bearer wrong' }), secret)).status).toBe(401);
    expect((await archive.handle(request(), secret)).status).toBe(404);
});
test('finalized manifest, bounded chunk and whole checksum publish atomically', async () => {
    const { archive, root } = await setup(); const bytes = new TextEncoder().encode('masters');
    expect((await begin(archive)).status).toBe(201);
    expect((await put(archive, bytes)).status).toBe(200);
    expect((await complete(archive, sha(bytes))).status).toBe(200);
    const state: any = await (await archive.handle(request(), secret)).json();
    expect(state.complete).toBe(true); expect(state.files[fileId].sha256).toBe(sha(bytes));
    expect(await readFile(join(root, 'masters', id, `${fileId}-master.insv`), 'utf8')).toBe('masters');
    expect((await put(archive, bytes)).status).toBe(409);
    expect((await complete(archive, sha(bytes))).status).toBe(200);
    expect((await complete(archive, sha('wrong'))).status).toBe(409);
});
test('restart resumes committed chunks, truncates only an uncommitted partial tail', async () => {
    const { archive, root } = await setup(); const first = new Uint8Array(MASTER_CHUNK).fill(7), last = new Uint8Array([8]);
    expect((await begin(archive, MASTER_CHUNK + 1)).status).toBe(201);
    expect((await put(archive, first)).status).toBe(200);
    const part = join(root, 'masters', id, `${fileId}.partial`);
    await writeFile(part, Buffer.concat([first, Buffer.from('uncommitted tail')]));
    const restarted = new MasterArchive(join(root, 'masters'));
    expect((await (await begin(restarted, MASTER_CHUNK + 1)).json() as any).files[fileId].offset).toBe(MASTER_CHUNK);
    expect((await put(restarted, last, MASTER_CHUNK)).status).toBe(200);
    expect((await complete(restarted, sha(Buffer.concat([first, last])))).status).toBe(200);
});
test('rename-before-manifest crash recovers without replacing completed bytes', async () => {
    const { archive, root } = await setup(); const bytes = new TextEncoder().encode('masters');
    await begin(archive); await put(archive, bytes);
    await rename(join(root, 'masters', id, `${fileId}.partial`), join(root, 'masters', id, `${fileId}-master.insv`));
    expect((await complete(new MasterArchive(join(root, 'masters')), sha(bytes))).status).toBe(200);
});
test('wrong offsets, lengths and checksums do not advance committed progress', async () => {
    const { archive } = await setup(); const bytes = new TextEncoder().encode('masters'); await begin(archive);
    expect((await put(archive, bytes, 1)).status).toBe(409);
    expect((await put(archive, new Uint8Array([1]))).status).toBe(400);
    expect((await put(archive, bytes, 0, sha('bad'))).status).toBe(422);
    expect((await archive.handle(request(`/files/${fileId}`, 'PUT', bytes, { 'X-Chunk-Sha256': sha(bytes) }), secret)).status).toBe(400);
    expect((await complete(archive, sha(bytes))).status).toBe(409);
    expect((await (await archive.handle(request(), secret)).json() as any).files[fileId].offset).toBe(0);
    await put(archive, bytes);
    expect((await complete(archive, sha('bad'))).status).toBe(422);
    expect((await (await archive.handle(request(), secret)).json() as any).complete).toBe(false);
});
test('existing manifests cannot be rebound to other metadata or source sizes', async () => {
    const { archive } = await setup(); await begin(archive);
    expect((await begin(archive)).status).toBe(200);
    expect((await begin(archive, 8)).status).toBe(409);
    const changed = { ...manifest(), record: { ...record, serial: 'other' } };
    expect((await archive.handle(request('', 'POST', JSON.stringify(changed)), secret)).status).toBe(409);
});
test('SDK metadata is independently persisted and late snapshots do not regress finalization', async () => {
    const { archive, root } = await setup();
    await archive.note(record); await archive.note({ ...record, phase: 'recording', files: [] });
    expect(JSON.parse(await readFile(join(root, 'masters', id, 'recording.json'), 'utf8')).phase).toBe('finalized');
    await expect(archive.note({ ...record, serial: 'other' })).rejects.toThrow('identity conflict');
});
test('symlink directories, partial files and manifests are rejected', async () => {
    for (const kind of ['directory', 'partial', 'manifest']) {
        const { archive, root } = await setup(); const external = join(root, 'external'); await mkdir(external);
        if (kind === 'directory') {
            await mkdir(join(root, 'masters'), { recursive: true }); await symlink(external, join(root, 'masters', id));
            expect((await begin(archive)).status).toBe(409);
        } else {
            await begin(archive); const target = join(external, 'precious'); await writeFile(target, 'keep');
            const name = kind === 'partial' ? `${fileId}.partial` : 'manifest.json';
            if (kind === 'manifest') await rm(join(root, 'masters', id, name));
            await symlink(target, join(root, 'masters', id, name));
            expect((await put(archive, new TextEncoder().encode('masters'))).status).toBe(409);
            expect(await readFile(target, 'utf8')).toBe('keep');
        }
    }
});
test('traversal, unfinalized/oversized manifests and corrupt JSON are refused', async () => {
    const { archive } = await setup();
    expect(validRecording(record)).toBe(true); expect(validManifest(manifest())).toBe(true);
    expect(validRecording({ ...record, files: ['/DCIM/../secret'] })).toBe(false);
    expect(validRecording({ ...record, start: { ...clock, cameraMediaTime: '9223372036854775808' } })).toBe(false);
    expect(validManifest({ ...manifest(), record: { ...record, phase: 'recording' } })).toBe(false);
    expect(validManifest(manifest(256 * 1024 ** 3 + 1))).toBe(false);
    expect((await archive.handle(request('', 'POST', '{'), secret)).status).toBe(400);
    expect((await archive.handle(request('', 'POST', 'x'.repeat(128 * 1024 + 1)), secret)).status).toBe(413);
    expect((await archive.handle(new Request('http://localhost/api/masters/%2e%2e%2fsecret', { headers: { Authorization: `Bearer ${secret}` } }), secret)).status).toBe(400);
});
test('chunked bodies are bounded, not only content-length', async () => {
    const { archive } = await setup(); await begin(archive, MASTER_CHUNK);
    const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(MASTER_CHUNK)); c.enqueue(new Uint8Array(1)); c.close(); } });
    const req = new Request(`http://localhost/api/masters/${id}/files/${fileId}`, { method: 'PUT', body, headers: { Authorization: `Bearer ${secret}`, 'X-Upload-Offset': '0' } });
    expect((await archive.handle(req, secret)).status).toBe(413);
});
test('command vocabulary is bounded and cannot smuggle capture overrides', () => {
    for (const action of ['start_stream','stop_stream','sync_recordings','refresh_camera','read_camera_clock','cancel_ingest']) expect(validateCommand({ type: 'command', action })).toBe(true);
    expect(validateCommand({ type: 'command', action: 'set_recording_profile', profile: '8k30' })).toBe(true);
    expect(validateCommand({ type: 'command', action: 'set_recording_profile', profile: 'arbitrary' })).toBe(false);
    for (const resolution of ['standard', 'full']) expect(validateCommand({ type: 'command', action: 'set_live_resolution', resolution })).toBe(true);
    expect(validateCommand({ type: 'command', action: 'set_live_resolution', resolution: '8k' })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'set_live_resolution' })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'start_stream', resolution: 'full' })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'ingest_masters', recordingId: id })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'ingest_masters' })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'stop_recording', recordingId: id })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'list_recordings', offset: 1000 })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'list_camera_files', offset: 50 })).toBe(true);
    expect(validateCommand({ type: 'command', action: 'format_storage' })).toBe(false);
});
test('UI loses stop authority on stale health, unowned capture and disconnect despite clock skew', () => {
    const status = { timestamp: 10_000, health: { sampledAt: 9_000, capture: 'RECORDING' }, ownedId: id };
    const device = { connected: true, camera: 'connected', stream: 'live' };
    expect(cameraFlags(status, device, 1_000_000, 1_000_100).stop).toBe(true);
    expect(cameraFlags(status, device, 1_000_000, 1_015_000).stop).toBe(false);
    expect(cameraFlags({ ...status, ownedId: null }, device, 100, 100).stop).toBe(false);
    expect(cameraFlags(status, { ...device, connected: false }, 100, 100).stop).toBe(false);
});
test('camera status rejects invented capture states and oversized catalog pages', () => {
    const status = { type: 'camera_status', timestamp: 1000, health: null, recordings: [], ingest: { phase: 'idle', bytes: 0, total: 0 } };
    expect(validCameraStatus(status)).toBe(true);
    expect(validCameraStatus({ ...status, health: { serial: 'test', sampledAt: 1000, capture: 'maybe' } })).toBe(false);
    expect(validCameraStatus({ ...status, inventory: { total: 51, offset: 0, paths: Array(51).fill(path) } })).toBe(false);
});

test('dashboard offers session start/end and quality, never independent SD or ingest controls', async () => {
    const html = await Bun.file(new URL('./frontend/index.html', import.meta.url)).text();
    for (const id of ['sd-start', 'sd-stop', 'profile-apply', 'master-ingest', 'ingest-cancel', 'master-recording'])
        expect(html.includes(`id="${id}"`)).toBe(false);
    // Recording quality is selectable, but only from Setup and only when the camera is idle.
    expect(html.includes('id="recording-profile"')).toBe(true);
    const [, setup] = html.split('<summary>Setup</summary>');
    expect(setup).toContain('id="recording-profile"');
    expect(await Bun.file(new URL('./frontend/camera-panel.js', import.meta.url)).text())
        .toContain("f.mediaIdle && d.session === 'idle' && !status?.ownedId");
    expect(html).toContain('id="btn-start-stream"'); expect(html).toContain('End session');
    for (const action of ['start_recording', 'stop_recording', 'ingest_masters']) expect(validateCommand({ type: 'command', action })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'sync_recordings', recordingId: id })).toBe(false);
});

test('session controls handle SD-only recovery, startup cancellation and legacy app safely', () => {
    const nodes = new Map<string, any>();
    const root = { querySelector(id: string) { if (!nodes.has(id)) nodes.set(id, { dataset: {}, textContent: '', disabled: false }); return nodes.get(id); } };
    const d = { connected: true, camera: 'connected', stream: 'idle', session: 'unknown' };
    const panel = createCameraPanel(root, () => d);
    const start = () => root.querySelector('#btn-start-stream');
    const end = () => root.querySelector('#btn-stop-stream');
    try {
        panel.render(); expect(start().disabled).toBe(true); // Older APK must not imply SD coupling.
        d.session = 'idle'; panel.render(); expect(start().disabled).toBe(false); expect(end().disabled).toBe(true);
        d.session = 'starting'; panel.render(); expect(start().disabled).toBe(true); expect(end().disabled).toBe(false);
        d.session = 'active'; d.stream = 'error'; panel.receive({ timestamp: Date.now(), health: null, ownedId: id });
        expect(start().textContent).toBe('Resume live'); expect(end().disabled).toBe(false);
        d.session = 'ending'; panel.render(); expect(start().disabled).toBe(true); expect(end().disabled).toBe(true);
        d.connected = false; d.session = 'active'; panel.render(); expect(start().disabled).toBe(true); expect(end().disabled).toBe(true);
    } finally { panel.dispose(); }
});

test('card maintenance commands validate confirmation and stay out of other actions', () => {
    expect(validateCommand({ type: 'command', action: 'delete_archived_recordings' })).toBe(true);
    expect(validateCommand({ type: 'command', action: 'format_storage', confirm: 'TESTCAM0000001' })).toBe(true);
    for (const bad of [{}, { confirm: '' }, { confirm: 'short' }, { confirm: 'has space' }, { confirm: 'bad/slash' }, { confirm: 123 }])
        expect(validateCommand({ type: 'command', action: 'format_storage', ...bad })).toBe(false);
    // A confirmation token must never ride along with an unrelated action.
    expect(validateCommand({ type: 'command', action: 'delete_archived_recordings', confirm: 'TESTCAM0000001' })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'stop_stream', confirm: 'TESTCAM0000001' })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'format_storage', confirm: 'TESTCAM0000001', recordingId: 'x' })).toBe(false);
});

test('explicit camera-query calibration keeps its distinct schema and cannot be mistaken for preview calibration',async()=>{
    const {validCalibration}=await import('./validation');
    const status={type:'camera_status',timestamp:1000,health:null,recordings:[],calibration:{mediaOffset:'2_500_500',mediaOffsetV2:null,mediaOffsetV3:'opaque_3',mediaOffsetV6:'',originOffset:'2_500_500',originOffsetV2:null,originOffsetV3:null,rollingShutterMs:5.53125}};
    expect(validCameraStatus(status)).toBe(true);expect(validCalibration(status.calibration)).toBe(false);
    expect(validCameraStatus({...status,calibration:{offsetV1:'different preview schema'}})).toBe(false);
    for(const bad of [{rollingShutterMs:'5'},{mediaOffset:'<script>'},{mediaOffset:'a'.repeat(4097)}])expect(validCameraStatus({...status,calibration:bad})).toBe(false);
});
