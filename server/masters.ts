import { mkdir, lstat, readFile, rename, open, statfs, realpath, unlink } from 'node:fs/promises';
import type { R2Archive, RemoteAsset } from './r2-archive';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, join, basename, dirname } from 'node:path';
import { sharedSecretOk } from './auth';
import { validStreamId } from './validation';

export const MASTER_CHUNK = 4 * 1024 * 1024;
const uuid = (v: any): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const hash = (v: any): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const safePath = (v: any): v is string => typeof v === 'string' && v.length <= 256 && /^\/[A-Za-z0-9_./-]+$/.test(v) && !v.split('/').some(x => x === '.' || x === '..');
const positive = (v: any) => Number.isSafeInteger(v) && v > 0;
const anchor = (v: any) => v && positive(v.phoneBeforeMs) && positive(v.phoneAfterMs) && v.phoneAfterMs >= v.phoneBeforeMs && typeof v.cameraMediaTime === 'string' && /^[0-9]{1,19}$/.test(v.cameraMediaTime) && BigInt(v.cameraMediaTime) <= 9223372036854775807n && v.cameraTimeUnit === 'sdk-native';
export function validRecording(v: any): boolean {
    return v && v.version === 1 && uuid(v.id) && typeof v.serial === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(v.serial) &&
        (v.firmware == null || typeof v.firmware === 'string' && v.firmware.length <= 64) && validStreamId(v.streamId) &&
        ['8k30','5.7k30','5.7k60'].includes(v.profile) && ['preparing','recording','stopping','finalized','uncertain'].includes(v.phase) &&
        anchor(v.start) && (v.stop === undefined || anchor(v.stop)) && (v.publicationStartMs === undefined || positive(v.publicationStartMs)) &&
        Array.isArray(v.files) && v.files.length <= 128 && v.files.every(safePath) && new Set(v.files).size === v.files.length &&
        (v.error === undefined || typeof v.error === 'string' && v.error.length <= 2000) &&
        (v.phase !== 'finalized' || v.files.length > 0 && anchor(v.stop));
}
export interface MasterManifest { record: any; files: { id: string; path: string; size: number }[] }
export function validManifest(v: any): v is MasterManifest {
    return v && validRecording(v.record) && v.record.phase === 'finalized' && Array.isArray(v.files) &&
        v.files.length === v.record.files.length && v.files.every((f: any, i: number) => f && safePath(f.path) && f.path === v.record.files[i] &&
            hash(f.id) && f.id === createHash('sha256').update(f.path).digest('hex') && positive(f.size) && f.size <= 256 * 1024 ** 3) &&
        v.files.reduce((n: number, f: any) => n + f.size, 0) <= 1024 ** 4;
}
export async function boundedBody(req: Request, limit: number): Promise<Uint8Array> {
    if (Number(req.headers.get('content-length') || 0) > limit) throw new HttpError(413, 'Body too large');
    const reader = req.body?.getReader(); if (!reader) return new Uint8Array();
    const parts: Uint8Array[] = []; let size = 0;
    try {
        while (true) { const { value, done } = await reader.read(); if (done) break;
            size += value.length; if (size > limit) throw new HttpError(413, 'Body too large'); parts.push(value); }
        const out = new Uint8Array(size); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out;
    } catch (e) { await reader.cancel().catch(() => {}); throw e; }
}
export class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }
interface UploadState { manifest: MasterManifest; files: Record<string, { offset: number; sha256?: string; complete: boolean; remote?: RemoteAsset }>; complete: boolean }

