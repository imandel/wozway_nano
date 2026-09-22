import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DiagnosticsLog, validEntries } from './diagnostics';

const roots: string[] = [];
afterEach(async () => { for (const p of roots.splice(0)) await rm(p, { recursive: true, force: true }); });
const RING = '11111111-1111-4111-8111-111111111111';
const at = Date.now() - 60_000;
const post = (log: DiagnosticsLog, body: any, key = 'rig-key') =>
    log.handle(new Request('https://rig.example/api/diagnostics', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: typeof body === 'string' ? body : JSON.stringify(body) }));
async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'diag-')); roots.push(root);
    return { root, log: new DiagnosticsLog(root, 'rig-key'), lines: async () => (await readFile(join(root, 'diagnostics', `${RING}.jsonl`), 'utf8')).trim().split('\n').map(l => JSON.parse(l)) };
}
test('only the rig key writes, and malformed batches never reach storage', async () => {
    const { log, root } = await fixture();
    expect((await post(log, { ring: RING, entries: [{ seq: 1, at, event: 'usb_detached' }] }, 'wrong')).status).toBe(401);
    for (const bad of [{ ring: 'nope', entries: [{ seq: 1, at, event: 'x' }] },
        { ring: RING, entries: [] },
        { ring: RING, entries: [{ seq: 1, at, event: 'rm -rf /' }] },
        { ring: RING, entries: [{ seq: 2, at, event: 'ok' }, { seq: 1, at, event: 'ok' }] },
        { ring: RING, entries: [{ seq: 1, at: 5, event: 'ok' }] }])
        expect((await post(log, bad)).status).toBe(400);
    expect((await post(log, 'not json')).status).toBe(400);
    expect((await log.handle(new Request('https://rig.example/api/diagnostics', { headers: { Authorization: 'Bearer rig-key' } }))).status).toBe(405);
    await expect(readFile(join(root, 'diagnostics', `${RING}.jsonl`))).rejects.toThrow();
});
test('accepted sequences are appended once; a replay after a lost response is idempotent', async () => {
    const { log, lines } = await fixture();
    const first = await post(log, { ring: RING, entries: [{ seq: 1, at, event: 'service_started' }, { seq: 2, at: at + 5, event: 'usb_attached' }] });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ acked: 2 });
    const replay = await post(log, { ring: RING, entries: [{ seq: 2, at: at + 5, event: 'usb_attached' }, { seq: 3, at: at + 9, event: 'usb_detached' }] });
    expect(await replay.json()).toEqual({ acked: 3 });
    const rows = await lines();
    expect(rows.map(r => r.seq)).toEqual([1, 2, 3]);
    expect(rows.every(r => Number.isSafeInteger(r.receivedAt))).toBe(true);
});
test('a sequence jump is recorded as a gap rather than silently closed', async () => {
    const { log, lines } = await fixture();
    await post(log, { ring: RING, entries: [{ seq: 1, at, event: 'service_started' }] });
    await post(log, { ring: RING, entries: [{ seq: 9, at: at + 10, event: 'discontinuity_camera_lost' }] });
    const rows = await lines();
    expect(rows.map(r => r.event)).toEqual(['service_started', 'ring_gap', 'discontinuity_camera_lost']);
    expect(rows[1].missing).toBe(7);
});
test('a restarted server resumes deduplication from the file, not from memory', async () => {
    const { root, log, lines } = await fixture();
    await post(log, { ring: RING, entries: [{ seq: 1, at, event: 'service_started' }, { seq: 2, at, event: 'usb_attached' }] });
    const fresh = new DiagnosticsLog(root, 'rig-key');
    expect(await (await post(fresh, { ring: RING, entries: [{ seq: 2, at, event: 'usb_attached' }] })).json()).toEqual({ acked: 2 });
    expect((await lines()).length).toBe(2);
});
test('storage limits refuse new writes instead of discarding the phone\u2019s evidence', async () => {
    const { root, log } = await fixture();
    await mkdir(join(root, 'diagnostics'), { recursive: true });
    await writeFile(join(root, 'diagnostics', `${RING}.jsonl`), 'x'.repeat(8 * 1024 * 1024 + 1));
    expect((await post(log, { ring: RING, entries: [{ seq: 1, at, event: 'service_started' }] })).status).toBe(507);
    expect((await post(log, { ring: RING, entries: Array.from({ length: 257 }, (_, i) => ({ seq: i + 1, at, event: 'usb_attached' })) })).status).toBe(400);
    expect(validEntries(Array.from({ length: 256 }, (_, i) => ({ seq: i + 1, at, event: 'usb_attached' })))).toBe(true);
});
test('concurrent batches for one ring serialize without interleaving', async () => {
    const { log, lines } = await fixture();
    const batch = (from: number) => post(log, { ring: RING, entries: [{ seq: from, at, event: 'usb_attached' }, { seq: from + 1, at: at + 1, event: 'usb_detached' }] });
    await Promise.all([batch(1), batch(3), batch(5)]);
    expect((await lines()).map(r => r.seq)).toEqual([1, 2, 3, 4, 5, 6]);
});
