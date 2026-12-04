import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANALYSIS_LIMITS, rateLimiter, validateAnalysis } from './validation';

const at = 1796345239011;
const valid = (extra: Record<string, unknown> = {}) => ({
    type: 'analysis', source: 'hands-v1', kind: 'frame', frame: 3141592653, at,
    shapes: [{ line: [[12.5, -3.0], [14.0, -2.5]], color: '#ffcc00', width: 2 },
        { points: [[12.5, -3.0]], color: '#ff4d4d', size: 6 },
        { label: 'right hand 0.91', at: [12.5, -6.0] }],
    data: { anything: 'opaque, logged, not drawn' }, ...extra,
});
const check = (v: any) => validateAnalysis(v, Buffer.byteLength(JSON.stringify(v)));

describe('analysis validation', () => {
    test('the spec example is accepted and normalized without changing it', () => {
        const result = check(valid());
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.message).toEqual(valid() as any);
    });
    test('frame may be null or absent (null); shapes and data are optional; events may carry a name', () => {
        const none = check({ type: 'analysis', source: 'a', kind: 'event', name: 'picked_up', at });
        expect(none.ok && none.message).toEqual({ type: 'analysis', source: 'a', kind: 'event', name: 'picked_up', frame: null, at, shapes: [] });
        expect(check(valid({ frame: null })).ok).toBe(true);
        expect(check(valid({ frame: 0 })).ok).toBe(true);
        expect(check(valid({ frame: 0xffffffff })).ok).toBe(true);
    });
    const bad: [string, any][] = [
        ['source pattern', valid({ source: 'Hands' })], ['source length', valid({ source: 'a'.repeat(41) })], ['source missing', valid({ source: undefined })],
        ['kind', valid({ kind: 'frames' })], ['frame too big', valid({ frame: 2 ** 32 })], ['frame negative', valid({ frame: -1 })],
        ['frame fractional', valid({ frame: 1.5 })], ['frame string', valid({ frame: '12' })],
        ['at in seconds', valid({ at: at / 1000 })], ['at missing', valid({ at: undefined })],
        ['unknown field', valid({ extra: 1 })], ['shapes not array', valid({ shapes: {} })],
        ['too many shapes', valid({ shapes: Array.from({ length: 65 }, () => ({ points: [[0, 0]] })) })],
        ['too many points', valid({ shapes: [{ points: Array.from({ length: 65 }, () => [0, 0]) }] })],
        ['one-point line', valid({ shapes: [{ line: [[0, 0]] }] })], ['empty points', valid({ shapes: [{ points: [] }] })],
        ['two kinds in one shape', valid({ shapes: [{ points: [[0, 0]], label: 'x', at: [0, 0] }] })],
        ['pitch out of range', valid({ shapes: [{ points: [[0, 91]] }] })], ['NaN-ish direction', valid({ shapes: [{ points: [[0, '1']] }] })],
        ['3-component direction', valid({ shapes: [{ points: [[0, 0, 1]] }] })],
        ['color', valid({ shapes: [{ points: [[0, 0]], color: 'red' }] })], ['size', valid({ shapes: [{ points: [[0, 0]], size: 21 }] })],
        ['width', valid({ shapes: [{ line: [[0, 0], [1, 1]], width: 0 }] })], ['label too long', valid({ shapes: [{ label: 'x'.repeat(81), at: [0, 0] }] })],
        ['label control chars', valid({ shapes: [{ label: 'a\nb', at: [0, 0] }] })], ['label without at', valid({ shapes: [{ label: 'x' }] })],
        ['unknown shape field', valid({ shapes: [{ points: [[0, 0]], width: 2 }] })],
        ['data array', valid({ data: [1] })], ['data too big', valid({ data: { s: 'x'.repeat(8 * 1024) } })],
        ['name pattern', valid({ name: 'Picked Up' })],
    ];
    for (const [name, message] of bad) test(`rejects ${name}`, () => { expect(check(message).ok).toBe(false); });
    test('the whole message is limited to 16 KB by its raw size', () => {
        expect(validateAnalysis(valid(), ANALYSIS_LIMITS.messageBytes + 1).ok).toBe(false);
        expect(validateAnalysis(valid(), ANALYSIS_LIMITS.messageBytes).ok).toBe(true);
    });
    test('rate limiter: 60 per second sustained, refilled over time', () => {
        let t = 0; const allow = rateLimiter(60, () => t);
        let n = 0; for (let i = 0; i < 100; i++) if (allow()) n++;
        expect(n).toBe(60);
        t += 500; n = 0; for (let i = 0; i < 100; i++) if (allow()) n++;
        expect(n).toBe(30);
    });
});

