import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, writeFile, mkdir, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Sessions, appendSessionLog } from './sessions';
import { createBundleResponse, streamWithCleanup } from './bundle';
import { validateCommand, validateDeviceState, validateSensorData, validateSegmentHook, validateStreamHook } from './validation';
import { emptyDeviceState, reduceDeviceState } from './frontend/device-state.js';
const fixtures: string[] = [];
async function fixture() { const dir = await mkdtemp(join(tmpdir(), 'wozway-unit-')); fixtures.push(dir); return dir; }
afterEach(async () => { await Promise.all(fixtures.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
const rows = async (file: string) => (await readFile(file, 'utf8')).trim().split('\n').map(s => JSON.parse(s));

test('concurrent initial events write one header, in order, without losing entries', async () => {
    const store = new Sessions(await fixture()), session = store.getOrCreate('live/stream');
    await Promise.all(Array.from({ length: 100 }, (_, i) => appendSessionLog(session, {
        type: 'device_event', event: 'connected', server_timestamp: i, connection_id: i,
    })));
    const log = await rows(session.logFilePath);
    expect(log).toHaveLength(101);
    expect(log[0].type).toBe('session_header');
    expect(log.slice(1).map(x => x.connection_id)).toEqual(Array.from({ length: 100 }, (_, i) => i));
});

test('an existing log is never truncated when initialization collides', async () => {
    const store = new Sessions(await fixture()), session = store.getOrCreate('live/stream');
    await mkdir(resolve(session.logFilePath, '..'), { recursive: true });
    await writeFile(session.logFilePath, 'original\n');
    await expect(appendSessionLog(session, { type: 'session_end', reason: 'test', server_timestamp: 1 })).rejects.toThrow();
    expect(await readFile(session.logFilePath, 'utf8')).toBe('original\n');
});

test('a failed initialization is reported and the queue can recover after the filesystem is fixed', async () => {
    const root = await fixture(), blocked = join(root, 'blocked'); await writeFile(blocked, 'not a directory');
    const session = new Sessions(blocked).getOrCreate('live/stream');
    const entry = { type: 'session_end', reason: 'test', server_timestamp: 1 } as const;
    await expect(appendSessionLog(session, entry)).rejects.toThrow();
    await rm(blocked); await appendSessionLog(session, entry);
    expect((await rows(session.logFilePath)).map(x => x.type)).toEqual(['session_header', 'session_end']);
});

test('late completion belongs to the old session, including after backend restart', async () => {
    const root = await fixture(), store = new Sessions(root), old = store.getOrCreate('live/stream');
    old.streamStartTime = 1234;
    const segment = { path: 'live/stream_web', segmentPath: join(root, 'old.mp4') };
    expect(await store.segment({ ...segment, event: 'create' })).toBe(true);
    store.end(old, 'device_idle');
    const next = store.getOrCreate('live/stream');
    await appendSessionLog(next, { type: 'stream_lifecycle', event: 'starting', server_timestamp: Date.now() });
    expect(await store.segment({ ...segment, event: 'complete', duration: '1.5' })).toBe(true);
    expect(old.streamStartTime).toBe(1234);
    expect((await rows(next.logFilePath)).some(x => x.type === 'video_segment')).toBe(false);
    await store.flush();
    const restarted = new Sessions(root);
    expect(await restarted.segment({ ...segment, event: 'complete', duration: '1.5' })).toBe(true);
    expect((await rows(old.logFilePath)).filter(x => x.event === 'complete')).toHaveLength(2);
});

test('missing creation, unrelated media path and ambiguous late creation are not assigned to an active session', async () => {
    const root = await fixture(), store = new Sessions(root), old = store.getOrCreate('live/stream');
    expect(await store.segment({ path: 'unrelated', segmentPath: join(root, 'a.mp4'), event: 'create' })).toBe(false);
    expect(await store.segment({ path: 'live/stream_web', segmentPath: join(root, 'missing.mp4'), event: 'complete' })).toBe(false);
    store.end(old, 'device_idle');
    expect(await store.segment({ path: 'live/stream_web', segmentPath: join(root, 'unknown-time.mp4'), event: 'create' })).toBe(false);
    store.getOrCreate('live/stream');
    expect(await store.segment({ path: 'live/stream_web', segmentPath: join(root, 'unknown-time.mp4'), event: 'create' })).toBe(false);
    await store.flush();
});

test('source identity keeps stale not_ready hooks away from the newer session', async () => {
    const store = new Sessions(await fixture()), old = store.getOrCreate('live/stream');
    expect(await store.media({ path: 'live/stream', event: 'ready', sourceId: 'old' })).toBe(true);
    store.end(old, 'device_idle'); const next = store.getOrCreate('live/stream');
    await store.media({ path: 'live/stream', event: 'ready', sourceId: 'new' });
    expect(await store.media({ path: 'live/stream', event: 'not_ready', sourceId: 'old' })).toBe(true);
    expect(await store.media({ path: 'other', event: 'not_ready', sourceId: 'new' })).toBe(false);
    expect((await rows(next.logFilePath)).some(x => x.event === 'stream_not_ready')).toBe(false);
});

test('Android shutdown state and well-formed commands are accepted; malformed inputs are rejected', () => {
    expect(validateDeviceState({ type: 'device_state', camera: 'shutdown', stream: 'idle', timestamp: 1, phoneBattery: 0 })).toBe(true);
    for (const v of [null, [], { type: 'device_state', camera: 'connected', stream: 'live', timestamp: '1' },
        { type: 'device_state', camera: 'connected', stream: 'idle', timestamp: 1, phoneBattery: 101 }]) expect(validateDeviceState(v)).toBe(false);
    expect(validateCommand({ type: 'command', action: 'shutdown_camera' })).toBe(true);
    expect(validateCommand({ type: 'command', action: 'speak', text: 'Hello' })).toBe(true);
    for (const v of [null, [], { type: 'command', action: 'format' }, { type: 'command', action: 'speak', text: '  ' },
        { type: 'command', action: 'speak', text: 123 }]) expect(validateCommand(v)).toBe(false);
    expect(validateSensorData({ timestamp: 1, imu: { accel: [0, 1, 'x'], gyro: [0, 1, 2] } })).toBe(false);
    expect(validateStreamHook({ event: 'not_ready', path: 'live/stream' })).toBe(false);
    expect(validateSegmentHook({ event: 'complete', path: 'live/stream', segmentPath: '/etc/passwd.mp4' }, '/recordings')).toBe(false);
    expect(validateSegmentHook({ event: 'complete', path: '../escape', segmentPath: '/recordings/a.mp4' }, '/recordings')).toBe(false);
});

test('reconnect snapshots restore full state; disconnect and replacement do not retain false live status', () => {
    const live = { type: 'device_state', camera: 'connected', stream: 'live', streamStartTime: 42, cameraBattery: 80, phoneBattery: 0 };
    const state = reduceDeviceState(emptyDeviceState(), { type: 'state_snapshot', deviceConnected: true, deviceState: live });
    expect(state.stream).toBe('live'); expect(state.phoneBattery).toBe(0); expect(state.streamStartTime).toBe(42);
    for (const type of ['device_disconnected', 'control_disconnected', 'device_connected']) {
        const next = reduceDeviceState(state, { type }); expect(next.stateKnown).toBe(false); expect(next.stream).toBe('unknown'); expect(next.streamStartTime).toBeNull();
    }
    expect(reduceDeviceState(state, { type: 'state_snapshot', deviceConnected: false, deviceState: live }).stateKnown).toBe(false);
});

async function bundleFixture() {
    const root = await fixture(), recordings = join(root, 'recordings'), tempRoot = join(root, 'exports');
    await mkdir(recordings); await mkdir(tempRoot);
    const video = join(recordings, 'input.mp4'), log = join(recordings, 'events.jsonl');
    await writeFile(video, 'original video'); await writeFile(log, 'original log\n');
    return { recordings, tempRoot, video, log, options: {
        recordingsPath: recordings, tempRoot, signal: new AbortController().signal,
        sessionData: { header: { sessionId: 'test', streamId: 'live/stream', createdAt: 'now' } }, jsonlPath: log,
        videos: [{ arcName: 'video_000.mp4', diskPath: video, startMs: 0, durationSec: 1 }],
    } };
}

test('bundle is complete and generated workspace is removed after delivery', async () => {
    const f = await bundleFixture(), response = await createBundleResponse(f.options);
    const zip = new Uint8Array(await response.arrayBuffer()); expect(zip[0]).toBe(0x50); expect(zip[1]).toBe(0x4b);
    // Verify contents using the same ZIP reader already used by the playback UI.
    const JSZip = (await import('jszip')).default, archive = await JSZip.loadAsync(zip);
    expect(await archive.file('video_000.mp4')!.async('string')).toBe('original video');
    expect(await archive.file('events.jsonl')!.async('string')).toBe('original log\n');
    expect(await readdir(f.tempRoot)).toEqual([]); expect(await readFile(f.video, 'utf8')).toBe('original video');
});

test('bundle cancellation, setup failure and pre-abort clean only generated files', async () => {
    const f = await bundleFixture(), response = await createBundleResponse(f.options);
    await response.body!.cancel(); expect(await readdir(f.tempRoot)).toEqual([]);
    await expect(createBundleResponse({ ...f.options, jsonlPath: join(f.recordings, 'missing') })).rejects.toThrow();
    expect(await readdir(f.tempRoot)).toEqual([]);
    const abort = new AbortController(); abort.abort();
    await expect(createBundleResponse({ ...f.options, signal: abort.signal })).rejects.toThrow();
    expect(await readdir(f.tempRoot)).toEqual([]); expect(await readFile(f.video, 'utf8')).toBe('original video');
});

test('bundle cannot follow a recording symlink outside the recording root', async () => {
    const f = await bundleFixture(), outside = join(await fixture(), 'private.mp4'); await writeFile(outside, 'private');
    const link = join(f.recordings, 'link.mp4'); await symlink(outside, link);
    await expect(createBundleResponse({ ...f.options, videos: [{ ...f.options.videos[0]!, diskPath: link }] })).rejects.toThrow('outside recordings');
    expect(await readdir(f.tempRoot)).toEqual([]); expect(await readFile(outside, 'utf8')).toBe('private');
});

test('stream read errors invoke export cleanup', async () => {
    let cleaned = 0;
    const stream = streamWithCleanup(new ReadableStream({ pull() { throw Error('read failed'); } }), async () => { cleaned++; }, new AbortController().signal);
    await expect(new Response(stream).arrayBuffer()).rejects.toThrow('read failed');
    expect(cleaned).toBe(1);
});

test('short segments get a thumbnail; failed remux does not replace originals or completed outputs', async () => {
    const dir = await fixture(), segment = join(dir, 'camera clip.mp4');
    const make = Bun.spawn(['ffmpeg','-v','error','-f','lavfi','-i','color=c=blue:s=64x64:r=10','-t','0.3','-c:v','libx264',segment], { stderr: 'pipe' });
    expect(await make.exited).toBe(0);
    const original = await readFile(segment), script = resolve(import.meta.dir, 'scripts/process-segment.sh');
    const run = Bun.spawn(['bash', script, segment], { stdout: 'ignore', stderr: 'pipe' });
    const errors = await new Response(run.stderr).text(); expect(await run.exited, errors).toBe(0);
    const output = segment.replace('.mp4', '_faststart.mp4'), before = await readFile(output);
    expect(JSON.parse(await readFile(segment.replace('.mp4', '_meta.json'), 'utf8')).has_thumbnail).toBe(true);
    expect(await readFile(segment)).toEqual(original);
    const bin = join(dir, 'bin'); await mkdir(bin);
    await writeFile(join(bin, 'ffmpeg'), '#!/bin/bash\nprintf partial > "${@: -1}"\nexit 1\n', { mode: 0o755 });
    const failed = Bun.spawn(['bash', script, segment], { env: { ...process.env, PATH: bin + ':' + process.env.PATH }, stdout: 'ignore', stderr: 'pipe' });
    expect(await failed.exited).not.toBe(0); expect(await readFile(output)).toEqual(before); expect(await readFile(segment)).toEqual(original);
    expect((await readdir(dir)).filter(n => n.startsWith('.process-segment.'))).toEqual([]);
});

test('aborting an active download cancels the reader and removes generated files', async () => {
    let cancelled = false, cleaned = false;
    const abort = new AbortController();
    const source = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); }, cancel() { cancelled = true; } });
    const stream = streamWithCleanup(source, async () => { cleaned = true; }, abort.signal);
    const reader = stream.getReader(); expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    abort.abort(); expect((await reader.read()).done).toBe(true);
    expect(cancelled).toBe(true); expect(cleaned).toBe(true);
});

