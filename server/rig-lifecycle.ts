import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Whether this server can be deleted without losing anything, and how long it has been idle.
 * Servers are disposable (created for a session, deleted afterwards): everything worth keeping
 * must already be in R2. `drain()` runs a final mirror and backup itself before answering, and a
 * `ready` answer holds off new sessions for a few minutes so nothing starts before the deletion.
 */
export interface LifecycleDeps {
    activeSessions: () => number;
    previews: () => { id: string; status: string }[];
    previewRoot: string;
    previewArchived: (id: string) => Promise<boolean>;
    mirror: () => Promise<void>;
    backup: () => Promise<{ failures: { file: string; error: string }[] } | null>;
    compatibilityBusy: () => boolean;
    mastersActive: () => boolean;
    now?: () => number;
}
export interface DrainResult { ready: boolean; reasons: string[]; notes: string[]; idleForMs: number; stoppingUntil: number | null }

export const STOP_HOLD_MS = 5 * 60_000;
const IN_FLIGHT = ['starting', 'active', 'ending'];

export class RigLifecycle {
    private lastActivity: number;
    private stoppingUntil = 0;
    private readonly now: () => number;
    constructor(private deps: LifecycleDeps) { this.now = deps.now ?? Date.now; this.lastActivity = this.now(); }

    /** A session, operator command or library use. Mere connections (the phone idles connected) are not. */
    touch() { this.lastActivity = this.now(); }
    idleForMs() {
        if (this.deps.activeSessions() > 0) this.touch();
        return Math.max(0, this.now() - this.lastActivity);
    }
    /** True while a confirmed drain is holding off new sessions. */
    stopping() { return this.now() < this.stoppingUntil; }
    status() { return { idleForMs: this.idleForMs(), activeSessions: this.deps.activeSessions(), stopping: this.stopping() }; }

    async drain(): Promise<DrainResult> {
        const reasons: string[] = [], notes: string[] = [];
        if (this.deps.activeSessions() > 0) reasons.push('A session is running. End it first.');
        const previews = this.deps.previews();
        const inFlight = previews.filter(p => IN_FLIGHT.includes(p.status));
        if (inFlight.length) reasons.push(`${inFlight.length} live-view recording(s) are still being finalized.`);
        if (this.deps.compatibilityBusy()) reasons.push('A browser-compatible copy is being prepared.');
        if (this.deps.mastersActive()) reasons.push('A camera original is being uploaded to this server.');
        // Recordings first, then the backup pass, so the final log lines (preview completion notes) are included.
        try { await this.deps.mirror(); } catch { reasons.push('Live-view recordings could not be copied to R2 just now.'); }
        const local = new Set<string>();
        try { for (const f of await readdir(join(this.deps.previewRoot, 'files'))) if (f.endsWith('.mp4')) local.add(f.slice(0, -4)); }
        catch (e: any) { if (e.code !== 'ENOENT') reasons.push('The live-view recording folder could not be checked.'); }
        let unarchived = 0;
        for (const p of previews) {
            if (p.status === 'complete' && !await this.deps.previewArchived(p.id)) unarchived++;
            else if (p.status === 'uncertain' && local.has(p.id) && !await this.deps.previewArchived(p.id)) unarchived++;
            else if (p.status === 'failed' && local.has(p.id)) notes.push(`Failed live-view recording ${p.id} has a partial local file that is not archived.`);
        }
        if (unarchived) reasons.push(`${unarchived} live-view recording(s) are not yet confirmed in R2.`);
        const backup = await this.deps.backup().catch(() => ({ failures: [{ file: '*', error: 'backup pass failed' }] }));
        if (backup === null) reasons.push('R2 backup is not configured: logs and records exist only on this server.');
        else if (backup.failures.length) reasons.push(`${backup.failures.length} log or record file(s) are not yet backed up to R2.`);
        const ready = reasons.length === 0;
        if (ready) this.stoppingUntil = this.now() + STOP_HOLD_MS;
        return { ready, reasons, notes, idleForMs: this.idleForMs(), stoppingUntil: ready ? this.stoppingUntil : null };
    }
}
