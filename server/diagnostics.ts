import { mkdir, open, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { sharedSecretOk } from './auth';

const RING = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const EVENT = /^[a-z0-9_]{1,64}$/;
const MAX_BATCH = 256, MAX_FILE = 8 * 1024 * 1024, MAX_RINGS = 64, MAX_BODY = 128 * 1024;
const json = (v: unknown, status = 200) => Response.json(v, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

export interface DiagnosticEntry { seq: number; at: number; event: string }
export function validEntries(value: any): value is DiagnosticEntry[] {
    return Array.isArray(value) && value.length > 0 && value.length <= MAX_BATCH &&
        value.every(e => e && Number.isSafeInteger(e.seq) && e.seq > 0 && Number.isSafeInteger(e.at) && e.at > 1_500_000_000_000 &&
            e.at < Date.now() + 86_400_000 && typeof e.event === 'string' && EVENT.test(e.event)) &&
        value.every((e, i) => i === 0 || e.seq > value[i - 1].seq);
}
/**
 * Phone-buffered evidence, backfilled when the link returns. The phone's own ring stays the source
 * of truth: this copy is append-only, deduplicated by sequence, and its gaps are themselves evidence.
 */
export class DiagnosticsLog {
    private root: string;
    private accepted = new Map<string, number>();
    private busy = new Map<string, Promise<unknown>>();
    constructor(recordingsPath: string, private secret: string | null) { this.root = resolve(recordingsPath, 'diagnostics'); }
    private async highest(ring: string) {
        const known = this.accepted.get(ring);
        if (known !== undefined) return known;
        let last = 0;
        try {
            const file = join(this.root, `${ring}.jsonl`);
            const size = (await stat(file)).size, from = Math.max(0, size - 64 * 1024);
            const handle = await open(file, 'r');
            try {
                const buffer = Buffer.alloc(size - from);
                await handle.read(buffer, 0, buffer.length, from);
                for (const line of buffer.toString('utf8').split('\n')) {
                    try { const seq = JSON.parse(line).seq; if (Number.isSafeInteger(seq) && seq > last) last = seq; } catch { /* partial or trailing line */ }
                }
            } finally { await handle.close(); }
        } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
        this.accepted.set(ring, last);
        return last;
    }
    /** One writer per ring; a concurrent retry can never interleave a half-written batch. */
    private serialize<T>(ring: string, work: () => Promise<T>): Promise<T> {
        const next = (this.busy.get(ring) ?? Promise.resolve()).catch(() => {}).then(work);
        this.busy.set(ring, next.catch(() => {}));
        return next;
    }
    async handle(req: Request): Promise<Response> {
        if (!this.secret) return json({ error: 'Rig secret not configured' }, 503);
        if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
        if (!sharedSecretOk(req, this.secret)) return json({ error: 'Unauthorized' }, 401);
        let value: any;
        try {
            const bytes = new Uint8Array(await req.arrayBuffer());
            if (bytes.length > MAX_BODY) return json({ error: 'Batch too large' }, 413);
            value = JSON.parse(new TextDecoder().decode(bytes));
        } catch { return json({ error: 'Invalid batch' }, 400); }
        const ring = value?.ring;
        if (typeof ring !== 'string' || !RING.test(ring)) return json({ error: 'Invalid ring identity' }, 400);
        if (!validEntries(value.entries)) return json({ error: 'Invalid diagnostic entries' }, 400);
        try {
            return await this.serialize(ring, async () => {
                await mkdir(this.root, { recursive: true, mode: 0o700 });
                const names = (await readdir(this.root).catch(() => [])).filter(n => n.endsWith('.jsonl'));
                if (names.length >= MAX_RINGS && !names.includes(`${ring}.jsonl`)) return json({ error: 'Diagnostic store full; collect and clear older rings' }, 507);
                const file = join(this.root, `${ring}.jsonl`);
                const size = await stat(file).then(s => s.size).catch(() => 0);
                if (size >= MAX_FILE) return json({ error: 'Diagnostic ring file full; collect and clear it' }, 507);
                let last = await this.highest(ring);
                const fresh = (value.entries as DiagnosticEntry[]).filter(e => e.seq > last);
                if (fresh.length) {
                    const handle = await open(file, 'a', 0o600);
                    try {
                        // The phone reports which sequences it skipped, so a jump is a recorded outage, not a mystery.
                        const gap = fresh[0]!.seq > last + 1 ? [{ seq: fresh[0]!.seq - 0.5, at: fresh[0]!.at, event: 'ring_gap', missing: fresh[0]!.seq - last - 1 }] : [];
                        await handle.writeFile([...gap, ...fresh.map(e => ({ seq: e.seq, at: e.at, event: e.event, receivedAt: Date.now() }))]
                            .map(e => JSON.stringify(e)).join('\n') + '\n');
                        await handle.sync();
                    } finally { await handle.close(); }
                    last = fresh.at(-1)!.seq;
                    this.accepted.set(ring, last);
                }
                return json({ acked: last });
            });
        } catch { return json({ error: 'Diagnostic store unavailable; keep the phone ring' }, 503); }
    }
}
