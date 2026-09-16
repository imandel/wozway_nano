import { createHash } from 'node:crypto';
import { basename, relative, resolve } from 'node:path';
import { fileResponse, safeFile } from './storage';
import { createBundleResponse } from './bundle';
import { HttpError } from './masters';
import type { LibraryAuth } from './library';

/** Narrow read-only aliases for the retained online/offline legacy player. Never static storage. */
export class LegacyLibrary {
    constructor(private root:string,private auth:LibraryAuth,private list:()=>Promise<any[]>,
        private detail:(id:string)=>Promise<any>,private logs:()=>Promise<{file:string;path:string}[]>) {}
    private async videos(data:any) {
        const videos:any[]=[];const seen=new Set<string>();
        for(const seg of data.videoSegments??[]) {
            if(seg.event!=='complete'||typeof seg.segmentPath!=='string'||!Number.isFinite(seg.duration)||seg.duration<=0)continue;
            const original=resolve(seg.segmentPath);if(seen.has(original))continue;seen.add(original);
            if(!original.endsWith('.mp4'))continue;
            let path:string|undefined;
            for(const candidate of [original.replace(/\.mp4$/,'_faststart.mp4'),original]) {
                const rel=relative(resolve(this.root),candidate);
                try {const {fd}=await safeFile(this.root,rel);await fd.close();path=rel;break;}
                catch(e:any){if(e.code!=='ENOENT')throw e;}
            }
            if(!path)continue;
            const match=basename(original).match(/(\d{10})_(\d{1,6})\.mp4$/);
            const startMs=match?Number(match[1])*1000+Math.floor(Number(match[2])/1000):null;
            videos.push({id:createHash('sha256').update(original).digest('hex'),path,startMs,durationSec:seg.duration});
        }
        return videos;
    }
    async handle(req:Request) {
        const reply=(v:any,status=200)=>Response.json(v,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
        try {
            if(!this.auth.allowed(req))throw new HttpError(401,'Unauthorized');
            const url=new URL(req.url),prefix='/api/library/legacy/sessions';
            if(url.pathname===prefix&&req.method==='GET')return reply(await this.list());
            const parts=url.pathname.slice(prefix.length+1).split('/');
            const id=decodeURIComponent(parts[0]??'');
            if(!/^[A-Za-z0-9_.:-]{1,200}$/.test(id))throw new HttpError(400,'Invalid session ID');
            const data=await this.detail(id);if(!data)throw new HttpError(404,'Session not found');
            const videos=await this.videos(data),base=`${prefix}/${encodeURIComponent(id)}`;
            if(parts.length===1&&req.method==='GET')return reply({...data,bundleUrl:`${base}/bundle`,videoTimespans:videos.map(v=>({
                startServerTs:v.startMs,endServerTs:v.startMs===null?null:v.startMs+v.durationSec*1000,durationSec:v.durationSec,
                timingSource:v.startMs===null?'unknown':'legacy-filename-server-time',url:`${base}/files/${v.id}`}))});
            if(parts.length===2&&parts[1]==='bundle'&&req.method==='GET') {
                const log=(await this.logs()).find(f=>f.file===`${id}_events.jsonl`);
                return await createBundleResponse({sessionData:data,jsonlPath:log?.path,recordingsPath:this.root,signal:req.signal,
                    videos:videos.map((v,i)=>({arcName:`video_${String(i).padStart(3,'0')}.mp4`,diskPath:resolve(this.root,v.path),startMs:v.startMs??0,durationSec:v.durationSec}))});
            }
            if(parts.length===3&&parts[1]==='files'&&['GET','HEAD'].includes(req.method)) {
                const video=videos.find(v=>v.id===parts[2]);if(!video)throw new HttpError(404,'Unknown legacy video');
                return await fileResponse(req,this.root,video.path,basename(video.path),'video/mp4');
            }
            throw new HttpError(404,'Unknown legacy library route');
        }catch(e:any){return reply({error:e instanceof HttpError?e.message:'Legacy library request failed'},e instanceof HttpError?e.status:e.code==='ENOENT'?404:500);}
    }
}
