import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Sessions, appendSessionLog } from './sessions';
import { validateCommand, validateDeviceState, validateSensorData } from './validation';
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

test('Android shutdown state and well-formed commands are accepted; malformed inputs are rejected', () => {
    expect(validateDeviceState({ type: 'device_state', camera: 'shutdown', stream: 'idle', timestamp: 1, phoneBattery: 0 })).toBe(true);
    for (const v of [null, [], { type: 'device_state', camera: 'connected', stream: 'live', timestamp: '1' },
        { type: 'device_state', camera: 'connected', stream: 'idle', timestamp: 1, phoneBattery: 101 }]) expect(validateDeviceState(v)).toBe(false);
    expect(validateCommand({ type: 'command', action: 'shutdown_camera' })).toBe(true);
    expect(validateCommand({ type: 'command', action: 'speak', text: 'Hello' })).toBe(true);
    for (const v of [null, [], { type: 'command', action: 'format' }, { type: 'command', action: 'speak', text: '  ' },
        { type: 'command', action: 'speak', text: 123 }]) expect(validateCommand(v)).toBe(false);
    expect(validateSensorData({ timestamp: 1, imu: { accel: [0, 1, 'x'], gyro: [0, 1, 2] } })).toBe(false);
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

test('read-only preview diagnostics retain their own source and clear on absence or disconnect',()=>{
    const live={type:'device_state',camera:'connected',stream:'live',calibration:{offsetV1:'opaque',dstWidth:990}};
    const d=reduceDeviceState(emptyDeviceState(),live);expect(d.calibration).toEqual(live.calibration);
    expect(reduceDeviceState(d,{...live,calibration:undefined}).calibration).toBeNull();
    expect(reduceDeviceState(d,{type:'device_disconnected'}).calibration).toBeNull();
    expect(reduceDeviceState(d,{type:'camera_status',calibration:{mediaOffset:'query'}}).calibration).toEqual(live.calibration);
});
