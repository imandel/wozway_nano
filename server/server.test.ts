import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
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
    type: 'device_state', camera, stream, streamStartTime: time, timestamp: Date.now(), cameraBattery: 70, phoneBattery: 50,
});
async function session(stream: string): Promise<any> {
    const status: any = await (await fetch(base + '/status', { headers: { authorization:'Bearer s3cret' } })).json();
    return status.sessions.find((s: any) => s.streamId === stream);
}
async function data(id: string): Promise<any> { return (await fetch(base + '/api/sessions/' + id, { headers: { authorization:'Bearer s3cret' } })).json(); }
async function hook(path: string, body: any) { return fetch(base + '/hooks/' + path, { method: 'POST', headers: { authorization:'Bearer s3cret' }, body: JSON.stringify(body) }); }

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
    const next = await until(() => session('control-loss'), s => s && s.sessionId !== initial.sessionId);
    expect(next.streamStartTime).toBeNull();
});

test('HTTP segment completion after stop/restart remains in the old session and preserves video_ms', async () => {
    const device = await client('live/stream', 'device'); device.send(state('live', 3000));
    const old = await until(() => session('live/stream'), Boolean);
    const dir = join(root, 'live/stream_web'); await mkdir(dir, { recursive: true });
    const now = Date.now(), segmentPath = join(dir, `test_${Math.floor(now / 1000)}_${String(now % 1000 * 1000).padStart(6, '0')}.mp4`);
    expect((await hook('segment', { event: 'create', path: 'live/stream_web', segmentPath })).status).toBe(200);
    device.send({ ...state('idle'), timestamp: 4000 }); await until(() => session('live/stream'), v => !v);
    device.send(state('live', 5000)); const next = await until(() => session('live/stream'), Boolean);
    expect(next.sessionId).not.toBe(old.sessionId);
    expect((await hook('segment', { event: 'complete', path: 'live/stream_web', segmentPath, duration: '1' })).status).toBe(200);
    expect((await hook('segment', { event: 'complete', path: 'live/stream_web', segmentPath, duration: '1' })).status).toBe(200);
    const oldData = await data(old.sessionId);
    expect(oldData.videoSegments.map((s: any) => s.event)).toEqual(['create', 'complete']);
    expect(oldData.lifecycleEvents.find((s: any) => s.event === 'idle').videoMs).toBe(1000);
    expect((await data(next.sessionId)).videoSegments).toEqual([]);
    expect((await hook('segment', { event: 'complete', path: 'live/stream_web', segmentPath: join(dir, 'unowned.mp4') })).status).toBe(409);
});

test('concurrent WebSocket events survive log initialization and invalid messages do not reach the device', async () => {
    const device = await client('messages', 'device'), viewer = await client('messages', 'wizard');
    device.send(state('live', 100));
    for (let i = 0; i < 50; i++) device.send({ type: 'sensor_update', data: { timestamp: 100 + i, imu: { accel: [1, 2, 3], gyro: [4, 5, 6] } } });
    const current = await until(() => session('messages'), Boolean);
    await until(() => data(current.sessionId), d => d.imuSamples?.length === 50);
    viewer.send({ type: 'command', action: 'speak', text: 123 });
    await viewer.wait(m => m.type === 'error' && m.message === 'Invalid command');
    expect(device.messages.some(m => m.type === 'command')).toBe(false);
    viewer.send(null); await viewer.wait(m => m.type === 'error' && m.message === 'Message must be an object');
    viewer.send({ type: 'command', action: 'stop_stream' });
    expect((await device.wait(m => m.type === 'command')).action).toBe('stop_stream');
    device.send(state('idle', null, 'shutdown'));
    await viewer.wait(m => m.type === 'device_state' && m.camera === 'shutdown');
});

test('malformed hooks and unsafe stream IDs are rejected', async () => {
    expect((await hook('segment', { event: 'delete', path: 'live/stream_web', segmentPath: '/etc/passwd' })).status).toBe(400);
    expect((await hook('stream', { event: 'not_ready', path: 'live/stream' })).status).toBe(400);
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

test('legacy HTTP and archive mutations require Bearer; read cookie is scoped and cannot administer',async()=>{
    for(const path of ['/status','/api/sessions','/hooks/segment','/hooks/stream','/api/masters/anything']) {
        expect((await fetch(base+path,{method:path.startsWith('/hooks')?'POST':'GET'})).status).toBe(401);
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
    for(const path of ['/recordings/foo.mp4','/playback/foo'])expect((await fetch(base+path)).status).toBe(404);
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

test('scoped legacy aliases preserve sessions and bundle delivery without public recordings',async()=>{
    const exchange=await fetch(base+'/api/library/playback-session',{method:'POST',headers:{authorization:'Bearer s3cret',origin:base}});
    const cookie=exchange.headers.get('set-cookie')!;
    const list=await fetch(base+'/api/library/legacy/sessions',{headers:{cookie}});expect(list.status).toBe(200);
    const entries:any[]=await list.json() as any[];const id=entries[0].id;
    const detail:any=await (await fetch(base+'/api/library/legacy/sessions/'+id,{headers:{cookie}})).json();
    expect(detail.header.sessionId).toBe(id);expect(Array.isArray(detail.videoTimespans)).toBe(true);
    expect(detail.bundleUrl).toBe('/api/library/legacy/sessions/'+id+'/bundle');
    const bundle=await fetch(base+detail.bundleUrl,{headers:{cookie}});expect(bundle.status).toBe(200);expect(bundle.headers.get('cache-control')).toBe('no-store');expect((await bundle.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect((await fetch(base+'/api/library/legacy/sessions',{method:'POST',headers:{cookie}})).status).toBe(401);
    expect((await fetch(base+'/api/library/preview-00000000-0000-0000-0000-000000000001/compatibility',{method:'POST',headers:{cookie,origin:base}})).status).toBe(401);
});