// End to end against the real backend on an ephemeral port, as server.test.ts does.
let root: string, base: string, child: ReturnType<typeof Bun.spawn>, output = '';
const sockets: WebSocket[] = [];
async function until<T>(read: () => T | Promise<T>, accept: (v: NoInfer<T>) => boolean, timeout = 3000): Promise<T> {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const value = await read(); if (accept(value)) return value; await Bun.sleep(10); }
    throw Error('Timed out waiting for backend state\n' + output.slice(-2000));
}
beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'wozway-analysis-'));
    child = Bun.spawn([Bun.argv[0]!, join(import.meta.dir, 'index.ts')], {
        cwd: root, env: { ...Bun.env, WIZARD_SERVER_PORT: '0', WIZARD_SERVER_HOST: '127.0.0.1', RECORDINGS_PATH: root, WIZARD_SHARED_SECRET: 's3cret', LIVEKIT_URL: '', LIVEKIT_EGRESS_ENABLED: '0' },
        stdout: 'pipe', stderr: 'pipe',
    });
    void (async () => { for await (const chunk of child.stdout as any) output += new TextDecoder().decode(chunk); })();
    void (async () => { for await (const chunk of child.stderr as any) output += new TextDecoder().decode(chunk); })();
    await until(() => output, s => /Port: (\d+)/.test(s), 10_000);
    base = 'http://127.0.0.1:' + output.match(/Port: (\d+)/)![1];
});
afterAll(async () => {
    for (const ws of sockets) ws.close();
    if (child) { child.kill(); await Promise.race([child.exited, Bun.sleep(2000).then(() => { child.kill(9); return child.exited; })]); }
    if (root) await rm(root, { recursive: true, force: true });
});
async function client(stream: string, type: 'device' | 'wizard') {
    const ws = new WebSocket(base.replace('http', 'ws') + '/?stream=' + encodeURIComponent(stream) + '&type=' + type + '&key=s3cret'), messages: any[] = [];
    sockets.push(ws); ws.onmessage = e => messages.push(JSON.parse(String(e.data)));
    await until(() => ws.readyState, s => s === WebSocket.OPEN);
    await until(() => messages, m => m.some(x => x.type === 'connection_established'));
    return { ws, messages, send: (v: any) => ws.send(typeof v === 'string' ? v : JSON.stringify(v)),
        wait: (match: (v: any) => boolean) => until(() => messages.find(match), v => v !== undefined) };
}
async function session(stream: string): Promise<any> {
    const status: any = await (await fetch(base + '/status', { headers: { authorization: 'Bearer s3cret' } })).json();
    return status.sessions.find((s: any) => s.streamId === stream);
}
async function logRows(streamId: string, sessionId: string, file: 'events' | 'analysis' = 'events'): Promise<any[]> {
    try { return (await readFile(join(root, streamId.replaceAll('/', '_'), sessionId + '_' + file + '.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l)); }
    catch { return []; }
}

describe('analysis channel', () => {
    test('relayed to the other wizards with server_timestamp, never echoed or sent to the phone, and logged', async () => {
        const device = await client('analysis', 'device');
        device.send({ type: 'device_state', camera: 'connected', stream: 'live', session: 'active', streamStartTime: 1234, timestamp: Date.now() });
        const active = await until(() => session('analysis'), Boolean);
        const analyzer = await client('analysis', 'wizard'), consoleA = await client('analysis', 'wizard'), consoleB = await client('analysis', 'wizard');
        const before = Date.now();
        analyzer.send(valid());
        const relayed = await consoleA.wait(m => m.type === 'analysis');
        expect(relayed.server_timestamp).toBeGreaterThanOrEqual(before);
        const { server_timestamp, ...rest } = relayed;
        expect(rest).toEqual(valid());
        await consoleB.wait(m => m.type === 'analysis');
        // Results go to <session>_analysis.jsonl; the events log only notes the source once.
        const rows = await until(() => logRows('analysis', active.sessionId, 'analysis'), r => r.some(x => x.type === 'analysis'));
        expect(rows.find(x => x.type === 'analysis')).toEqual({ ...valid(), server_timestamp });
        const events = await until(() => logRows('analysis', active.sessionId), r => r.some(x => x.type === 'analysis_source'));
        expect(events.filter(x => x.type === 'analysis_source')).toEqual([{ type: 'analysis_source', server_timestamp, source: valid().source, file: active.sessionId + '_analysis.jsonl' }]);
        expect(events.some(x => x.type === 'analysis')).toBe(false);
        analyzer.send(valid()); await consoleA.wait(m => m.type === 'analysis' && m.server_timestamp !== server_timestamp);
        await until(() => logRows('analysis', active.sessionId, 'analysis'), r => r.filter(x => x.type === 'analysis').length === 2);
        expect((await logRows('analysis', active.sessionId)).filter(x => x.type === 'analysis_source')).toHaveLength(1);
        await Bun.sleep(100);
        expect(analyzer.messages.some(m => m.type === 'analysis')).toBe(false);
        expect(device.messages.some(m => m.type === 'analysis' || m.type === 'command')).toBe(false);
    });
    test('invalid results get an error and are not relayed; without a session they are relayed but not logged', async () => {
        const analyzer = await client('analysis-nolog', 'wizard'), viewer = await client('analysis-nolog', 'wizard');
        analyzer.send(valid({ source: 'Bad Source' }));
        expect((await analyzer.wait(m => m.type === 'error')).message).toContain('Invalid analysis: source');
        await Bun.sleep(1100); // one error reply per second at most
        analyzer.send(JSON.stringify(valid({ data: { s: 'x'.repeat(8000) }, shapes: Array.from({ length: 64 }, () => ({ points: Array.from({ length: 12 }, () => [10.25, -5.5]) })) })));
        expect((await analyzer.wait(m => m.type === 'error' && m.message.includes('bytes'))).message).toContain('max 16384');
        analyzer.send(valid({ source: 'ok', frame: null }));
        expect((await viewer.wait(m => m.type === 'analysis')).source).toBe('ok');
        expect(viewer.messages.filter(m => m.type === 'analysis')).toHaveLength(1);
        expect(await session('analysis-nolog')).toBeUndefined();
    });
    test('over 60 messages/s per connection are dropped with one error a second', async () => {
        const analyzer = await client('analysis-rate', 'wizard'), viewer = await client('analysis-rate', 'wizard');
        for (let i = 0; i < 150; i++) analyzer.send(valid({ frame: i }));
        await analyzer.wait(m => m.type === 'error' && m.message.startsWith('Analysis rate limit'));
        await Bun.sleep(300);
        const relayed = viewer.messages.filter(m => m.type === 'analysis').length;
        expect(relayed).toBeGreaterThanOrEqual(60);
        expect(relayed).toBeLessThan(80);
        expect(analyzer.messages.filter(m => m.type === 'error')).toHaveLength(1);
    });
});
