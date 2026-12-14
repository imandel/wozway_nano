import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import { atomicJson, readJson, safeFile } from './storage';
import type { R2Archive, RemoteAsset } from './r2-archive';
import { validPreview } from './egress';

/**
 * Automatic off-server copy of everything the server itself creates. Recordings already reach R2
 * (previews by mirror, originals by sync/upload); this covers what used to exist only on its disk:
 * session event logs, phone diagnostics, session labels, the Egress journal, master records and
 * viewer faults. Secrets and configuration are deliberately NOT archived: the rig key can read
 * this bucket.
 *
 * Append-only logs become immutable segments of complete lines, so a lost server costs at most one
 * backup interval. Replaced-in-place records become a new immutable version when their content
 * changes. Nothing in the archive is ever overwritten or deleted, and [restore] never overwrites a
 * different local file.
 */
export interface BackupRoots { recordings: string; previews: string; masters: string }
export type RootName = keyof BackupRoots;
export interface BackupResult { uploaded: number; failures: { file: string; error: string }[] }
export interface RestoreReport { restored: string[]; unchanged: string[]; conflicts: string[]; incomplete: string[]; adopted: number }

const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
/** `<stream dir>/<session>_events.jsonl` and `diagnostics/<ring>.jsonl`, both under the recordings root. */
export const LOG_FILE = new RegExp(`^(?:(?![.]{1,2}/)[A-Za-z0-9_.-]{1,200}/[A-Za-z0-9_-]{1,100}_(?:events|analysis)\\.jsonl|diagnostics/${UUID}\\.jsonl)$`);
export const STATE_FILE: Record<RootName, RegExp> = {
    recordings: /^(session-purpose|viewer-faults|offline-previews)\.json$/,
    previews: /^journal\.json$/,
    masters: new RegExp(`^${UUID}/(recording|manifest)\\.json$`),
};
const LOG_KEY = /^wozway\/logs\/recordings\/(.+)\/(\d{8}T\d{6}Z-[a-f0-9]{8})\/(\d{13})\.jsonl$/;
const STATE_KEY = /^wozway\/state\/(recordings|previews|masters)\/(.+)\/(\d{8}T\d{6}Z)-([a-f0-9]{16})\.json$/;
export const logKey = (path: string, generation: string, offset: number) =>
    `wozway/logs/recordings/${path}/${generation}/${String(offset).padStart(13, '0')}.jsonl`;
export const stateKey = (root: RootName, path: string, when: string, sha256: string) =>
    `wozway/state/${root}/${path}/${when}-${sha256.slice(0, 16)}.json`;

const MAX_SEGMENT = 32 * 1024 * 1024, SEGMENTS_PER_PASS = 8, MAX_RECORD = 16 * 1024 * 1024, TAIL = 4096;
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

interface Pending { key: string; name: string; offset: number; size: number; sha256: string }
interface LogReceipt { generation: string; offset: number; tail: string; pending?: Pending }
interface StateReceipt { sha256?: string; pending?: Pending }
interface Receipts { version: 1; logs: Record<string, LogReceipt>; state: Record<string, StateReceipt> }

export function backupRootsFromEnv(env: Record<string, string | undefined>): BackupRoots {
    const recordings = env.RECORDINGS_PATH ?? './recordings';
    return { recordings, previews: env.PREVIEW_RECORDINGS_PATH ?? join(recordings, 'previews'),
        masters: env.MASTER_RECORDINGS_PATH ?? join(recordings, 'masters') };
}

async function readRange(fd: FileHandle, offset: number, length: number) {
    const bytes = Buffer.alloc(length);
    let read = 0;
    while (read < length) { const r = await fd.read(bytes, read, length - read, offset + read); if (!r.bytesRead) break; read += r.bytesRead; }
    return bytes.subarray(0, read);
}
/** Fingerprint of the bytes just before `offset`: a truncated or replaced file no longer matches. */
const tail = async (fd: FileHandle, offset: number) => sha(await readRange(fd, Math.max(0, offset - TAIL), Math.min(offset, TAIL)));
const missing = (e: any) => e?.code === 'ENOENT';
async function localSha(root: string, path: string) {
    try { const { fd, stat: info } = await safeFile(root, path); try { return sha(await readRange(fd, 0, info.size)); } finally { await fd.close(); } }
    catch (e) { if (missing(e)) return null; throw e; }
}
async function entries(dir: string) {
    try { return await readdir(dir, { withFileTypes: true }); } catch (e) { if (missing(e)) return []; throw e; }
}