test('delayed create uses the segment timestamp instead of a newer active session', async () => {
    const root = await fixture(), store = new Sessions(root), old = store.getOrCreate('live/stream');
    const time = Date.now(); old.startTimestamp = time - 5000;
    store.end(old, 'device_idle'); old.endedAt = time - 2000;
    const next = store.getOrCreate('live/stream');
    const start = time - 3000, name = `test_${Math.floor(start / 1000)}_${String(start % 1000 * 1000).padStart(6, '0')}.mp4`;
    expect(await store.segment({ event: 'create', path: 'live/stream_web', segmentPath: join(root, name) })).toBe(true);
    expect((await rows(old.logFilePath)).some(x => x.type === 'video_segment')).toBe(true);
    expect(await Bun.file(next.logFilePath).exists()).toBe(false);
    await store.flush();
});

test('nonzero zip exit is reported, stderr is drained, and the workspace is removed', async () => {
    const f = await bundleFixture(), bin = join(await fixture(), 'bin'); await mkdir(bin);
    await writeFile(join(bin, 'zip'), '#!/bin/bash\nhead -c 131072 /dev/zero >&2\nexit 7\n', { mode: 0o755 });
    const failed = Bun.spawn([join(bin, 'zip')], { stdout: 'ignore', stderr: 'pipe' });
    const spawn = spyOn(Bun, 'spawn').mockReturnValue(failed as any);
    try {
        await expect(createBundleResponse(f.options)).rejects.toThrow('zip failed (7)');
    } finally { spawn.mockRestore(); }
    expect(await readdir(f.tempRoot)).toEqual([]);
    expect(await readFile(f.video, 'utf8')).toBe('original video');
});

