import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
let root: string, base: string, process: ReturnType<typeof Bun.spawn>, output = '';
const sockets: WebSocket[] = [];
async function until<T>(read: () => T | Promise<T>, accept: (v: NoInfer<T>) => boolean, timeout = 3000): Promise<T> {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const value = await read(); if (accept(value)) return value; await Bun.sleep(10); }
    throw Error('Timed out waiting for backend state\n' + output.slice(-2000));
}
beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'wozway-server-'));
    process = Bun.spawn([Bun.argv[0]!, join(import.meta.dir, 'index.ts')], {
        cwd: root, env: { ...Bun.env, WIZARD_SERVER_PORT: '0', WIZARD_SERVER_HOST: '127.0.0.1', RECORDINGS_PATH: root, WIZARD_HEARTBEAT_INTERVAL_MS: '200', WIZARD_HEARTBEAT_TIMEOUT_MS: '600', LIVEKIT_URL: 'ws://127.0.0.1:7880', LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'secret', WIZARD_SHARED_SECRET: 's3cret' },
        stdout: 'pipe', stderr: 'pipe',
    });
    void (async () => { for await (const chunk of process.stdout as any) output += new TextDecoder().decode(chunk); })();
    void (async () => { for await (const chunk of process.stderr as any) output += new TextDecoder().decode(chunk); })();
    await until(() => output, s => /Port: (\d+)/.test(s));
    base = 'http://127.0.0.1:' + output.match(/Port: (\d+)/)![1];
});
afterAll(async () => {
    for (const ws of sockets) ws.close();
    if (process) { process.kill(); await Promise.race([process.exited, Bun.sleep(2000).then(() => { process.kill(9); return process.exited; })]); }
    if (root) await rm(root, { recursive: true, force: true });
});
async function client(stream: string, type: 'device' | 'wizard') {
    const ws = new WebSocket(base.replace('http', 'ws') + '/?stream=' + encodeURIComponent(stream) + '&type=' + type + '&key=s3cret'), messages: any[] = [];
    sockets.push(ws); ws.onmessage = e => messages.push(JSON.parse(String(e.data)));
    await until(() => ws.readyState, s => s === WebSocket.OPEN);
    return { ws, messages, send: (v: any) => ws.send(JSON.stringify(v)),
        wait: (match: (v: any) => boolean) => until(() => messages.find(match), v => v !== undefined) };
}
const state = (stream: string, time: number | null = null, camera = 'connected') => ({
    type: 'device_state', camera, stream, session: stream === 'idle' ? 'idle' : 'active', streamStartTime: time, timestamp: Date.now(), cameraBattery: 70, phoneBattery: 50,
});
async function session(stream: string): Promise<any> {
    const status: any = await (await fetch(base + '/status', { headers: { authorization:'Bearer s3cret' } })).json();
    return status.sessions.find((s: any) => s.streamId === stream);
}
// Session logs are read from disk: the console has no session-download API.
async function logRows(streamId: string, sessionId: string): Promise<any[]> {
    const file = join(root, streamId.replaceAll('/', '_'), sessionId + '_events.jsonl');
    try { return (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map((line: string) => JSON.parse(line)); }
    catch { return []; }
}

test('wizard reconnect receives current state, batteries and sync point without waiting for another device update', async () => {
    const device = await client('snapshot', 'device'); device.send(state('live', 1234));
    await until(() => session('snapshot'), Boolean);
    const viewer = await client('snapshot', 'wizard');
    const snapshot = await viewer.wait(m => m.type === 'state_snapshot');
    expect(snapshot.deviceConnected).toBe(true); expect(snapshot.deviceState.stream).toBe('live');
    expect(snapshot.deviceState.cameraBattery).toBe(70); expect(snapshot.deviceState.phoneBattery).toBe(50);
    expect(snapshot.session.streamStartTime).toBe(1234);
    viewer.ws.close(); const next = await client('snapshot', 'wizard');
    expect((await next.wait(m => m.type === 'state_snapshot')).session.sessionId).toBe(snapshot.session.sessionId);
});

test('control disconnect preserves session; replacement sends unknown state until a new snapshot arrives', async () => {
    const device = await client('control-loss', 'device'); device.send(state('live', 2345));
    const initial = await until(() => session('control-loss'), Boolean);
    device.ws.close();
    await until(async () => (await session('control-loss'))?.hasDevice, v => v === false);
    const viewer = await client('control-loss', 'wizard');
    const offline = await viewer.wait(m => m.type === 'state_snapshot');
    expect(offline.deviceConnected).toBe(false); expect(offline.deviceState).toBeNull();
    expect(offline.session.sessionId).toBe(initial.sessionId);
    const replacement = await client('control-loss', 'device');
    const freshViewer = await client('control-loss', 'wizard');
    const syncing = await freshViewer.wait(m => m.type === 'state_snapshot');
    expect(syncing.deviceConnected).toBe(true); expect(syncing.deviceState).toBeNull();
    replacement.send(state('live', 2345));
    await freshViewer.wait(m => m.type === 'device_state' && m.stream === 'live');
    expect((await session('control-loss')).sessionId).toBe(initial.sessionId);
    replacement.send(state('starting'));
    await freshViewer.wait(m => m.type === 'device_state' && m.stream === 'starting');
    expect((await session('control-loss')).sessionId).toBe(initial.sessionId);
});

test('concurrent WebSocket events survive log initialization and invalid messages do not reach the device', async () => {
    const device = await client('messages', 'device'), viewer = await client('messages', 'wizard');
    device.send(state('live', 100));
    for (let i = 0; i < 50; i++) device.send({ type: 'sensor_update', data: { timestamp: 100 + i, imu: { accel: [1, 2, 3], gyro: [4, 5, 6] } } });
    const current = await until(() => session('messages'), Boolean);
    await until(() => logRows('messages', current.sessionId), rows => rows.filter((r: any) => r.type === 'sensor').length === 50);
    viewer.send({ type: 'command', action: 'speak', text: 123 });
    await viewer.wait(m => m.type === 'error' && m.message === 'Invalid command');
    expect(device.messages.some(m => m.type === 'command')).toBe(false);
    viewer.send(null); await viewer.wait(m => m.type === 'error' && m.message === 'Message must be an object');
    viewer.send({ type: 'command', action: 'stop_stream' });
    expect((await device.wait(m => m.type === 'command')).action).toBe('stop_stream');
    device.send(state('idle', null, 'shutdown'));
    await viewer.wait(m => m.type === 'device_state' && m.camera === 'shutdown');
});

test('unsafe stream IDs are rejected', async () => {
    const response = await fetch(base + '/?stream=../escape&type=device', { headers: { Upgrade: 'websocket', Authorization: 'Bearer s3cret' } });
    expect(response.status).toBe(400);
    expect((await readdir(root)).includes('escape')).toBe(false);
});

test('a quiet device that only answers server pings stays connected past the heartbeat timeout', async () => {
    const device = await client('quiet', 'device');
    device.ws.onmessage = e => { const m = JSON.parse(String(e.data)); device.messages.push(m); if (m.type === 'ping') device.send({ type: 'pong', timestamp: Date.now() }); };
    await Bun.sleep(1500);
    expect(device.ws.readyState).toBe(WebSocket.OPEN);
    expect(device.messages.filter(m => m.type === 'ping').length).toBeGreaterThanOrEqual(3);
    const silent = await client('quiet2', 'device');
    await until(() => silent.ws.readyState, s => s === WebSocket.CLOSED, 3000);
});

test('credential endpoints require the shared secret and validate the stream id', async () => {
    expect((await fetch(base + '/api/publish-credentials?stream=live/stream')).status).toBe(401);
    const headers = { authorization: 'Bearer s3cret' };
    expect((await fetch(base + '/api/publish-credentials?stream=../x', { headers })).status).toBe(400);
    expect((await fetch(base + '/api/publish-credentials?stream=live/stream&key=s3cret')).status).toBe(401);
    expect((await fetch(base + '/api/publish-credentials?stream=live/stream', { headers, method: 'POST' })).status).toBe(405);
    expect((await fetch(base + '/api/publish-credentials?stream=live/stream', { headers })).headers.get('cache-control')).toBe('no-store');
    const publish: any = await (await fetch(base + '/api/publish-credentials?stream=live/stream', { headers: { authorization: 'Bearer s3cret' } })).json();
    expect(publish.url).toBe('ws://127.0.0.1:7880');
    expect(publish.identity).toBe('phone');
    const viewer: any = await (await fetch(base + '/api/viewer-credentials?stream=live/stream', { headers })).json();
    expect(viewer.identity).toMatch(/^wizard-/);
    const claims = JSON.parse(Buffer.from(viewer.token.split('.')[1], 'base64url').toString());
    expect(claims.video.canPublishSources).toEqual(['microphone']);
});

test('control WebSockets cannot bypass configured shared-secret authentication', async () => {
    for (const type of ['wizard', 'device']) {
        expect((await fetch(base + `/?stream=auth&type=${type}`, { headers: { upgrade: 'websocket' } })).status).toBe(401);
        expect((await fetch(base + `/?stream=auth&type=${type}&key=wrong`, { headers: { upgrade: 'websocket' } })).status).toBe(401);
    }
});

test('media reconnect with the original live anchor does not create a new recording session', async () => {
    const device = await client('reconnect-anchor', 'device'); device.send(state('live', 6789));
    const original = await until(() => session('reconnect-anchor'), Boolean);
    const viewer = await client('reconnect-anchor', 'wizard');
    device.send(state('starting', 6789));
    await viewer.wait(m => m.type === 'device_state' && m.stream === 'starting');
    expect((await session('reconnect-anchor')).sessionId).toBe(original.sessionId);
    device.send(state('live', 6789));
    await viewer.wait(m => m.type === 'device_state' && m.stream === 'live');
    expect((await session('reconnect-anchor')).sessionId).toBe(original.sessionId);
});

test('private routes require Bearer; the read cookie is scoped and cannot administer',async()=>{
    for(const path of ['/status','/api/masters/anything']) {
        expect((await fetch(base+path)).status).toBe(401);
        expect((await fetch(base+path+'?key=s3cret')).status).toBe(401);
    }
    expect((await fetch(base+'/status',{headers:{authorization:'s3cret'}})).status).toBe(401);
    const exchange=await fetch(base+'/api/library/playback-session',{method:'POST',headers:{authorization:'Bearer s3cret',origin:base}});
    expect(exchange.status).toBe(200);const cookie=exchange.headers.get('set-cookie')!;
    expect((await fetch(base+'/api/library',{headers:{cookie}})).status).toBe(200);
    expect((await fetch(base+'/status',{headers:{cookie}})).status).toBe(401);
    expect((await fetch(base+'/api/masters/anything',{method:'POST',headers:{cookie}})).status).toBe(401);
    expect((await fetch(base+'/api/viewer-credentials?stream=live/stream',{headers:{cookie}})).status).toBe(401);
    expect((await fetch(base+'/status',{headers:{authorization:'Bearer s3cret'}})).headers.get('cache-control')).toBe('no-store');
    expect((await fetch(base+'/recordings/foo.mp4')).status).toBe(404);
    // Removed legacy surfaces stay gone even for an authorized operator.
    for(const path of ['/api/sessions','/api/library/legacy/sessions','/hooks/segment','/hooks/stream','/playback.html'])
        expect((await fetch(base+path,{headers:{authorization:'Bearer s3cret'}})).status).toBe(404);
});

test('management commands preserve validated payloads and device events are allowlisted',async()=>{
    const device=await client('management','device'),viewer=await client('management','wizard');
    viewer.send({type:'command',action:'set_volume',percent:25});
    expect((await device.wait(m=>m.action==='set_volume')).percent).toBe(25);
    viewer.send({type:'command',action:'update_app',releaseId:'v2'});
    expect((await device.wait(m=>m.action==='update_app')).releaseId).toBe('v2');
    device.send({type:'diagnostics',diagnostics:{versionCode:2,cameraPhase:'idle',mediaPhase:'idle',sessionPhase:'idle',deviceOwner:true,secret:'never relay',micRoute:'phone',configuredAudioRoute:'auto',events:[{at:123,event:'idle',secret:'never relay'}]}});
    const report=await viewer.wait(m=>m.type==='diagnostics');expect(JSON.stringify(report)).not.toContain('secret');expect(report.diagnostics.micRoute).toBe('phone');
    device.send({type:'management_result',action:'reboot_phone',status:'refused',code:'busy'});
    expect((await viewer.wait(m=>m.type==='management_result')).status).toBe('refused');
});

test('publishing failure does not finalize the logical SD-associated session',async()=>{
    const device=await client('publish-failure','device');device.send({...state('live',7890),session:'active'});
    const initial=await until(()=>session('publish-failure'),Boolean);
    device.send({...state('error',7890),session:'active',error:'media reconnecting'});await Bun.sleep(50);
    expect((await session('publish-failure')).sessionId).toBe(initial.sessionId);
    device.send({...state('idle',null),session:'idle'});await until(()=>session('publish-failure'),s=>!s);
});


test('relayed commands carry their own parameters and nothing else',async()=>{
    const device=await client('relay','device'),viewer=await client('relay','wizard');
    viewer.send({type:'command',action:'format_storage',confirm:'TESTCAM0000001'});
    const format=await device.wait(m=>m.action==='format_storage');
    expect(format.confirm).toBe('TESTCAM0000001');expect(Object.keys(format).sort()).toEqual(['action','confirm','type']);
    viewer.send({type:'command',action:'delete_archived_recordings'});
    const remove=await device.wait(m=>m.action==='delete_archived_recordings');
    expect(Object.keys(remove).sort()).toEqual(['action','type']);
    // A confirmation must never be forged onto a different action by the relay.
    viewer.send({type:'command',action:'stop_stream',confirm:'TESTCAM0000001'});
    await viewer.wait(m=>m.type==='error'&&m.message==='Invalid command');
    expect(device.messages.some(m=>m.action==='stop_stream')).toBe(false);
});

test('diagnostics relay forwards machine phases and journal shape, dropping anything unvetted',async()=>{
    const device=await client('diag','device'),viewer=await client('diag','wizard');
    device.send({type:'diagnostics',diagnostics:{versionCode:61,deviceOwner:true,cameraPhase:'CONNECTED',mediaPhase:'idle',sessionPhase:'idle',
        configurationBoundaryHeld:true,cameraError:'Timed out waiting for 30000 ms',mediaError:null,
        journal:{available:true,records:3,owned:false,uncertain:1,unfinalized:0,pendingSync:2,captureState:'RECORDING',paths:['/DCIM/secret.insv']},
        secret:'never relay',events:[{at:1,event:'discontinuity_capture_unowned'}]}});
    const report=await viewer.wait(m=>m.type==='diagnostics');
    expect(report.diagnostics.configurationBoundaryHeld).toBe(true);
    expect(report.diagnostics.cameraError).toBe('Timed out waiting for 30000 ms');
    expect(report.diagnostics.journal).toEqual({available:true,records:3,owned:false,uncertain:1,unfinalized:0,pendingSync:2,captureState:'RECORDING'});
    expect(report.diagnostics.events[0].event).toBe('discontinuity_capture_unowned');
    // Journal file paths, unknown keys and absent errors never reach a dashboard.
    expect(JSON.stringify(report)).not.toContain('secret');
    expect(JSON.stringify(report)).not.toContain('DCIM');
    expect('mediaError' in report.diagnostics).toBe(false);
    device.send({type:'diagnostics',diagnostics:{versionCode:61,deviceOwner:true,cameraPhase:'CONNECTED',mediaPhase:'idle',sessionPhase:'idle',
        journal:{available:true,records:-1,owned:false,uncertain:0,unfinalized:0,pendingSync:0,captureState:'IDLE'},events:[]}});
    const second=await viewer.wait(m=>m.type==='diagnostics'&&m.diagnostics.events.length===0);
    expect('journal' in second.diagnostics).toBe(false);
});

test('viewer reception faults are recorded server-side, bounded and authenticated', async () => {
    const post = (body: unknown, key = 's3cret') => fetch(base + '/api/viewer-faults', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
    {
        // A fault an operator saw must outlive their tab.
        expect((await post({ fault: 'Video froze 1.2s of the last 3s · SD unaffected', detail: 'jitter 30ms · 14 retransmits', stream: 'live/stream' })).status).toBe(200);
        const read = await fetch(base + '/api/viewer-faults', { headers: { Authorization: 'Bearer s3cret' } });
        const { faults } = await read.json() as any;
        expect(faults[0].fault).toContain('Video froze');
        expect(faults[0].detail).toContain('retransmits');
        expect(Number.isSafeInteger(faults[0].at)).toBe(true);
        // Unauthenticated reports are refused, and junk never reaches the record.
        expect((await post({ fault: 'x' }, 'wrong-key-wrong-key-wrong')).status).toBe(401);
        expect((await post({ detail: 'no fault text' })).status).toBe(400);
        // Oversized text is truncated rather than stored whole.
        await post({ fault: 'F'.repeat(5000), detail: 'D'.repeat(5000), stream: 'S'.repeat(500) });
        const after = await (await fetch(base + '/api/viewer-faults', { headers: { Authorization: 'Bearer s3cret' } })).json() as any;
        expect(after.faults[0].fault.length).toBe(200);
        expect(after.faults[0].detail.length).toBe(120);
        expect(after.faults[0].stream.length).toBe(64);
        // A console that breaks on load must report that too: this page once died silently.
        await post({ kind: "script", fault: "TypeError: Cannot set properties of null (setting innerHTML)", detail: "live-viewer.js:42" });
        const scripts = await (await fetch(base + "/api/viewer-faults", { headers: { Authorization: "Bearer s3cret" } })).json() as any;
        expect(scripts.faults[0].kind).toBe("script");
        expect(scripts.faults[0].fault).toContain("innerHTML");
        expect(scripts.faults.find((f: any) => f.fault.includes("Video froze")).kind).toBe("reception");
    }
});

test('camera-reported lens calibration is relayed, bounded and shape-checked', async () => {
    const { validCalibration, validateDeviceState } = await import('./validation');
    const good = { offsetV1: '2_1920.5_1080.2_1024.0', offsetV6: '3_1_2', state: 1, detectedType: 2,
        srcWidth: 5760, srcHeight: 2880, dstWidth: 1280, dstHeight: 640, cropOffsetX: 0, cropOffsetY: 12 };
    expect(validCalibration(good)).toBe(true);
    expect(validCalibration(undefined)).toBe(true);           // absent until a stream reports it
    // The camera's format is opaque to us, so accept only plain characters and bounded length.
    expect(validCalibration({ ...good, offsetV1: 'x'.repeat(401) })).toBe(false);
    expect(validCalibration({ ...good, offsetV1: '<script>' })).toBe(false);
    expect(validCalibration({ ...good, srcWidth: 1e9 })).toBe(false);
    expect(validCalibration({ ...good, srcWidth: 1.5 })).toBe(false);
    // It travels on device_state, and bad calibration invalidates the whole message rather than
    // being quietly dropped: the relay has silently discarded fields twice before.
    const state = { type: 'device_state', camera: 'connected', stream: 'live', timestamp: Date.now() };
    expect(validateDeviceState({ ...state, calibration: good })).toBe(true);
    expect(validateDeviceState({ ...state, calibration: { srcWidth: 'wide' } })).toBe(false);
});

test('every relayed command is logged with the connection that sent it', async () => {
    // Two sessions ended today on a stop_stream nobody would own. The log said what, not who.
    const source = await Bun.file(new URL('./index.ts', import.meta.url)).text();
    expect(source).toMatch(/Command: \$\{data\.action\}.*wizard #\$\{connInfo\.connectionId\}, connected .*s ago/);
});

test('protections relay is bounded and drops anything that is not a flag, an enum or a short warning', async () => {
    const dev = await client('live/stream', 'device'), wiz = await client('live/stream', 'wizard');
    dev.send({ type: 'diagnostics', diagnostics: { versionCode: 61, deviceOwner: false, cameraPhase: 'CONNECTED', mediaPhase: 'live', sessionPhase: 'active', events: [],
        protections: { wakeLock: true, wifiLock: false, onWifi: true, standbyBucket: 'ACTIVE', thermal: 'MODERATE',
            warnings: ['Wi-Fi may enter power save: Wi-Fi lock not held', '<script>alert(1)</script>', 'x'.repeat(500)],
            secretPath: '/data/user/0/com.wozway.app/files', wakeLockName: 'wozway:camera' } } });
    const got = await wiz.wait(m => m.type === 'diagnostics');
    expect(got.diagnostics.protections).toEqual({ wakeLock: true, wifiLock: false, onWifi: true, standbyBucket: 'ACTIVE', thermal: 'MODERATE',
        warnings: ['Wi-Fi may enter power save: Wi-Fi lock not held'] });
});

test('unparsed camera payload shapes are relayed as shapes, never as data', async () => {
    const dev = await client('live/stream', 'device'), wiz = await client('live/stream', 'wizard');
    dev.send({ type: 'diagnostics', diagnostics: { versionCode: 61, deviceOwner: false, cameraPhase: 'CONNECTED', mediaPhase: 'live', sessionPhase: 'active', events: [],
        frameShape: { type: 'GYRO', samples: 8, sizes: [56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56, 56], firstBytesHex: 'deadbeef', path: '/data/user/0/secret' } } });
    const got = await wiz.wait(m => m.type === 'diagnostics');
    // Bounded: at most 16 sizes, hex only, and nothing else carried through.
    expect(got.diagnostics.frameShape).toEqual({ type: 'GYRO', samples: 8, sizes: Array(16).fill(56), firstBytesHex: 'deadbeef' });
    // Junk is refused outright rather than half-forwarded.
    dev.send({ type: 'diagnostics', diagnostics: { versionCode: 61, deviceOwner: false, cameraPhase: 'CONNECTED', mediaPhase: 'live', sessionPhase: 'active', events: [],
        frameShape: { type: '../etc/passwd', samples: 8, sizes: [], firstBytesHex: 'zz' } } });
    const second = await wiz.wait(m => m.type === 'diagnostics' && m.diagnostics.frameShape === undefined);
    expect(second.diagnostics.frameShape).toBeUndefined();
});


test('a new publication timestamp stays inside the same SD session and busy refusals are delivered',async()=>{
    const device=await client('retry-master','device'), wiz=await client('retry-master','wizard');
    const master='00000000-0000-4000-8000-000000000001';
    device.send({...state('error'),session:'active',masterRecordingId:master});
    const first=await until(()=>session('retry-master'),Boolean);
    device.send({...state('live',12345),masterRecordingId:master});
    await wiz.wait(m=>m.type==='device_state'&&m.streamStartTime===12345);
    device.send({...state('live',67890),masterRecordingId:master});
    await wiz.wait(m=>m.type==='device_state'&&m.streamStartTime===67890);
    expect((await session('retry-master')).sessionId).toBe(first.sessionId);
    device.send({type:'management_result',action:'stop_stream',status:'refused',code:'management_busy'});
    expect((await wiz.wait(m=>m.type==='management_result')).code).toBe('management_busy');
    const rows=await logRows('retry-master',first.sessionId);
    expect(rows.filter(r=>r.type==='stream_lifecycle').length).toBe(3);
    device.send({...state('live',70000),masterRecordingId:'00000000-0000-4000-8000-000000000002'});
    expect((await until(()=>session('retry-master'),s=>s&&s.sessionId!==first.sessionId)).sessionId).not.toBe(first.sessionId);
});

test('preview calibration is relayed, restored on reconnect and logged on changes including absence',async()=>{
    const stream='preview-calibration-path',device=await client(stream,'device'),viewer=await client(stream,'wizard');
    const calibration={offsetV1:'2_500_500_500_0_0_90_500_1500_500_0_0_90_2000_1000_1',offsetV3:'opaque_3',srcWidth:1000,srcHeight:1000,dstWidth:990,dstHeight:990,cropOffsetX:0,cropOffsetY:0,previewWidth:1920,previewHeight:960,previewFps:30,stabOffset:'opaque_3'};
    const message={...state('live',1234),videoTrackId:'TR_calibration',calibration};device.send(message);
    const relayed=await viewer.wait(m=>m.type==='device_state');expect(relayed.calibration).toEqual(calibration);
    const query={type:'camera_status',timestamp:Date.now(),health:null,recordings:[],calibration:{mediaOffset:'separate_query',rollingShutterMs:5.5}};
    device.send(query);expect((await viewer.wait(m=>m.type==='camera_status')).calibration).toEqual(query.calibration);
    const current=await until(()=>session(stream),Boolean);
    const first=await until(()=>logRows(stream,current.sessionId),rows=>rows.some(r=>r.type==='stream_lifecycle'));
    expect(first.filter(r=>r.type==='preview_calibration')).toHaveLength(1);
    expect(first.find(r=>r.type==='preview_calibration')).toMatchObject({video_track_id:'TR_calibration',stream_start_time:1234,calibration});
    const reconnect=await client(stream,'wizard'),snapshot=await reconnect.wait(m=>m.type==='state_snapshot');
    expect(snapshot.deviceState.calibration).toEqual(calibration);expect(snapshot.deviceState.videoTrackId).toBe('TR_calibration');expect(snapshot.cameraStatus.calibration).toEqual(query.calibration);
    device.send(message);device.send(message);device.send({...message,phoneBattery:72});
    await viewer.wait(m=>m.type==='device_state' && m.phoneBattery===72);
    expect((await logRows(stream,current.sessionId)).filter(r=>r.type==='stream_lifecycle')).toHaveLength(1);
    expect((await logRows(stream,current.sessionId)).filter(r=>r.type==='preview_calibration')).toHaveLength(1);
    device.send({...message,calibration:undefined});
    const absent=await until(()=>logRows(stream,current.sessionId),rows=>rows.filter(r=>r.type==='preview_calibration').length===2);
    expect(absent.filter(r=>r.type==='preview_calibration').at(-1).calibration).toBeNull();
});

test('camera up is validated, relayed and restored, with source-bound log rows and no heartbeat lifecycle spam',async()=>{
    const stream='camera-up-path',device=await client(stream,'device'),viewer=await client(stream,'wizard');
    const up={profile:'x5-fisheye-56-v1',status:'ready',up:[1,0,0],cameraTimeMs:2000,alignmentTimeMs:1900};
    const message={...state('live',1234),videoTrackId:'TR_up',cameraUp:up};device.send(message);
    expect((await viewer.wait(m=>m.type==='device_state')).cameraUp).toEqual(up);
    const current=await until(()=>session(stream),Boolean);
    const first=await until(()=>logRows(stream,current.sessionId),rows=>rows.some(r=>r.type==='camera_up'));
    expect(first.find(r=>r.type==='camera_up')).toMatchObject({video_track_id:'TR_up',stream_start_time:1234,camera_up:up});
    const reconnect=await client(stream,'wizard');expect((await reconnect.wait(m=>m.type==='state_snapshot')).deviceState.cameraUp).toEqual(up);
    device.send({...message,cameraUp:{...up,cameraTimeMs:3000}});
    await viewer.wait(m=>m.cameraUp?.cameraTimeMs===3000);
    const second=await until(()=>logRows(stream,current.sessionId),rows=>rows.filter(r=>r.type==='camera_up').length===2);
    expect(second.filter(r=>r.type==='stream_lifecycle')).toHaveLength(1);
    device.send({...message,cameraUp:{...up,up:[0,0,0]},phoneBattery:1});
    device.send({...message,cameraUp:null,phoneBattery:2});
    await viewer.wait(m=>m.phoneBattery===2);expect(viewer.messages.some(m=>m.phoneBattery===1)).toBe(false);
    const absent=await until(()=>logRows(stream,current.sessionId),rows=>rows.filter(r=>r.type==='camera_up').length===3);
    expect(absent.filter(r=>r.type==='camera_up').at(-1).camera_up).toBeNull();
});

test('physical USB and SDK states survive relay and reconnect without implying capture readiness',async()=>{
    const stream='connection-presence',device=await client(stream,'device'),viewer=await client(stream,'wizard');
    const message={...state('idle'),session:'idle',camera:'disconnected',cameraPhase:'FAILED',cameraUsb:'present',cameraAutoConnect:true};
    device.send(message);
    expect(await viewer.wait(m=>m.type==='device_state')).toMatchObject(message);
    const joined=await client(stream,'wizard');
    expect((await joined.wait(m=>m.type==='state_snapshot')).deviceState).toMatchObject(message);
    device.send({...message,cameraUsb:'bad',phoneBattery:1});
    device.send({...message,cameraUsb:'absent',phoneBattery:2});
    await viewer.wait(m=>m.phoneBattery===2);expect(viewer.messages.some(m=>m.phoneBattery===1)).toBe(false);
});