/** One trusted-rig archive. No arbitrary paths, overwrites of completed files, or SD deletion. */
export class MasterArchive {
    private busy = new Set<string>();
    private noteTails = new Map<string, Promise<void>>();
    private notesPending = 0;
    private root: Promise<string>;
    /** A phone upload to this server is in progress. */
    get active() { return this.busy.size > 0; }
    constructor(directory: string, private r2?: R2Archive | null) {
        this.root = mkdir(resolve(directory), { recursive: true, mode: 0o700 }).then(() => realpath(resolve(directory)));
    }
    private async directory(id: string, create = false): Promise<string> {
        if (!uuid(id)) throw new HttpError(400, 'Invalid recording ID');
        const p = join(await this.root, id); if (create) await mkdir(p, { recursive: true, mode: 0o700 });
        const s = await lstat(p).catch(e => { if (e.code === 'ENOENT') throw new HttpError(404, 'Unknown recording'); throw e; }); if (!s.isDirectory() || s.isSymbolicLink()) throw new HttpError(409, 'Unsafe archive directory');
        return p;
    }
    private async regular(path: string, missing = false) {
        try { const s = await lstat(path); if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) throw new HttpError(409, 'Unsafe archive file'); return s; }
        catch (e: any) { if (missing && e.code === 'ENOENT') return null; throw e; }
    }
    private async atomic(path: string, value: any) {
        await this.regular(path, true);
        const temp = `${path}.${crypto.randomUUID()}.tmp`;
        const f = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { await f.writeFile(JSON.stringify(value)); await f.sync(); } finally { await f.close(); }
        await rename(temp, path);
        const directory = await open(dirname(path), constants.O_RDONLY);
        try { await directory.sync(); } finally { await directory.close(); }
    }
    private async locked<T>(id: string, action: () => Promise<T>): Promise<T> {
        if (this.busy.has(id)) throw new HttpError(409, 'Recording archive busy; retry');
        if (this.busy.size >= 2) throw new HttpError(429, 'Archive busy; retry');
        this.busy.add(id); try { return await action(); } finally { this.busy.delete(id); }
    }
    /** Small metadata only may arrive over control/cellular; master bytes require explicit ingest. */
    async note(record: any): Promise<void> {
        if (!validRecording(record)) throw new HttpError(400, 'Invalid recording metadata');
        if (this.notesPending >= 64) throw new HttpError(429, 'Metadata queue full; phone journal retained');
        this.notesPending++;
        const next = (this.noteTails.get(record.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
            const dir = await this.directory(record.id, true); const path = join(dir, 'recording.json');
            if (await this.regular(path, true)) {
                const old = JSON.parse(await readFile(path, 'utf8'));
                if (old.serial !== record.serial || old.streamId !== record.streamId) throw new HttpError(409, 'Recording identity conflict');
                const rank: Record<string, number> = { preparing: 0, recording: 1, stopping: 2, uncertain: 3, finalized: 4 };
                if (rank[old.phase]! > rank[record.phase]!) return; // Late reconnect snapshots cannot regress metadata.
                if (JSON.stringify(old) === JSON.stringify(record)) return;
                if (old.phase === 'finalized') throw new HttpError(409, 'Finalized metadata is immutable');
            }
            await this.atomic(path, record);
        });
        this.noteTails.set(record.id, next);
        try { await next; } finally {
            this.notesPending--;
            if (this.noteTails.get(record.id) === next) this.noteTails.delete(record.id);
        }
    }
    async flush() { await Promise.allSettled([...this.noteTails.values()]); }
    private async load(dir: string): Promise<UploadState> {
        const path = join(dir, 'manifest.json');
        if (!await this.regular(path, true)) throw new HttpError(404, 'Ingest has not been initialized');
        return JSON.parse(await readFile(path, 'utf8'));
    }
    async handle(req: Request, secret: string | null): Promise<Response> {
        const reply = (v: any, status = 200) => Response.json(v, { status, headers: { 'Cache-Control': 'no-store' } });
        try {
            if (!secret) throw new HttpError(503, 'Configure the rig shared secret for master ingest');
            if (!sharedSecretOk(req, secret)) throw new HttpError(401, 'Unauthorized');
            const u = new URL(req.url), parts = u.pathname.split('/');
            // /api/masters/<record-id>[/files/<sha256-path-id>[/complete]]
            const id = parts[3]!; if (!uuid(id)) throw new HttpError(400, 'Invalid recording ID');
            if (parts.length !== 4 && !(parts[4] === 'files' && hash(parts[5]) && (parts.length === 6 || parts.length === 7 && parts[6] === 'complete')))
                throw new HttpError(404, 'Unknown master route');
            return await this.locked(id, async () => {
                const dir = await this.directory(id, parts.length === 4 && req.method === 'POST');
                if (parts.length === 4 && req.method === 'POST') {
                    const manifest = JSON.parse(new TextDecoder().decode(await boundedBody(req, 128 * 1024)));
                    if (!validManifest(manifest) || manifest.record.id !== id) throw new HttpError(400, 'Invalid finalized master manifest');
                    const path = join(dir, 'manifest.json');
                    if (await this.regular(path, true)) {
                        const old = await this.load(dir);
                        if (JSON.stringify(old.manifest) !== JSON.stringify(manifest)) throw new HttpError(409, 'Manifest conflict; existing archive is immutable');
                        return reply(old);
                    }
                    const state: UploadState = { manifest, files: Object.fromEntries(manifest.files.map(f => [f.id, { offset: 0, complete: false }])), complete: false };
                    await this.atomic(path, state); return reply(state, 201);
                }
                const state = await this.load(dir);
                if (parts.length === 4 && req.method === 'GET') return reply(state);
                const file = state.manifest.files.find(f => f.id === parts[5]);
                if (!file) throw new HttpError(404, 'Unknown master file');
                const progress = state.files[file.id]!;
                const part = join(dir, `${file.id}.partial`), complete = join(dir, `${file.id}-${basename(file.path)}`);
                if (parts.length === 6 && req.method === 'GET') return reply(progress);
                if (req.method === 'PUT' && parts.length === 6) {
                    if (progress.complete) throw new HttpError(409, 'Master already complete');
                    const offsetHeader = req.headers.get('x-upload-offset');
                    if (!offsetHeader || !/^(0|[1-9][0-9]*)$/.test(offsetHeader)) throw new HttpError(400, 'Explicit byte offset required');
                    const offset = Number(offsetHeader);
                    if (!Number.isSafeInteger(offset) || offset !== progress.offset) throw new HttpError(409, 'Offset conflict; read progress and resume');
                    const bytes = await boundedBody(req, MASTER_CHUNK);
                    const expected = Math.min(MASTER_CHUNK, file.size - offset);
                    if (bytes.length !== expected || expected <= 0) throw new HttpError(400, 'Incorrect chunk length');
                    const digest = createHash('sha256').update(bytes).digest('hex');
                    if (digest !== req.headers.get('x-chunk-sha256')) throw new HttpError(422, 'Chunk checksum mismatch');
                    const fs = await statfs(dir); if (fs.bavail * fs.bsize < bytes.length + 2 * 1024 ** 3) throw new HttpError(507, 'Archive storage low');
                    await this.regular(part, true);
                    const output = await open(part, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
                    try {
                        if ((await output.stat()).size < offset) throw new HttpError(409, 'Partial file shorter than committed progress');
                        await output.truncate(offset); // Only uncommitted tail of OUR partial, never a complete file.
                        let done = 0; while (done < bytes.length) { const r = await output.write(bytes, done, bytes.length - done, offset + done); if (!r.bytesWritten) throw new Error('Short write'); done += r.bytesWritten; }
                        await output.sync();
                    } finally { await output.close(); }
                    progress.offset += bytes.length;
                    await this.atomic(join(dir, 'manifest.json'), state); return reply(progress);
                }
                if (req.method === 'POST' && parts[6] === 'complete') {
                    const value = JSON.parse(new TextDecoder().decode(await boundedBody(req, 1024)));
                    if (!hash(value.sha256)) throw new HttpError(400, 'Whole-file SHA-256 required');
                    if (progress.complete) {
                        if (value.sha256 !== progress.sha256) throw new HttpError(409, 'Completed checksum conflict');
                        return reply(progress);
                    }
                    if (progress.offset !== file.size) throw new HttpError(409, 'Master file incomplete');
                    // Recover a crash after rename but before metadata commit without replacing that file.
                    const done = await this.regular(complete, true);
                    const source = done ? complete : part;
                    if ((await this.regular(source))!.size !== file.size) throw new HttpError(409, 'Master size mismatch');
                    const digest = createHash('sha256');
                    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
                    const buffer = Buffer.alloc(1024 * 1024);
                    try {
                        while (true) {
                            if (req.signal.aborted) throw new HttpError(499, 'Verification cancelled; partial retained');
                            const { bytesRead } = await input.read(buffer);
                            if (!bytesRead) break;
                            digest.update(buffer.subarray(0, bytesRead));
                        }
                    } finally { await input.close(); }
                    if (digest.digest('hex') !== value.sha256) throw new HttpError(422, 'Whole-file checksum mismatch');
                    if (!done) await rename(part, complete);
                    // A configured R2 destination must be verified BEFORE the phone hears 'complete'.
                    // Whole-file local staging is retained on every remote failure; retries resume multipart upload.
                    if (this.r2) {
                        progress.remote = await this.r2.upload(dir, basename(complete),
                            `wozway/masters/${id}/${value.sha256}-${basename(file.path)}`, 'application/octet-stream', value.sha256);
                        await this.atomic(join(dir,'r2-recording.json'),state.manifest.record);
                        await this.r2.upload(dir,'r2-recording.json',`wozway/masters/${id}/recording.json`,'application/json');
                    }
                    progress.complete = true; progress.sha256 = value.sha256;
                    state.complete = Object.values(state.files).every(f => f.complete);
                    await this.atomic(join(dir, 'manifest.json'), state);
                    // Durable R2 receipt + durable manifest precede removal of the verified staging copy.
                    if (progress.remote) await unlink(complete).catch(() => console.warn('R2 archive verified; local staging cleanup pending'));
                    return reply(progress);
                }
                throw new HttpError(405, 'Method not allowed');
            });
        } catch (e: any) { return reply({ error: e instanceof HttpError ? e.message : 'Archive request failed' }, e instanceof HttpError ? e.status : e instanceof SyntaxError ? 400 : 500); }
    }
}