/** Run `fn` over `items` with at most `limit` in flight; rejects on the first failure. */
async function pool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>) {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) { const i = next++; await fn(items[i]!, i); }
    });
    await Promise.all(workers);
}

export class StateBackup {
    private receipts: Receipts | null = null;
    private running: Promise<BackupResult> | null = null;
    private queued: Promise<BackupResult> | null = null;
    private restoringLogs = new Map<string, Promise<'restored' | 'present' | 'missing'>>();
    private last: { at: number; uploaded: number; failures: BackupResult['failures'] } | null = null;
    private lastSuccessAt: number | null = null;
    private stateRoot: string;
    private staging: string;
    constructor(private archive: R2Archive, private roots: BackupRoots, stateRoot: string, private now: () => number = Date.now) {
        this.stateRoot = resolve(stateRoot); this.staging = join(this.stateRoot, 'backup-staging');
    }

    /** One pass at a time. A call during a pass gets one fresh pass after it, so shutdown sees final writes. */
    run(): Promise<BackupResult> {
        if (!this.running) return this.running = this.pass().finally(() => { this.running = null; });
        return this.queued ??= this.running.catch(() => {}).then(() => { this.queued = null; return this.run(); });
    }
    status() {
        return { configured: true, lastPassAt: this.last?.at ?? null, lastSuccessAt: this.lastSuccessAt,
            lastUploaded: this.last?.uploaded ?? 0, failures: this.last?.failures.slice(0, 20) ?? [] };
    }

    private async pass(): Promise<BackupResult> {
        const result: BackupResult = { uploaded: 0, failures: [] };
        const receipts = await this.load();
        const found = await this.discover();
        for (const path of found.logs) await this.guard(result, `recordings/${path}`, () => this.backupLog(receipts, path, result));
        for (const [root, path] of found.state) await this.guard(result, `${root}/${path}`, () => this.backupState(receipts, root, path, result));
        this.last = { at: this.now(), uploaded: result.uploaded, failures: result.failures };
        if (!result.failures.length) this.lastSuccessAt = this.last.at;
        return result;
    }
    private async guard(result: BackupResult, file: string, work: () => Promise<void>) {
        try { await work(); }
        catch (e: any) { result.failures.push({ file, error: String(e?.message ?? e).slice(0, 200) }); }
    }

    /** Only allowlisted files; media, partial transfers, receipts and anything else stay out. */
    private async discover() {
        const logs: string[] = [], state: [RootName, string][] = [];
        for (const d of await entries(this.roots.recordings)) {
            if (d.isFile() && STATE_FILE.recordings.test(d.name)) state.push(['recordings', d.name]);
            if (!d.isDirectory()) continue;
            for (const f of await entries(join(this.roots.recordings, d.name)))
                if (f.isFile() && LOG_FILE.test(`${d.name}/${f.name}`)) logs.push(`${d.name}/${f.name}`);
        }
        for (const f of await entries(this.roots.previews)) if (f.isFile() && STATE_FILE.previews.test(f.name)) state.push(['previews', f.name]);
        for (const d of await entries(this.roots.masters)) {
            if (!d.isDirectory()) continue;
            for (const f of await entries(join(this.roots.masters, d.name)))
                if (f.isFile() && STATE_FILE.masters.test(`${d.name}/${f.name}`)) state.push(['masters', `${d.name}/${f.name}`]);
        }
        return { logs: logs.sort(), state: state.sort((a, b) => `${a[0]}/${a[1]}`.localeCompare(`${b[0]}/${b[1]}`)) };
    }

