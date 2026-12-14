import { createHmac, timingSafeEqual, createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { sharedSecretOk } from './auth';
import { HttpError, validRecording, validManifest, boundedBody } from './masters';
import { fileResponse, readJson, safeFile } from './storage';
import type { PreviewCapture } from './egress';
import type { CompatibilityCopies } from './compatibility';
import { validRemote, type R2Archive, type RemoteAsset } from './r2-archive';
import { importKey, type BrowserImports, type ImportReceipt } from './r2-imports';
import type { SessionPurpose } from './session-purpose';
import { readOfflinePreviews, offlinePreviewId, offlinePreviewName, offlineMasterAsset, type OfflinePreview } from './offline-previews';
import type { StateBackup } from './r2-backup';

const COOKIE = 'woz_library';
const TTL = 1800;
const json = (v: unknown, status = 200, extra: Record<string,string> = {}) => Response.json(v, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra } });
export class LibraryAuth {
    constructor(private secret: string | null, private publicOrigin?: string) {}
    private origin(req: Request) { return this.publicOrigin || new URL(req.url).origin; }
    private sameSite(req: Request, requireOrigin = false) {
        const origin = req.headers.get('origin'), site = req.headers.get('sec-fetch-site');
        return (!requireOrigin || !!origin) && (!origin || origin === this.origin(req)) && (!site || site === 'same-origin' || site === 'none');
    }
    private signature(payload: string) { return createHmac('sha256', this.secret!).update(`library-read:${payload}`).digest('base64url'); }
    exchange(req: Request): Response {
        if (!this.secret) return json({ error: 'Rig secret not configured' }, 503);
        if (!this.sameSite(req, true)) return json({ error: 'Same-origin request required' }, 403);
        if (!['POST','DELETE'].includes(req.method)) return json({ error: 'Method not allowed' }, 405);
        if (!sharedSecretOk(req, this.secret)) return json({ error: 'Unauthorized' }, 401);
        const payload = `${Math.floor(Date.now()/1000)+TTL}.${crypto.randomUUID()}`;
        const secure = this.origin(req).startsWith('https:') ? '; Secure' : '';
        const value = req.method === 'DELETE' ? '' : `${payload}.${this.signature(payload)}`;
        return json({ expiresIn: req.method === 'DELETE' ? 0 : TTL }, 200,
            { 'Set-Cookie': `${COOKIE}=${value}; Path=/api/library; Max-Age=${req.method === 'DELETE' ? 0 : TTL}; HttpOnly; SameSite=Strict${secure}` });
    }
    mutationAllowed(req: Request) {
        if (!sharedSecretOk(req,this.secret)) throw new HttpError(401,'Bearer rig authorization required');
        if (!this.sameSite(req,true)) throw new HttpError(403,'Same-origin request required');
    }
    allowed(req: Request) {
        const path = new URL(req.url).pathname;
        if (!(path === '/api/library' || path.startsWith('/api/library/')) || !this.secret || !['GET','HEAD'].includes(req.method) || !this.sameSite(req)) return false;
        if (sharedSecretOk(req, this.secret)) return true;
        // A wrong explicit Authorization header never falls back to a cookie.
        if (req.headers.has('authorization')) return false;
        const cookie = req.headers.get('cookie')?.split(';').map(c => c.trim()).find(c => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
        if (!cookie || cookie.length > 200) return false;
        const parts = cookie.split('.'); if (parts.length !== 3) return false;
        const [expiry, nonce, sig] = parts;
        if (!/^\d{10}$/.test(expiry!) || !/^[a-f0-9-]{36}$/.test(nonce!) || Number(expiry) <= Date.now()/1000 || Number(expiry) > Date.now()/1000 + TTL + 5) return false;
        const expected = Buffer.from(this.signature(`${expiry}.${nonce}`)), actual = Buffer.from(sig!);
        return expected.length === actual.length && timingSafeEqual(expected, actual);
    }
}
interface Asset { id: string; name: string; kind: string; mime: string; size: number; projection: string; browserPlayable: boolean; root: string; path: string; remote?: RemoteAsset; note?: string }
interface Item { id: string; kind: string; streamId: string; createdAt: number; status: string; [key:string]: any }
const opaque = (s: string) => createHash('sha256').update(s).digest('hex');
export class RecordingLibrary {
    readonly auth: LibraryAuth;
    constructor(private recordings: string, private masters: string, private previewRoot: string,
        private capture: PreviewCapture | null, secret: string | null, origin?: string,
        private compatibility?: CompatibilityCopies, private r2?: R2Archive | null, private imports?: BrowserImports | null,
        private purposes?: SessionPurpose, private backup?: StateBackup | null) { this.auth = new LibraryAuth(secret, origin); }
    private async names(root: string) {
        try { return (await readdir(root, { withFileTypes: true })).filter(e => !e.isSymbolicLink()); }
        catch (e: any) { if (e.code === 'ENOENT') return []; throw e; }
    }
    private async inventory(): Promise<Item[]> {
        let previews = this.capture?.list();
        if (!previews) {
            try {
                const journal = await readJson(this.previewRoot,'journal.json');
                if (journal.version !== 1 || !Array.isArray(journal.previews) || journal.previews.length > 512) throw new HttpError(409,'Invalid preview journal');
                previews = journal.previews.filter((p:any) => /^preview-[a-f0-9-]{36}$/.test(p.id) && p.output === `files/${p.id}.mp4`);
            } catch(e:any) { if(e.code !== 'ENOENT') throw e; }
        }
        const items: Item[] = (previews ?? []).map(p => ({ ...p, kind: 'preview', _root: this.previewRoot }));
        for (const e of (await this.names(this.masters)).slice(0, 4096)) {
            if (!e.isDirectory() || !/^[a-f0-9-]{36}$/.test(e.name)) continue;
            const root = join(this.masters, e.name);
            // First check directory itself; readJson rejects nested symlinks but roots are operator paths.
            let record: any, manifest: any;
            try { record = await readJson(this.masters, `${e.name}/recording.json`, 128*1024); } catch (err: any) { if (err.code !== 'ENOENT') continue; }
            try { manifest = await readJson(this.masters, `${e.name}/manifest.json`, 128*1024); } catch (err: any) { if (err.code !== 'ENOENT') continue; }
            record ??= manifest?.manifest?.record;
            if (!validRecording(record) || record.id !== e.name) continue;
            if (manifest && (!validManifest(manifest.manifest) || manifest.manifest.record.id !== e.name)) continue;
            items.push({ id: `master-${e.name}`, kind: 'master', streamId: record.streamId, masterRecordingId: e.name,
                createdAt: record.start.phoneBeforeMs, status: manifest?.complete ? 'complete' : record.phase,
                record, _manifest: manifest, _root: root, _dir: e.name });
        }
        // Session logs are only the backend's one-level layout; no arbitrary recursive tree scan.
        for (const dir of (await this.names(this.recordings)).slice(0,4096)) {
            if (!dir.isDirectory() || ['masters','previews'].includes(dir.name)) continue;
            for (const file of (await this.names(join(this.recordings, dir.name))).slice(0,4096)) {
                if (!file.isFile() || !file.name.endsWith('_events.jsonl')) continue;
                const path = `${dir.name}/${file.name}`;
                try {
                    const { fd, stat } = await safeFile(this.recordings, path);
                    let header: any, masterRecordingId: string | undefined, streamStartTime: number | undefined;
                    // Bounded prefix scan only: unknown links remain unknown; never infer from times.
                    const prefixLimit = 256 * 1024;
                    try {
                        const b = Buffer.alloc(prefixLimit); const r = await fd.read(b,0,b.length,0);
                        const lines = b.subarray(0,r.bytesRead).toString().split('\n'); header = JSON.parse(lines[0]!);
                        for (const line of lines.slice(1)) { try {
                            const row = JSON.parse(line);
                            if (row.type === 'stream_lifecycle') {
                                if (typeof row.master_recording_id === 'string') masterRecordingId ??= row.master_recording_id;
                                if (Number.isFinite(row.stream_start_time)) streamStartTime ??= row.stream_start_time;
                            }
                        } catch { /* partial trailing line */ } }
                    } finally { await fd.close(); }
                    if (header.type !== 'session_header' || file.name !== `${header.session_id}_events.jsonl`) continue;
                    items.push({ id: `session-${opaque(path)}`, kind: 'session', streamId: header.stream_id, sessionId: header.session_id,
                        masterRecordingId, streamStartTime, metadataScanLimited: stat.size > prefixLimit,
                        createdAt: header.server_timestamp, status: 'available', _root: this.recordings, _path: path });
                } catch { /* malformed or unsafe logs are never served */ }
            }
        }
        const offline = await readOfflinePreviews(this.recordings);
        if (offline.length && !this.r2) throw new HttpError(503, 'Offline preview archive unavailable');
        for (const receipt of offline) {
            // A declared association must match an existing master and its camera filename.
            // Unassociated uploads still get their own playable library entry.
            const master = receipt.masterRecordingId ? items.find(i => i.kind === 'master' && i.masterRecordingId === receipt.masterRecordingId &&
                i.record.files.some((path: string) => basename(path) === receipt.sourceMaster.name)) : undefined;
            items.push({ id: offlinePreviewId(receipt), kind: 'offline-preview', status: 'complete',
                name: offlinePreviewName(receipt), createdAt: Date.parse(receipt.createdAt), streamId: master?.streamId ?? '',
                ...(master ? { masterRecordingId: master.masterRecordingId } : {}),
                durationSeconds: receipt.output.durationSeconds, provenance: receipt.provenance, offlinePreview: receipt });
        }
        await this.purposes?.refresh().catch(() => {});
        const label = (id?: string) => (id ? this.purposes?.get(id) ?? null : null);
        for (const item of items) {
            const own = item.kind === 'session' ? label(item.sessionId) : null;
            const inherited = own ?? (item.sessionId ? label(item.sessionId) : null);
            if (inherited) item.purpose = inherited.purpose, item.purposeSource = inherited.source;
        }
        // A master or preview without its own session keeps no label rather than borrowing one.
        return items.sort((a,b) => b.createdAt - a.createdAt);
    }
    private publicItem(item: Item) {
        return Object.fromEntries(Object.entries(item).filter(([k]) => !k.startsWith('_') && !['output','roomSid','participantSid'].includes(k)));
    }
    /**
     * Laptop uploads are attached by camera filename only, and always as downloads. A filename
     * match is not proof that these bytes are this session's capture, so the claim stays visible.
     */
    private async importedOriginals(item: Item, inventory: Item[], assets: Asset[]) {
        const notes: string[] = [];
        if (!this.imports || !this.r2 || item.kind === 'offline-preview') return notes;
        const master = item.kind === 'master' ? item
            : item.masterRecordingId ? inventory.find(i => i.kind === 'master' && i.masterRecordingId === item.masterRecordingId) : undefined;
        const paths: string[] = master?.record?.files ?? [];
        for (const path of paths.slice(0, 16)) {
            if (typeof path !== 'string') continue;
            const name = basename(path);
            if (assets.some(a => a.kind === 'original' && a.name === name)) continue;
            const { match, note } = await this.imports.match(path, master!.masterRecordingId);
            if (note) notes.push(note);
            if (!match || !validRemote(match.remote)) continue;
            const phone = match.receipt.uploader === 'phone';
            assets.push({ id: `import-${match.receipt.id}`, root: '', path: '', name, kind: 'import', mime: 'application/octet-stream',
                size: match.remote.size, projection: 'unknown', browserPlayable: false, remote: match.remote,
                note: phone
                    ? `Full-quality original uploaded by the rig phone from its SD journal, matched by camera filename${match.declared ? ' and recording ID' : ''}. Verified checksum on upload.`
                    : `Full-quality original uploaded from a laptop, matched by camera filename${match.declared ? ' and an operator-declared recording ID' : ''}. Verified checksum on upload; the archive did not witness the capture.` });
        }
        // The phone's own log survives a dropped connection or a lost server; the server log may not.
        let logs: ImportReceipt[] = [];
        try { if (master) logs = await this.imports.phoneLogs(master.masterRecordingId); }
        catch { notes.push('Phone log index unavailable; retry later.'); }
        for (const receipt of logs.slice(0, 32)) {
            const remote = { key: importKey(receipt), size: receipt.size, sha256: receipt.sha256 };
            if (!validRemote(remote)) continue;
            assets.push({ id: `phone-log-${receipt.id}`, root: '', path: '', name: receipt.name, kind: 'phone-log', mime: 'application/x-ndjson',
                size: receipt.size, projection: 'unknown', browserPlayable: false, remote,
                note: "The phone's own record of sensors, speech and session events, written whether or not the server received them." });
        }
        return notes;
    }
    private async assets(item: Item): Promise<Asset[]> {
        const assets: Asset[] = [];
        const add = async (id: string, root: string, path: string, name: string, kind: string, mime: string, playable = false) => {
            try { const {fd,stat} = await safeFile(root,path); await fd.close(); assets.push({ id, root,path,name,kind,mime,size:stat.size,projection:playable ? 'dual-fisheye' : 'unknown',browserPlayable:playable }); }
            catch (e: any) { if (e.code !== 'ENOENT') throw e; }
        };
        if (item.kind === 'preview' && item.status === 'complete') {
            const remote = await this.r2?.reference(`wozway/previews/${item.id}.mp4`);
            if(remote) assets.push({id:'video',root:'',path:'',name:`${item.id}.mp4`,kind:'preview',mime:'video/mp4',size:remote.size,projection:'dual-fisheye',browserPlayable:true,remote});
            else await add('video',this.previewRoot,item.output,`${item.id}.mp4`,'preview','video/mp4',true);
            const compatible=this.compatibility?.asset(item.id);
            if(compatible)await add('compatibility',this.previewRoot,compatible.path,compatible.name,'preview','video/webm',true);
        }
        if (item.kind === 'offline-preview') {
            if (!this.r2) throw new HttpError(503, 'Offline preview archive unavailable');
            const receipt: OfflinePreview = item.offlinePreview;
            assets.push({ id: 'video', root: '', path: '', name: offlinePreviewName(receipt), kind: 'preview', mime: 'video/mp4',
                size: receipt.output.size, projection: 'dual-fisheye', browserPlayable: true, remote: receipt.output });
            assets.push({ id: 'source', root: '', path: '', name: receipt.sourceMaster.name, kind: 'import', mime: 'application/octet-stream',
                size: receipt.sourceMaster.size, projection: 'unknown', browserPlayable: false, remote: offlineMasterAsset(receipt),
                note: 'Full-quality uploaded original paired by camera filename. This preview uses the camera proxy and camera audio.' });
        }
        if (item.kind === 'session') {
            await add('log',this.recordings,item._path,basename(item._path),'sensor-log','application/x-ndjson');
            const analysisPath = item._path.replace(/_events\.jsonl$/, '_analysis.jsonl');
            if (analysisPath !== item._path) await add('analysis',this.recordings,analysisPath,basename(analysisPath),'analysis-log','application/x-ndjson');
        }
        if (item.kind === 'master') {
            await add('metadata',this.masters,`${item._dir}/recording.json`,'recording.json','metadata','application/json');
            await add('manifest',this.masters,`${item._dir}/manifest.json`,'manifest.json','metadata','application/json');
            for (const f of item._manifest?.manifest.files ?? []) if (item._manifest.files[f.id]?.complete) {
                const remote = item._manifest.files[f.id].remote;
                if(remote) {
                    if(!this.r2 || !validRemote(remote) || remote.size!==f.size || remote.sha256!==item._manifest.files[f.id].sha256 ||
                        remote.key!==`wozway/masters/${item._dir}/${remote.sha256}-${basename(f.path)}`) throw new HttpError(503,'Remote archive unavailable');
                    assets.push({id:f.id,root:'',path:'',name:basename(f.path),kind:'original',mime:'application/octet-stream',size:f.size,projection:'unknown',browserPlayable:false,remote});
                } else await add(f.id,this.masters,`${item._dir}/${f.id}-${basename(f.path)}`,basename(f.path),'original','application/octet-stream');
            }
        }
        return assets;
    }
    private assetView(item: Item, a: Asset) {
        const {root,path,remote,...view} = a; const url = `/api/library/${item.id}/files/${a.id}`;
        return { ...view, storage: remote ? 'r2' : 'local', url, downloadUrl: `${url}?download=1` };
    }
    async handle(req: Request): Promise<Response> {
        try {
            const u = new URL(req.url);
            if (u.pathname === '/api/library/playback-session' || u.pathname === '/api/library/auth') return this.auth.exchange(req);
            const parts = u.pathname.split('/');
            if (parts.length===5 && parts[4]==='compatibility' && req.method==='POST') {
                this.auth.mutationAllowed(req);
                if (parts[3]?.startsWith('offline-preview-')) throw new HttpError(409, 'Offline previews do not use live-preview compatibility conversion');
                if (!this.compatibility) throw new HttpError(503,'Compatibility worker unavailable');
                // No request-controlled paths, URLs, codecs, args or resource limits.
                if ((await boundedBody(req,1024)).length) throw new HttpError(400,'Compatibility request takes no payload');
                const compatibility=await this.compatibility.request(parts[3]!);
                return json({compatibility},compatibility.status==='ready'?200:202);
            }
            if (!this.auth.allowed(req)) return json({error:'Unauthorized'},401);
            await this.compatibility?.ready;
            let inventory = await this.inventory();
            if (u.pathname === '/api/library') {
                const offset = Number(u.searchParams.get('offset') ?? 0), limit = Math.min(100, Number(u.searchParams.get('limit') ?? 50));
                if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1) throw new HttpError(400,'Invalid pagination');
                return json({ items: inventory.slice(offset,offset+limit).map(i=>this.publicItem(i)),
                    nextOffset: offset+limit < inventory.length ? offset+limit : null,
                    capture: { configured: !!this.capture, error: this.capture?.error ?? null } });
            }
            let item = inventory.find(i=>i.id===parts[3]); if (!item) throw new HttpError(404,'Recording not found');
            // On a fresh server booted with --boot, historical session logs stay in R2 until opened here.
            if (parts.length === 4 && this.backup && item.kind === 'preview' && typeof item.sessionId === 'string' && typeof item.streamId === 'string' && item.sessionId && item.streamId) {
                const dir = item.streamId.replaceAll('/', '_');
                const [ev, an] = await Promise.all([
                    this.backup.restoreLog(`${dir}/${item.sessionId}_events.jsonl`).catch(() => 'missing'),
                    this.backup.restoreLog(`${dir}/${item.sessionId}_analysis.jsonl`).catch(() => 'missing'),
                ]);
                if (ev === 'restored' || an === 'restored') {
                    inventory = await this.inventory();
                    item = inventory.find(i => i.id === parts[3]) ?? item;
                }
            }
            if(item.kind==='preview')await this.compatibility?.refresh(item.id);
            const assets = await this.assets(item);
            const importNotes = await this.importedOriginals(item, inventory, assets);
            if (parts.length === 4) {
                const linkedPreviews = inventory.filter(i => ['preview', 'offline-preview'].includes(i.kind) && (i.id === item.id ||
                    ['master', 'offline-preview'].includes(item.kind) && item.masterRecordingId && i.masterRecordingId === item.masterRecordingId ||
                    item.kind === 'session' && (i.kind === 'preview' && i.sessionId === item.sessionId || i.kind === 'offline-preview' && item.masterRecordingId && i.masterRecordingId === item.masterRecordingId)));
                const sessions = inventory.filter(i => i.kind === 'session' && (i.id === item.id ||
                    item.kind !== 'offline-preview' && linkedPreviews.some(p => p.kind === 'preview' && p.sessionId === i.sessionId) ||
                    ['master', 'offline-preview'].includes(item.kind) && item.masterRecordingId && i.masterRecordingId === item.masterRecordingId));
                const sessionViews = await Promise.all(sessions.map(async s => {
                    const sAssets = s.id === item!.id ? assets : await this.assets(s);
                    const hasAnalysis = sAssets.some(a => a.id === 'analysis');
                    return { sessionId: s.sessionId,
                        streamStartTime: linkedPreviews.find(p => p.sessionId === s.sessionId)?.streamStartTime ?? s.streamStartTime ?? null,
                        logUrl: `/api/library/${s.id}/files/log`,
                        ...(hasAnalysis ? { analysisUrl: `/api/library/${s.id}/files/analysis` } : {}) };
                }));
                return json({ ...this.publicItem(item), files:assets.map(a=>this.assetView(item,a)),
                    compatibility: item.kind==='preview' ? this.compatibility?.status(item.id)??null : null,
                    compatibilityRequests: item.kind==='preview' ? this.compatibility?.accepting === true : false,
                    previews: linkedPreviews.map(p=>this.publicItem(p)),
                    sessions: sessionViews,
                    metadataUrl: `/api/library/${item.id}/metadata`, importNotes,
                    alignment: item.kind === 'offline-preview'
                        ? { timeBasis: 'source-proxy', sensorAligned: false, frameExact: false, audioSource: 'camera-proxy' }
                        : {cameraClockUnit:'sdk-native',cameraClockUnitsCalibrated:false,egressTimeUnit:'nanoseconds',streamStartTimeUnit:'phone-epoch-ms',frameExact:false} });
            }
            if (parts.length===5 && parts[4]==='metadata') return json(this.publicItem(item),200,{'Content-Disposition':`attachment; filename="${item.id}.json"`});
            if (parts.length===6 && parts[4]==='files') {
                const a = assets.find(a=>a.id===parts[5]); if(!a) throw new HttpError(404,'File not available');
                if(a.remote) return await this.r2!.response(req,a.remote,a.name);
                return await fileResponse(req,a.root,a.path,a.name,a.mime);
            }
            throw new HttpError(404,'Unknown library route');
        } catch(e:any) { return json({error:e instanceof HttpError ? e.message : 'Library request failed'},e instanceof HttpError ? e.status : e.code==='ENOENT' ? 404 : 500); }
    }
}
