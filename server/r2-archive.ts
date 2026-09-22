import { createHash } from 'node:crypto';
import { mkdir, open as openFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { atomicJson, readJson, safeFile } from './storage';
import { HttpError } from './masters';

export interface RemoteAsset { key: string; size: number; sha256: string }
export function validRemote(v: any): v is RemoteAsset {
    return v && typeof v.key === 'string' && v.key.length <= 400 && /^wozway\/(masters|previews|logs|state)\/[A-Za-z0-9_./-]+$/.test(v.key) &&
        v.key.split('/').every((x: string) => x && x !== '.' && x !== '..') && Number.isSafeInteger(v.size) && v.size > 0 && /^[a-f0-9]{64}$/.test(v.sha256);
}
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const PART = 8 * 1024 * 1024;
export class R2Archive {
    private busy = new Set<string>();
    private root: string;
    constructor(private endpoint: string, private token: string, stateRoot: string, private transport: typeof fetch = fetch) {
        const u = new URL(endpoint);
        if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname !== '/') throw new Error('R2 gateway must be an HTTPS origin');
        this.endpoint = u.origin; this.root = resolve(stateRoot);
        if (!token) throw new Error('R2 archive token missing');
    }
    private url(kind: string, key: string) { return `${this.endpoint}/v1/${kind}/${encodeURIComponent(key)}`; }
    private async call(url: string, init: RequestInit = {}) {
        const headers = new Headers(init.headers); headers.set('Authorization', `Bearer ${this.token}`);
        headers.set('Accept-Encoding','identity'); // Preserve byte ranges and verification sizes through the CDN.
        return this.transport(url, { ...init, headers, redirect: 'error', signal: init.signal ?? AbortSignal.timeout(120_000) });
    }
    private async remoteMatches(ref: RemoteAsset) {
        const r = await this.call(this.url('objects', ref.key), { method: 'HEAD' });
        if (r.status === 404) return false;
        if (!r.ok || Number(r.headers.get('content-length')) !== ref.size || r.headers.get('x-content-sha256') !== ref.sha256) throw new HttpError(502, 'R2 verification failed; local original retained');
        return true;
    }
    /**
     * `keepReceipt: false` is for many small one-off objects (backup segments) whose caller keeps its
     * own record: the resumable progress journal still exists during the upload, then is removed.
     */
    async upload(root: string, path: string, key: string, mime: string, expectedHash?: string, options: { keepReceipt?: boolean } = {}): Promise<RemoteAsset> {
        if (this.busy.has(key)) throw new HttpError(409, 'R2 upload already running');
        this.busy.add(key);
        let fd: Awaited<ReturnType<typeof safeFile>>['fd'] | undefined;
        try {
            const source = await safeFile(root, path); fd = source.fd;
            if(source.stat.size <= 0 || source.stat.size > PART * 10000) throw new HttpError(413,'R2 multipart file limit exceeded');
            const digest = createHash('sha256'), buffer = Buffer.alloc(PART);
            for (let position = 0; position < source.stat.size;) {
                const r = await fd.read(buffer,0,Math.min(PART,source.stat.size-position),position);
                if (!r.bytesRead) throw new Error('Source truncated'); digest.update(buffer.subarray(0,r.bytesRead)); position += r.bytesRead;
            }
            const ref = { key, size: source.stat.size, sha256: digest.digest('hex') };
            if (!validRemote(ref) || expectedHash && ref.sha256 !== expectedHash) throw new HttpError(422,'Archive source checksum mismatch');
            await mkdir(this.root,{recursive:true,mode:0o700});
            const stateName = `${hash(key)}.json`;
            const commit = () => options.keepReceipt === false ? rm(join(this.root,stateName),{force:true}) : atomicJson(join(this.root,stateName),{ref,complete:true});
            if(await this.remoteMatches(ref)){await commit();return ref;}
            let progress: any;
            try { progress = await readJson(this.root,stateName); } catch(e:any) { if(e.code!=='ENOENT')throw e; }
            if(progress && JSON.stringify(progress.ref)!==JSON.stringify(ref))throw new HttpError(409,'R2 source changed; upload refused');
            if(!progress || progress.complete) {
                const r = await this.call(this.url('uploads',key),{method:'POST',body:JSON.stringify({...ref,contentType:mime})});
                if(!r.ok)throw new HttpError(502,'R2 upload initialization failed');
                const v:any=await r.json(); if(typeof v.uploadId!=='string'||v.partSize!==PART)throw new Error('Invalid R2 response');
                progress={ref,uploadId:v.uploadId,parts:[],complete:false}; await atomicJson(join(this.root,stateName),progress);
            }
            if(!Array.isArray(progress.parts)||progress.parts.some((p:any,i:number)=>p.partNumber!==i+1||typeof p.etag!=='string'))throw new Error('Invalid upload journal');
            const upload = `${this.url('uploads',key)}?uploadId=${encodeURIComponent(progress.uploadId)}`;
            while(progress.parts.length*PART<ref.size) {
                // Four bounded parts in flight; commit a contiguous batch only after ALL settle.
                // A failed batch can safely replace its own uncommitted parts on retry.
                const jobs: Array<()=>Promise<any>>=[];
                for(let i=0;i<4;i++) {
                    const number=progress.parts.length+i+1,position=(number-1)*PART;
                    if(position>=ref.size)break;
                    const length=Math.min(PART,ref.size-position),bytes=Buffer.alloc(length);let read=0;
                    while(read<length){const r=await fd.read(bytes,read,length-read,position+read);if(!r.bytesRead)throw new Error('Source truncated');read+=r.bytesRead;}
                    const send=async()=>{
                        const r=await this.call(`${upload}&partNumber=${number}`,{method:'PUT',headers:{'X-Chunk-SHA256':hash(bytes)},body:bytes});
                        if(!r.ok)throw new HttpError(502,'R2 part upload failed; progress retained');
                        const part:any=await r.json();if(part.partNumber!==number||typeof part.etag!=='string')throw new Error('Invalid R2 part response');return part;
                    };
                    jobs.push(()=>send().then(value=>({value}),error=>({error})));
                }
                const results=await Promise.all(jobs.map(job=>job()));const failure=results.find(x=>x.error);if(failure)throw failure.error;
                progress.parts.push(...results.map(x=>x.value));await atomicJson(join(this.root,stateName),progress);
            }
            const current=await fd.stat();if(current.size!==source.stat.size||current.mtimeMs!==source.stat.mtimeMs)throw new Error('Archive source changed during upload');
            const done=await this.call(`${upload}&complete=1`,{method:'POST',body:JSON.stringify({parts:progress.parts})});
            if(!done.ok && !await this.remoteMatches(ref))throw new HttpError(502,'R2 completion unconfirmed; local original retained');
            if(!await this.remoteMatches(ref))throw new HttpError(502,'R2 object missing after completion');
            await commit();return ref;
        } finally {await fd?.close();this.busy.delete(key);}
    }
    /** Bring an archived object back to local disk, verified, for work that needs a real file. */
    async download(ref: RemoteAsset, root: string, path: string) {
        if (!validRemote(ref)) throw new HttpError(409, 'Invalid remote archive metadata');
        const target = resolve(root, path);
        if (!target.startsWith(resolve(root) + '/')) throw new HttpError(400, 'Unsafe restore path');
        const temporary = `${target}.restore`;
        const response = await this.call(this.url('objects', ref.key));
        if (!response.ok || !response.body) { await response.body?.cancel(); throw new HttpError(502, 'R2 object unavailable for restore'); }
        const digest = createHash('sha256');
        let written = 0;
        const handle = await openFile(temporary, 'w', 0o600);
        try {
            for await (const chunk of response.body as any) {
                written += chunk.length;
                if (written > ref.size) throw new HttpError(502, 'Restored object is larger than its receipt');
                digest.update(chunk);
                await handle.write(chunk);
            }
            await handle.sync();
        } finally { await handle.close(); }
        if (written !== ref.size || digest.digest('hex') !== ref.sha256) { await rm(temporary, { force: true }); throw new HttpError(502, 'Restored object failed verification'); }
        await rename(temporary, target);
        return { path: target, size: written };
    }
    /** Every object under a prefix. Needs the archive writer token; the rig key cannot enumerate. */
    async *list(prefix: string): AsyncGenerator<{ key: string; size: number; sha256: string | null }> {
        let cursor = '';
        for (let page = 0; page < 100_000; page++) {
            const u = new URL(`${this.endpoint}/v1/list`); u.searchParams.set('prefix', prefix); if (cursor) u.searchParams.set('cursor', cursor);
            const r = await this.call(u.toString());
            if (!r.ok) { await r.body?.cancel(); throw new HttpError(502, 'R2 listing unavailable'); }
            const v: any = await r.json();
            if (!Array.isArray(v.objects) || (v.cursor !== null && typeof v.cursor !== 'string')) throw new Error('Invalid R2 listing');
            for (const o of v.objects) yield { key: String(o.key), size: Number(o.size), sha256: typeof o.sha256 === 'string' ? o.sha256 : null };
            if (!v.cursor) return;
            cursor = v.cursor;
        }
        throw new Error('R2 listing did not terminate');
    }
    /** Record an object already verified in the archive (restore), so library reads find it again. */
    async adopt(ref: RemoteAsset): Promise<boolean> {
        if (!validRemote(ref)) throw new HttpError(409, 'Invalid remote archive metadata');
        if (await this.reference(ref.key)) return false;
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        await atomicJson(join(this.root, `${hash(ref.key)}.json`), { ref, complete: true });
        return true;
    }
    async reference(key: string): Promise<RemoteAsset | null> {
        try { const v=await readJson(this.root,`${hash(key)}.json`); return v.complete&&validRemote(v.ref)&&v.ref.key===key?v.ref:null; }
        catch(e:any){if(e.code==='ENOENT')return null;throw e;}
    }
    async response(req: Request, ref: RemoteAsset, filename: string) {
        if(!validRemote(ref))throw new HttpError(409,'Invalid remote archive metadata');
        const headers = new Headers(); if(req.headers.has('range'))headers.set('Range',req.headers.get('range')!);
        const r = await this.call(this.url('objects',ref.key),{method:req.method,headers,signal:req.signal});
        if(![200,206,416].includes(r.status)){await r.body?.cancel();throw new HttpError(502,'R2 recording unavailable');}
        const out = new Headers();for(const name of ['content-type','content-length','content-range','accept-ranges','etag'])if(r.headers.has(name))out.set(name,r.headers.get(name)!);
        out.set('Cache-Control','private, no-store');out.set('X-Content-Type-Options','nosniff');
        if(new URL(req.url).searchParams.get('download')==='1')out.set('Content-Disposition',`attachment; filename="${filename.replace(/[^a-zA-Z0-9_.-]/g,'_')}"`);
        return new Response(req.method==='HEAD'?null:r.body,{status:r.status,headers:out});
    }
}
/**
 * Sent to the rig phone when it connects, so it can archive its own session logs and SD originals
 * straight to the gateway even while this server is down. The gateway origin is not a secret.
 */
export function archiveConfigMessage(env: Record<string,string|undefined>) {
    if (!env.R2_ARCHIVE_URL) return null;
    try {
        const u = new URL(env.R2_ARCHIVE_URL);
        if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname !== '/') return null;
        return { type: 'archive_config' as const, url: u.origin };
    } catch { return null; }
}
export function r2FromEnv(env: Record<string,string|undefined>) {
    if(!env.R2_ARCHIVE_URL && !env.R2_ARCHIVE_TOKEN)return null;
    if(!env.R2_ARCHIVE_URL || !env.R2_ARCHIVE_TOKEN || !env.R2_ARCHIVE_STATE)throw new Error('Incomplete R2 archive configuration');
    return new R2Archive(env.R2_ARCHIVE_URL,env.R2_ARCHIVE_TOKEN,env.R2_ARCHIVE_STATE);
}