    private async backupLog(receipts: Receipts, path: string, result: BackupResult) {
        const id = `recordings/${path}`;
        const { fd } = await safeFile(this.roots.recordings, path);
        try {
            let r = receipts.logs[id];
            if (r?.pending) {
                const p = r.pending;
                if (!await this.stagedMatches(p)) {
                    // Staging lost (e.g. crash): the source is append-only, so re-read the same range.
                    const bytes = await readRange(fd, p.offset, p.size);
                    if (bytes.length !== p.size || sha(bytes) !== p.sha256) {
                        delete r.pending; await this.save();
                        throw new Error('Pending log segment no longer matches its file; continuing from the archived offset');
                    }
                    await this.stage(p, bytes);
                }
                await this.upload(p, 'application/x-ndjson');
                r.offset = p.offset + p.size; r.tail = await tail(fd, r.offset); delete r.pending;
                await this.save(); await this.unstage(p); result.uploaded++;
            }
            const size = (await fd.stat()).size;
            if (!r || size < r.offset || await tail(fd, r.offset) !== r.tail) {
                // New file, or one that was cleared/replaced: archive it as a separate generation.
                r = receipts.logs[id] = { generation: `${stamp(this.now())}-${randomBytes(4).toString('hex')}`, offset: 0, tail: sha('') };
                await this.save();
            }
            for (let i = 0; i < SEGMENTS_PER_PASS; i++) {
                const current = (await fd.stat()).size;
                if (current <= r.offset) return;
                const bytes = await readRange(fd, r.offset, Math.min(MAX_SEGMENT, current - r.offset));
                const end = bytes.lastIndexOf(0x0a) + 1; // complete lines only; a line being written waits
                if (!end) { if (bytes.length === MAX_SEGMENT) throw new Error('Log line exceeds the backup segment limit'); return; }
                const segment = bytes.subarray(0, end), key = logKey(path, r.generation, r.offset);
                const p: Pending = { key, name: `${sha(key)}.part`, offset: r.offset, size: segment.length, sha256: sha(segment) };
                await this.stage(p, segment); r.pending = p; await this.save();
                await this.upload(p, 'application/x-ndjson');
                r.offset += segment.length; r.tail = await tail(fd, r.offset); delete r.pending;
                await this.save(); await this.unstage(p); result.uploaded++;
            }
        } finally { await fd.close(); }
    }

    private async backupState(receipts: Receipts, root: RootName, path: string, result: BackupResult) {
        const id = `${root}/${path}`, s = receipts.state[id] ??= {};
        if (s.pending) {
            const p = s.pending;
            if (await this.stagedMatches(p)) { await this.upload(p, 'application/json'); s.sha256 = p.sha256; result.uploaded++; }
            delete s.pending; await this.save(); await this.unstage(p);
        }
        const { fd, stat: info } = await safeFile(this.roots[root], path);
        let bytes: Buffer;
        try {
            if (info.size > MAX_RECORD) throw new Error('Record too large to back up');
            bytes = await readRange(fd, 0, info.size);
        } finally { await fd.close(); }
        const digest = sha(bytes);
        if (!bytes.length || digest === s.sha256) return; // the gateway refuses empty objects
        const key = stateKey(root, path, stamp(this.now()), digest);
        const p: Pending = { key, name: `${sha(key)}.part`, offset: 0, size: bytes.length, sha256: digest };
        await this.stage(p, bytes); s.pending = p; await this.save();
        await this.upload(p, 'application/json');
        s.sha256 = digest; delete s.pending; await this.save(); await this.unstage(p); result.uploaded++;
    }

    private upload(p: Pending, mime: string) {
        return this.archive.upload(this.staging, p.name, p.key, mime, p.sha256, { keepReceipt: false });
    }
    private async stage(p: Pending, bytes: Uint8Array) {
        await mkdir(this.staging, { recursive: true, mode: 0o700 });
        const temporary = join(this.staging, `${p.name}.${randomBytes(4).toString('hex')}.tmp`);
        await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
        await rename(temporary, join(this.staging, p.name));
    }
    private async stagedMatches(p: Pending) {
        try {
            const { fd, stat: info } = await safeFile(this.staging, p.name);
            try { return info.size === p.size && sha(await readRange(fd, 0, p.size)) === p.sha256; } finally { await fd.close(); }
        } catch (e) { if (missing(e)) return false; throw e; }
    }
    private unstage(p: Pending) { return rm(join(this.staging, p.name), { force: true }); }

