import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RigLifecycle, STOP_HOLD_MS, type LifecycleDeps } from './rig-lifecycle';

const roots: string[] = [];
afterEach(async () => { for (const p of roots.splice(0)) await rm(p, { recursive: true, force: true }); });

async function rig(over: Partial<LifecycleDeps> = {}, files: string[] = []) {
    const previewRoot = await mkdtemp(join(tmpdir(), 'lifecycle-')); roots.push(previewRoot);
    await mkdir(join(previewRoot, 'files'));
    for (const f of files) await writeFile(join(previewRoot, 'files', f), 'x');
    const clock = { now: 1_000_000 };
    const calls: string[] = [];
    const archived = new Set<string>();
    const deps: LifecycleDeps = {
        activeSessions: () => 0, previews: () => [], previewRoot,
        previewArchived: async id => archived.has(id),
        mirror: async () => { calls.push('mirror'); }, backup: async () => { calls.push('backup'); return { failures: [] }; },
        compatibilityBusy: () => false, mastersActive: () => false, now: () => clock.now, ...over,
    };
    return { lifecycle: new RigLifecycle(deps), clock, calls, archived };
}

test('an idle server with everything archived is ready, after a final mirror then backup, and holds off new sessions', async () => {
    const r = await rig({ previews: () => [{ id: 'preview-a', status: 'complete' }] }, ['preview-a.mp4']);
    r.archived.add('preview-a');
    r.clock.now += 3600_000;
    const result = await r.lifecycle.drain();
    expect(result).toMatchObject({ ready: true, reasons: [], idleForMs: 3600_000 });
    expect(r.calls).toEqual(['mirror', 'backup']);
    expect(r.lifecycle.stopping()).toBe(true);
    r.clock.now += STOP_HOLD_MS + 1;
    expect(r.lifecycle.stopping()).toBe(false); // a stop that never happened does not block sessions forever
});

test('anything that would be lost blocks the stop, with a reason for each', async () => {
    const r = await rig({
        activeSessions: () => 1, compatibilityBusy: () => true, mastersActive: () => true,
        previews: () => [{ id: 'live', status: 'active' }, { id: 'done', status: 'complete' }, { id: 'odd', status: 'uncertain' }, { id: 'lost', status: 'uncertain' }],
        backup: async () => ({ failures: [{ file: 'recordings/x', error: 'offline' }] }),
    }, ['done.mp4', 'odd.mp4']);
    const result = await r.lifecycle.drain();
    expect(result.ready).toBe(false); expect(result.stoppingUntil).toBeNull(); expect(r.lifecycle.stopping()).toBe(false);
    expect(result.reasons).toEqual([
        'A session is running. End it first.',
        '1 live-view recording(s) are still being finalized.',
        'A browser-compatible copy is being prepared.',
        'A camera original is being uploaded to this server.',
        '2 live-view recording(s) are not yet confirmed in R2.', // the complete one and the uncertain one with a local file
        '1 log or record file(s) are not yet backed up to R2.',
    ]);
});

test('a server without R2 backup can never claim it is safe to delete', async () => {
    const r = await rig({ backup: async () => null });
    expect((await r.lifecycle.drain()).reasons).toEqual(['R2 backup is not configured: logs and records exist only on this server.']);
});

test('a failed recording with a partial file is reported but does not block forever', async () => {
    const r = await rig({ previews: () => [{ id: 'broken', status: 'failed' }] }, ['broken.mp4']);
    const result = await r.lifecycle.drain();
    expect(result.ready).toBe(true); expect(result.notes[0]).toContain('broken');
});

test('idle time resets on activity and stays at zero while a session runs', async () => {
    let sessions = 0;
    const r = await rig({ activeSessions: () => sessions });
    r.clock.now += 10 * 60_000; expect(r.lifecycle.idleForMs()).toBe(10 * 60_000);
    r.lifecycle.touch(); expect(r.lifecycle.idleForMs()).toBe(0);
    sessions = 1; r.clock.now += 90 * 60_000; expect(r.lifecycle.idleForMs()).toBe(0);
    sessions = 0; r.clock.now += 60_000; expect(r.lifecycle.idleForMs()).toBe(60_000);
});