test('thin-app media state validates mic route and camera anchor; stop_service is remotely dispatchable', () => {
    const state = { type: 'device_state', camera: 'connected', stream: 'live', timestamp: 1, cameraTimestampMs: 1234, micRoute: 'phone' };
    expect(validateDeviceState(state)).toBe(true);
    expect(validateDeviceState({ ...state, micRoute: 'unknown-device' })).toBe(false);
    expect(validateDeviceState({ ...state, cameraTimestampMs: -1 })).toBe(false);
    expect(validateCommand({ type: 'command', action: 'stop_service' })).toBe(true);
});

test('preview completion after session rollover/restart logs only to the exact durable owner',async()=>{
    const root=await fixture(),store=new Sessions(root),old=store.getOrCreate('preview-owner');
    await appendSessionLog(old,{type:'stream_lifecycle',event:'live',server_timestamp:1,stream_start_time:123});
    store.end(old,'new_stream_start');const next=store.getOrCreate('preview-owner');
    await appendSessionLog(next,{type:'stream_lifecycle',event:'live',server_timestamp:2,stream_start_time:456});await store.flush();
    const restart=new Sessions(root);
    await restart.notePreview('preview-owner',old.sessionId,{type:'preview_capture',server_timestamp:3,preview_id:'preview-id',status:'complete'});
    expect((await rows(old.logFilePath)).at(-1).status).toBe('complete');
    expect((await rows(next.logFilePath)).some(row=>row.type==='preview_capture')).toBe(false);
    expect(restart.active.size).toBe(0);
    const restored=await restart.restore('preview-owner',next.sessionId,456);expect(restored?.streamStartTime).toBe(456);
    await expect(restart.notePreview('other-stream',old.sessionId,{type:'preview_capture',server_timestamp:4})).rejects.toThrow('unavailable');
});