    private async load(): Promise<Receipts> {
        if (this.receipts) return this.receipts;
        let v: any;
        try { v = await readJson(this.stateRoot, 'backup-receipts.json'); } catch (e) { if (!missing(e)) throw e; }
        if (v && (v.version !== 1 || typeof v.logs !== 'object' || typeof v.state !== 'object')) throw new Error('Backup receipts unreadable; inspect before backing up');
        return this.receipts = v ?? { version: 1, logs: {}, state: {} };
    }
    private save() { return atomicJson(join(this.stateRoot, 'backup-receipts.json'), this.receipts); }

    /**
     * Rebuild a server's records from the archive: newest version of each record, every log
     * generation reassembled from contiguous segments, and receipts so library reads of archived
     * recordings and later backup passes both resume. Never overwrites a local file that differs.
     */
    async restore({ dryRun = false, logs: logScope = 'all' }: { dryRun?: boolean; logs?: 'all' | 'diagnostics' | 'none' } = {}): Promise<RestoreReport> {
        const report: RestoreReport = { restored: [], unchanged: [], conflicts: [], incomplete: [], adopted: 0 };
        const receipts = await this.load();

        const newest = new Map<string, { root: RootName; path: string; when: string; ref: RemoteAsset }>();
        for await (const o of this.archive.list('wozway/state/')) {
            const m = STATE_KEY.exec(o.key);
            if (!m || !o.sha256) continue;
            const root = m[1] as RootName, path = m[2]!, when = m[3]!;
            if (!STATE_FILE[root].test(path)) continue; // never write outside the allowlist
            const previous = newest.get(`${root}/${path}`);
            if (!previous || when > previous.when || (when === previous.when && o.key > previous.ref.key))
                newest.set(`${root}/${path}`, { root, path, when, ref: { key: o.key, size: o.size, sha256: o.sha256 } });
        }
        for (const [id, v] of newest) {
            const local = await localSha(this.roots[v.root], v.path);
            if (local === v.ref.sha256) { report.unchanged.push(id); if (!dryRun) receipts.state[id] = { sha256: local }; continue; }
            if (local) { report.conflicts.push(id); continue; }
            report.restored.push(id);
            if (dryRun) continue;
            await mkdir(dirname(join(this.roots[v.root], v.path)), { recursive: true, mode: 0o700 });
            await this.archive.download(v.ref, this.roots[v.root], v.path);
            receipts.state[id] = { sha256: v.ref.sha256 };
        }

        // No archived journal (servers before automatic backup): rebuild it from the metadata each mirrored
        // live-view recording carries, so the library lists them again. Finished recordings only.
        if (!newest.has('previews/journal.json') && !await localSha(this.roots.previews, 'journal.json')) {
            const objects: { key: string; size: number; sha256: string | null }[] = [];
            for await (const o of this.archive.list('wozway/previews/')) objects.push(o);
            const videos = new Set(objects.filter(o => /^wozway\/previews\/preview-[a-f0-9-]{36}\.mp4$/.test(o.key)).map(o => o.key.slice(0, -4)));
            const metadata = objects.filter(o => /^wozway\/previews\/preview-[a-f0-9-]{36}\.json$/.test(o.key) && videos.has(o.key.slice(0, -5)) && o.sha256 && o.size > 0 && o.size < 256 * 1024);
            const entries: any[] = [];
            const scratch = join(this.stateRoot, 'restore-staging');
            await rm(scratch, { recursive: true, force: true }); await mkdir(scratch, { recursive: true, mode: 0o700 });
            await pool(metadata, 12, async (o, i) => {
                try {
                    await this.archive.download({ key: o.key, size: o.size, sha256: o.sha256! }, scratch, `${i}.json`);
                    const p = JSON.parse(await Bun.file(join(scratch, `${i}.json`)).text());
                    if (p.status === 'complete' && validPreview(p) && `wozway/previews/${p.id}` === o.key.slice(0, -5)) entries.push(p);
                } catch { report.incomplete.push(`${o.key}: unreadable recording metadata`); }
            });
            await rm(scratch, { recursive: true, force: true });
            if (entries.length) {
                entries.sort((a, b) => a.createdAt - b.createdAt);
                report.restored.push(`previews/journal.json (rebuilt from ${Math.min(entries.length, 512)} archived recording records)`);
                if (!dryRun) {
                    await mkdir(this.roots.previews, { recursive: true, mode: 0o700 });
                    await atomicJson(join(this.roots.previews, 'journal.json'), { version: 1, previews: entries.slice(-512), bindings: {}, seen: [] });
                }
            }
        }

        const logs = new Map<string, Map<string, { offset: number; ref: RemoteAsset }[]>>();
        if (logScope !== 'none') {
            const logPrefix = logScope === 'diagnostics' ? 'wozway/logs/recordings/diagnostics/' : 'wozway/logs/recordings/';
            for await (const o of this.archive.list(logPrefix)) {
                const m = LOG_KEY.exec(o.key);
                if (!m || !o.sha256 || !LOG_FILE.test(m[1]!)) continue;
                const generations = logs.get(m[1]!) ?? new Map(); logs.set(m[1]!, generations);
                const segments = generations.get(m[2]!) ?? []; generations.set(m[2]!, segments);
                segments.push({ offset: Number(m[3]), ref: { key: o.key, size: o.size, sha256: o.sha256 } });
            }
        }
        const work = join(this.stateRoot, 'restore-staging');
        await rm(work, { recursive: true, force: true }); await mkdir(work, { recursive: true, mode: 0o700 });
        type LogJob = { path: string; generation: string; latest: boolean; target: string; id: string; chain: RemoteAsset[]; length: number };
        const logJobs: LogJob[] = [];
        for (const [path, generations] of logs) {
            const ordered = [...generations.keys()].sort(), latest = ordered.at(-1)!;
            for (const generation of ordered) {
                const segments = generations.get(generation)!.sort((a, b) => a.offset - b.offset);
                const chain: RemoteAsset[] = [];
                let length = 0;
                for (const s of segments) { if (s.offset !== length) break; chain.push(s.ref); length += s.ref.size; }
                const target = generation === latest ? path : `${path}.${generation}`, id = `recordings/${target}`;
                if (chain.length < segments.length) report.incomplete.push(`${id}: archived bytes end at ${length}; later segments skipped`);
                if (!chain.length) continue;
                if (dryRun) {
                    if (await localSha(this.roots.recordings, target)) report.unchanged.push(`${id} (exists locally; compared on a real run)`);
                    else report.restored.push(id);
                    continue;
                }
                logJobs.push({ path, generation, latest: generation === latest, target, id, chain, length });
            }
        }
        // Download log segments in parallel (up to 4 logs × 4 segments = 16 fetches) while assembling each
        // file in exact offset order. Sequential downloads from Tokyo to ENAM R2 took >12 min and stalled boot.
        await pool(logJobs, 4, async (job, jobIndex) => {
            const dir = join(work, `job-${jobIndex}`);
            await mkdir(dir, { recursive: true, mode: 0o700 });
            try {
                await pool(job.chain, 4, async (ref, i) => { await this.archive.download(ref, dir, `${i}.segment`); });
                const assembled = join(dir, 'assembled');
                const out = await open(assembled, 'wx', 0o600);
                try {
                    for (let i = 0; i < job.chain.length; i++) await out.write(await Bun.file(join(dir, `${i}.segment`)).bytes());
                    await out.sync();
                } finally { await out.close(); }
                const restoredSha = sha(await Bun.file(assembled).bytes());
                const local = await localSha(this.roots.recordings, job.target);
                if (local && local !== restoredSha) { report.conflicts.push(job.id); return; }
                if (local) report.unchanged.push(job.id);
                else {
                    await mkdir(dirname(join(this.roots.recordings, job.target)), { recursive: true, mode: 0o700 });
                    await rename(assembled, join(this.roots.recordings, job.target)); report.restored.push(job.id);
                }
                if (job.latest) {
                    const { fd } = await safeFile(this.roots.recordings, job.target);
                    try { receipts.logs[job.id] = { generation: job.generation, offset: job.length, tail: await tail(fd, job.length) }; } finally { await fd.close(); }
                }
            } finally { await rm(dir, { recursive: true, force: true }); }
        });
        await rm(work, { recursive: true, force: true });

        // Recordings mirrored earlier: library reads consult local receipts, which died with the server.
        // Live-view recordings and server-synced originals (UUID folders) only; laptop/phone imports are
        // read through their own index, and their upload bookkeeping would be thousands of useless receipts.
        const recordingPrefixes = ['wozway/previews/', ...'0123456789abcdef'.split('').map(h => `wozway/masters/${h}`)];
        const listed: { key: string; size: number; sha256: string }[] = [];
        await pool(recordingPrefixes, 8, async prefix => {
            for await (const o of this.archive.list(prefix)) {
                if (!o.sha256 || !/^[a-f0-9]{64}$/.test(o.sha256) || !(o.size > 0)) continue;
                listed.push({ key: o.key, size: o.size, sha256: o.sha256 });
            }
        });
        for (const o of listed) {
            if (dryRun) { report.adopted++; continue; }
            try { if (await this.archive.adopt(o)) report.adopted++; } catch { /* outside the archive's key rules */ }
        }
        if (!dryRun) { await mkdir(this.stateRoot, { recursive: true, mode: 0o700 }); await this.save(); }
        return report;
    }

