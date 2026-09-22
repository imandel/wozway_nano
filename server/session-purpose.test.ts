import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionPurpose, validPurpose } from './session-purpose';
import { RecordingLibrary } from './library';

const roots: string[] = [];
afterEach(async () => { for (const p of roots.splice(0)) await rm(p, { recursive: true, force: true }); });
const root = async () => { const p = await mkdtemp(join(tmpdir(), 'purpose-')); roots.push(p); return p; };

test('a console declaration lands on the session the device actually reports', async () => {
    const dir = await root(), store = new SessionPurpose(dir);
    await store.ready;
    store.declare('live/stream', 'test');
    expect(store.pending('live/stream')).toBe('test');
    // No session exists yet, so nothing is recorded: a console cannot invent a session.
    expect(store.get('2026-09-22T00-00-00-000Z-abcdef12')).toBeNull();
    await store.attach('live/stream', '2026-09-22T00-00-00-000Z-abcdef12');
    expect(store.get('2026-09-22T00-00-00-000Z-abcdef12')).toMatchObject({ purpose: 'test', source: 'operator' });
});
test('unflagged sessions stay unlabelled, because forgetting the flag must not risk real data', async () => {
    const dir = await root(), store = new SessionPurpose(dir);
    await store.ready;
    await store.attach('live/stream', 'session-with-no-declaration');
    expect(store.get('session-with-no-declaration')).toBeNull();
    for (const bad of ['field ', 'TEST', '', null, 1]) expect(validPurpose(bad)).toBe(false);
});
test('a geofence backfill fills gaps but never overrides what an operator said', async () => {
    const dir = await root(), store = new SessionPurpose(dir);
    await store.ready;
    store.declare('live/stream', 'field');
    await store.attach('live/stream', 'declared-field');
    expect(await store.record('declared-field', 'test', 'geofence', 'nearest 7.60 km')).toBe(false);
    expect(store.get('declared-field')!.purpose).toBe('field');
    expect(await store.record('never-declared', 'test', 'geofence', 'nearest 7.60 km')).toBe(true);
    expect(store.get('never-declared')).toMatchObject({ purpose: 'test', source: 'geofence', evidence: 'nearest 7.60 km' });
});
test('labels survive a restart and reject anything malformed on disk', async () => {
    const dir = await root(), store = new SessionPurpose(dir);
    await store.ready;
    await store.record('kept', 'field', 'geofence', 'nearest 0.05 km');
    const reloaded = new SessionPurpose(dir);
    await reloaded.ready;
    expect(reloaded.get('kept')!.purpose).toBe('field');
    await writeFile(join(dir, 'session-purpose.json'), JSON.stringify({ version: 1, sessions: {
        good: { purpose: 'test', source: 'geofence', at: 5 },
        './../escape': { purpose: 'test', source: 'geofence', at: 5 },
        bogus: { purpose: 'production', source: 'geofence', at: 5 },
        forged: { purpose: 'test', source: 'invented', at: 5 } } }));
    const strict = new SessionPurpose(dir);
    await strict.ready;
    expect(Object.keys(strict.all())).toEqual(['good']);
});
test('the library reports a session\u2019s label without inventing one for unlabelled recordings', async () => {
    const dir = await root(), store = new SessionPurpose(dir);
    await store.ready;
    const logs = join(dir, 'logs'), stream = join(logs, 'live_stream');
    await Bun.write(join(stream, 'sess-a_events.jsonl'), JSON.stringify({ type: 'session_header', session_id: 'sess-a', stream_id: 'live/stream', server_timestamp: 1000 }) + '\n');
    await Bun.write(join(stream, 'sess-b_events.jsonl'), JSON.stringify({ type: 'session_header', session_id: 'sess-b', stream_id: 'live/stream', server_timestamp: 2000 }) + '\n');
    await store.record('sess-a', 'test', 'geofence', 'nearest 7.60 km');
    const library = new RecordingLibrary(logs, join(dir, 'masters'), join(dir, 'previews'), null, 'rig-key', 'https://rig.example', undefined, null, null, store);
    const page: any = await (await library.handle(new Request('https://rig.example/api/library', { headers: { Authorization: 'Bearer rig-key' } }))).json();
    const labelled = page.items.find((i: any) => i.sessionId === 'sess-a');
    const plain = page.items.find((i: any) => i.sessionId === 'sess-b');
    expect(labelled.purpose).toBe('test');
    expect(labelled.purposeSource).toBe('geofence');
    expect(plain.purpose).toBeUndefined();
});

test('an external backfill becomes visible without restarting the backend', async () => {
    const dir = await root(), live = new SessionPurpose(dir);
    await live.ready;
    expect(live.get('written-elsewhere')).toBeNull();
    const backfill = new SessionPurpose(dir);   // the CLI tool, a separate process
    await backfill.ready;
    await backfill.record('written-elsewhere', 'field', 'geofence', 'nearest 0.05 km');
    await live.refresh();
    expect(live.get('written-elsewhere')!.purpose).toBe('field');
});