    /**
     * Restore a single historical log (`<stream>/<session>_(events|analysis).jsonl`) on demand from R2
     * when a freshly booted server (`--boot`) did not download old logs at startup. Records the receipt
     * before placing the file so later backup passes never re-upload it.
     */
    restoreLog(relativePath: string): Promise<'restored' | 'present' | 'missing'> {
        if (!LOG_FILE.test(relativePath)) return Promise.resolve('missing');
        const pending = this.restoringLogs.get(relativePath);
        if (pending) return pending;
        const job = this.restoreLogOnce(relativePath).finally(() => { this.restoringLogs.delete(relativePath); });
        this.restoringLogs.set(relativePath, job);
        return job;
    }

    private async restoreLogOnce(relativePath: string): Promise<'restored' | 'present' | 'missing'> {
        if (await localSha(this.roots.recordings, relativePath)) return 'present';
        const generations = new Map<string, { offset: number; ref: RemoteAsset }[]>();
        for await (const o of this.archive.list(`wozway/logs/recordings/${relativePath}/`)) {
            const m = LOG_KEY.exec(o.key);
            if (!m || !o.sha256 || m[1] !== relativePath) continue;
            const segs = generations.get(m[2]!) ?? []; generations.set(m[2]!, segs);
            segs.push({ offset: Number(m[3]), ref: { key: o.key, size: o.size, sha256: o.sha256 } });
        }
        if (!generations.size) return 'missing';
        const generation = [...generations.keys()].sort().at(-1)!;
        const segments = generations.get(generation)!.sort((a, b) => a.offset - b.offset);
        const chain: RemoteAsset[] = []; let length = 0;
        for (const s of segments) { if (s.offset !== length) break; chain.push(s.ref); length += s.ref.size; }
        if (!chain.length) return 'missing';
        const dir = join(this.stateRoot, 'restore-ondemand', `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        try {
            await pool(chain, 8, async (ref, i) => { await this.archive.download(ref, dir, `${i}.segment`); });
            const assembled = join(dir, 'assembled');
            const out = await open(assembled, 'wx', 0o600);
            try {
                for (let i = 0; i < chain.length; i++) await out.write(await Bun.file(join(dir, `${i}.segment`)).bytes());
                await out.sync();
            } finally { await out.close(); }
            if (this.running) await this.running.catch(() => {});
            if (await localSha(this.roots.recordings, relativePath)) return 'present';
            const fd = await open(assembled, 'r');
            let fileTail = '';
            try { fileTail = await tail(fd, length); } finally { await fd.close(); }
            const receipts = await this.load();
            receipts.logs[`recordings/${relativePath}`] = { generation, offset: length, tail: fileTail };
            await mkdir(this.stateRoot, { recursive: true, mode: 0o700 });
            await this.save();
            await mkdir(dirname(join(this.roots.recordings, relativePath)), { recursive: true, mode: 0o700 });
            await rename(assembled, join(this.roots.recordings, relativePath));
            return 'restored';
        } finally { await rm(dir, { recursive: true, force: true }); }
    }
}

