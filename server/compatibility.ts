import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, lstat, open, rm, link, unlink, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { atomicJson, readJson, safeFile } from './storage';
import { HttpError } from './masters';

const idOk = (id: unknown): id is string => typeof id === 'string' && /^preview-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
const uuidOk = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
export interface CompatibilityJob {
    id: string; attempt: string; status: 'queued'|'running'|'ready'|'failed'|'interrupted';
    phase?: 'validating'|'encoding'|'verifying'; createdAt: number; updatedAt: number;
    output: string; temporary: string; error?: string; size?: number; durationSeconds?: number;
    width?: number; height?: number;
}
export interface CompatibilityOptions {
    ffmpeg?: string; ffprobe?: string;
    // Tests may lower limits. Production deliberately has no HTTP/configurable codec/resource arguments.
    maxSourceBytes?: number; maxDurationSeconds?: number; timeoutMs?: number;
    maxOutputBytes?: number; reserveBytes?: number;
    /**
     * Current browsers decode the H.264/AAC original, so new conversions are off by default. Copies
     * already on disk stay playable, which keeps one fixture for codec-less automation.
     */
    acceptRequests?: boolean;
    /** Bring an archived preview back to its journal path when local storage no longer holds it. */
    restore?: (id: string, output: string) => Promise<void>;
}
class JobError extends Error {}
const statuses = ['queued','running','ready','failed','interrupted'];

/** Explicit small-preview compatibility only. One writer/backend, one child, two queued jobs.
 * Jobs are never automatically resumed. A restart marks pending work interrupted, not ready.
 */
export class CompatibilityCopies {
    readonly root: string; readonly ready: Promise<void>;
    private jobs: CompatibilityJob[] = [];
    private committedReady = new Set<string>();
    private stopped: Promise<void> | null = null;
    private writes: Promise<void> = Promise.resolve(); private requests: Promise<any> = Promise.resolve();
    private pendingRequests = 0; private worker: Promise<void> | null = null;
    private child: ChildProcess | null = null; private stopping = false;
    private readonly limits;
    constructor(root: string, private options: CompatibilityOptions = {}) {
        this.root = resolve(root);
        this.limits = { source: options.maxSourceBytes ?? 2 * 1024 ** 3, duration: options.maxDurationSeconds ?? 3600,
            timeout: options.timeoutMs ?? 3600_000, output: options.maxOutputBytes ?? 2 * 1024 ** 3,
            reserve: options.reserveBytes ?? 512 * 1024 ** 2 };
        this.ready = this.load();
    }
    private async directory() {
        const dir = join(this.root,'compatibility');
        await mkdir(dir,{recursive:true,mode:0o700});
        const stat = await lstat(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new HttpError(409,'Unsafe compatibility directory');
        return dir;
    }
    private async load() {
        await this.directory();
        try {
            const journal = await readJson(this.root,'compatibility-journal.json');
            if (journal.version !== 1 || !Array.isArray(journal.jobs) || journal.jobs.length > 512) throw new Error('Invalid compatibility journal');
            const ids = new Set<string>();
            for (const j of journal.jobs) {
                if (!j || !idOk(j.id) || ids.has(j.id) || !uuidOk(j.attempt) || !statuses.includes(j.status) ||
                    j.output !== `compatibility/${j.id}-${j.attempt}.webm` || j.temporary !== `compatibility/.tmp-${j.attempt}` ||
                    !Number.isFinite(j.createdAt) || !Number.isFinite(j.updatedAt)) throw new Error('Invalid compatibility journal entry');
                ids.add(j.id);
            }
            this.jobs = journal.jobs;
            let changed = false;
            for(const j of this.jobs)if(j.status==='ready') {
                try {await this.readyFile(j);this.committedReady.add(j.id);}
                catch {j.status='failed';j.error='Prepared copy unavailable; explicit retry required';j.updatedAt=Date.now();changed=true;}
            }
            for (const j of this.jobs) if (j.status === 'queued' || j.status === 'running') {
                j.status = 'interrupted'; j.error = 'Backend restarted; explicit retry required'; delete j.phase;
                j.updatedAt = Date.now(); changed = true;
                await this.cleanup(j);
            }
            if (changed) await this.commit();
        } catch(e:any) { if(e.code !== 'ENOENT') throw e; }
    }
    private commit() {
        const next = this.writes.catch(()=>{}).then(()=>atomicJson(join(this.root,'compatibility-journal.json'),{version:1,jobs:this.jobs}));
        this.writes = next; return next;
    }
    /** A conversion queued or running: its output would be lost if the server were deleted now. */
    get busy() { return this.jobs.some(j => j.status === "queued" || j.status === "running"); }
    status(id: string) {
        const job = this.jobs.find(j=>j.id===id); if (!job) return null;
        const {output,temporary,attempt,...publicJob} = job;
        if(publicJob.status==='ready'&&!this.committedReady.has(id))publicJob.status='running';
        return structuredClone(publicJob);
    }
    asset(id: string) { const j=this.jobs.find(j=>j.id===id && j.status==='ready' && this.committedReady.has(id)); return j ? {path:j.output,size:j.size!,name:`${id}-compatible.webm`} : null; }
    private async readyFile(job:CompatibilityJob) {
        const file=await safeFile(this.root,job.output);
        try {if(!job.size||file.stat.size!==job.size||job.size>=this.limits.output)throw new JobError('Prepared copy unavailable');}
        finally {await file.fd.close();}
    }
    async refresh(id:string) {
        await this.ready;
        const job=this.jobs.find(j=>j.id===id && j.status==='ready' && this.committedReady.has(id));
        if(job)try{await this.readyFile(job);}catch {
            job.status='failed';job.error='Prepared copy unavailable; explicit retry required';job.updatedAt=Date.now();
            this.committedReady.delete(id);await this.commit();
        }
    }
    private async source(id: string) {
        if (!idOk(id)) throw new HttpError(400,'Invalid preview ID');
        const journal=await readJson(this.root,'journal.json');
        if (journal.version!==1 || !Array.isArray(journal.previews) || journal.previews.length>512) throw new HttpError(409,'Invalid preview journal');
        const p=journal.previews.find((p:any)=>p?.id===id);
        if (!p || p.status!=='complete' || p.output!==`files/${id}.mp4` || !p.egressId ||
            !Number.isInteger(p.width) || !Number.isInteger(p.height) || p.width!==p.height*2 || p.width>1920 || p.height<16 || p.height%2)
            throw new HttpError(409,'Only complete journal-owned packed MP4 previews are eligible');
        let source;
        try { source=await safeFile(this.root,p.output); }
        catch (e: any) {
            if (e.code!=='ENOENT' || !this.options.restore) throw e;
            // The local copy is a cache; a verified archive copy is restored before any conversion.
            await this.options.restore(id,p.output);
            source=await safeFile(this.root,p.output);
        }
        if (!source.stat.size || source.stat.size>this.limits.source) { await source.fd.close(); throw new HttpError(413,'Preview exceeds compatibility source-size limit'); }
        if (p.size !== source.stat.size) { await source.fd.close(); throw new HttpError(409,'Preview size does not match completed journal'); }
        return {...source,preview:p};
    }
    get accepting() { return this.options.acceptRequests === true; }
    async request(id: string) {
        if (!this.accepting) throw new HttpError(409,'Compatible copies are disabled: current browsers play the original H.264/AAC preview. Existing copies remain available.');
        if (this.pendingRequests>=8) throw new HttpError(429,'Compatibility admission busy');
        this.pendingRequests++;
        const result=this.requests.catch(()=>{}).then(async()=>{
            await this.ready;
            if (this.stopping) throw new HttpError(503,'Compatibility worker shutting down');
            if (!idOk(id)) throw new HttpError(400,'Invalid preview ID');
            await this.refresh(id);
            const old=this.jobs.find(j=>j.id===id);
            if (old && ['ready','queued','running'].includes(old.status)) return this.status(id)!;
            if (this.jobs.filter(j=>j.status==='queued').length>=2) throw new HttpError(429,'Compatibility queue full; retry explicitly later');
            if (!old && this.jobs.length>=512) throw new HttpError(507,'Compatibility journal capacity reached');
            const source=await this.source(id); await source.fd.close();
            await this.space();
            if(this.stopping)throw new HttpError(503,'Compatibility worker shutting down');
            const attempt=crypto.randomUUID(),now=Date.now();
            const j:CompatibilityJob={id,attempt,status:'queued',createdAt:old?.createdAt??now,updatedAt:now,
                output:`compatibility/${id}-${attempt}.webm`,temporary:`compatibility/.tmp-${attempt}`};
            if (old) this.jobs[this.jobs.indexOf(old)]=j; else this.jobs.push(j);
            try { await this.commit(); }
            catch(e) { j.status='failed';j.error='Job persistence failed; retry explicitly';throw e; }
            const response=this.status(id)!;this.kick();return response;
        });
        this.requests=result;
        try {return await result;} finally {this.pendingRequests--;}
    }
    private async space() {
        const fs=await statfs(await this.directory());
        if (fs.bavail*fs.bsize<this.limits.output+this.limits.reserve) throw new HttpError(507,'Compatibility needs output budget plus free-space reserve');
    }
    private kick() {
        if (this.worker || this.stopping) return;
        this.worker=this.work().catch(async()=>{
            for(const j of this.jobs)if(j.status==='running'||j.status==='queued'||j.status==='ready'&&!this.committedReady.has(j.id)) {
                j.status='failed';j.error='Worker persistence failed; explicit retry required';delete j.phase;
            }
            await this.commit().catch(()=>console.error('Compatibility journal write failed; pending work will be interrupted after restart'));
        }).finally(()=>{this.worker=null;});
    }
    private async work() {
        while(!this.stopping) {
            const job=this.jobs.find(j=>j.status==='queued');if(!job)return;
            job.status='running';job.phase='validating';job.updatedAt=Date.now();await this.commit();
            try {await this.convert(job);if(this.stopping)throw new JobError('Worker stopping');job.status='ready';delete job.error;}
            catch(e:any) {job.status=this.stopping?'interrupted':'failed';job.error=this.stopping?'Shutdown interrupted job; explicit retry required':e instanceof HttpError || e instanceof JobError ? e.message : 'Compatibility preparation failed; explicit retry required';}
            finally {delete job.phase;job.updatedAt=Date.now();await this.cleanup(job);await this.commit();
                if(job.status==='ready')this.committedReady.add(job.id);else this.committedReady.delete(job.id);
            }
        }
    }
    private async cleanup(job:CompatibilityJob) {
        await this.directory(); // Never traverse a replaced/symlinked derived root.
        await rm(join(this.root,job.temporary),{recursive:true,force:true}); // only our exact generated temporary directory
    }
    private async run(executable:string,args:string[],timeout:number) {
        if(this.stopping)throw new JobError('Worker stopping');
        if(timeout<=0)throw new JobError('Compatibility time limit reached');
        return new Promise<string>((resolve,reject)=>{
            const child=spawn(executable,args,{stdio:['ignore','pipe','pipe'],env:{...process.env,OMP_NUM_THREADS:'1'}});
            this.child=child;let output='',overflow=false,timedOut=false;let killTimer:ReturnType<typeof setTimeout>|undefined;
            const timer=setTimeout(()=>{timedOut=true;child.kill('SIGTERM');killTimer=setTimeout(()=>child.kill('SIGKILL'),500);},timeout);
            child.stdout!.on('data',(b:Buffer)=>{if(output.length+b.length>1024*1024){overflow=true;child.kill('SIGKILL');}else output+=b.toString();});
            child.stderr!.on('data',()=>{}); // Drain, never retain raw private paths/SDK media logs.
            child.on('error',()=>{}); // close still follows spawn error; report a bounded generic error below.
            child.on('close',(code)=>{
                clearTimeout(timer);if(killTimer)clearTimeout(killTimer);if(this.child===child)this.child=null;
                if(this.stopping)reject(new JobError('Worker stopping'));
                else if(timedOut)reject(new JobError('Compatibility time limit reached'));
                else if(overflow)reject(new JobError('Probe output limit reached'));
                else if(code!==0)reject(new JobError('Media tool failed; check trusted operator ffmpeg/ffprobe installation and source'));
                else resolve(output);
            });
        });
    }
    private async probe(path:string,remaining:number) {
        const raw=await this.run(this.options.ffprobe??'ffprobe',['-v','error','-max_alloc','268435456','-protocol_whitelist','file,pipe',
            '-show_entries','format=duration,format_name:stream=codec_type,codec_name,width,height,sample_rate','-of','json',path],Math.min(30_000,remaining));
        try {return JSON.parse(raw);}catch{throw new JobError('Invalid media probe result');}
    }
    private validateProbe(info:any,width:number,height:number,output=false) {
        const streams=info?.streams;
        if(!Array.isArray(streams)||streams.length!==2)throw new JobError('Exactly one video and one audio stream required');
        const v=streams.find((s:any)=>s.codec_type==='video'),a=streams.find((s:any)=>s.codec_type==='audio');
        const duration=Number(info.format?.duration);
        if(v?.codec_name!==(output?'vp8':'h264')||a?.codec_name!==(output?'opus':'aac')||v.width!==width||v.height!==height||
            output && (a.sample_rate!=='48000'||!String(info.format?.format_name).split(',').includes('webm')) ||
            !Number.isFinite(duration)||duration<=0||duration>this.limits.duration+(output?0.5:0))throw new JobError('Media codec, dimensions or duration outside compatibility limits');
        return duration;
    }
    private async convert(job:CompatibilityJob) {
        const deadline=Date.now()+this.limits.timeout;
        const source=await this.source(job.id);
        try {
            const p=source.preview;
            const duration=this.validateProbe(await this.probe(source.path,deadline-Date.now()),p.width,p.height);
            await this.space();
            await mkdir(join(this.root,job.temporary),{mode:0o700});
            const temporary=join(this.root,job.temporary,'output.webm');
            job.phase='encoding';job.updatedAt=Date.now();await this.commit();
            await this.run(this.options.ffmpeg??'ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-xerror','-n',
                '-max_alloc','268435456','-threads','1','-filter_threads','1','-filter_complex_threads','1','-protocol_whitelist','file,pipe',
                '-i',source.path,'-map','0:v:0','-map','0:a:0','-map_metadata','-1','-map_chapters','-1',
                '-c:v','libvpx','-deadline','realtime','-cpu-used','4','-threads','1','-b:v','2500k','-maxrate','3000k','-bufsize','6000k',
                '-r','30','-g','60','-pix_fmt','yuv420p','-c:a','libopus','-b:a','96k','-ar','48000','-ac','2',
                '-t',String(this.limits.duration+1),'-fs',String(this.limits.output),'-f','webm',temporary],deadline-Date.now());
            job.phase='verifying';job.updatedAt=Date.now();await this.commit();
            const result=await safeFile(this.root,`${job.temporary}/output.webm`);
            try {
                if(!result.stat.size||result.stat.size>=this.limits.output)throw new JobError('Compatibility output-size limit reached');
                const actualDuration=this.validateProbe(await this.probe(result.path,deadline-Date.now()),p.width,p.height,true);
                if(Math.abs(actualDuration-duration)>0.5)throw new JobError('Compatibility duration does not match original');
                const current=await safeFile(this.root,p.output);
                try {
                    const after=current.stat;
                    if(after.dev!==source.stat.dev||after.ino!==source.stat.ino||after.size!==source.stat.size||after.mtimeMs!==source.stat.mtimeMs)throw new JobError('Original changed during compatibility preparation');
                } finally {await current.fd.close();}
                if(this.stopping)throw new JobError('Worker stopping');
                await result.fd.sync();
                // Exclusive atomic publication: no replace of any existing path, especially originals.
                await link(temporary,join(this.root,job.output));await unlink(temporary);
                const directory=await open(await this.directory(),'r');try{await directory.sync();}finally{await directory.close();}
                job.size=result.stat.size;job.durationSeconds=actualDuration;job.width=p.width;job.height=p.height;
            } finally {await result.fd.close();}
        } finally {await source.fd.close();}
    }
    shutdown(): Promise<void> {
        return this.stopped ??= this.stop();
    }
    private async stop() {
        this.stopping=true;
        await this.ready;
        await this.requests.catch(()=>{});
        const child=this.child;child?.kill('SIGTERM');
        const kill=setTimeout(()=>{if(child && this.child===child)child.kill('SIGKILL');},500);
        let joinTimer:ReturnType<typeof setTimeout>|undefined;
        try {
            await Promise.race([this.worker??Promise.resolve(),new Promise<void>(resolve=>{joinTimer=setTimeout(resolve,2500);})]);
            for(const j of this.jobs)if(j.status==='queued'||j.status==='running'){j.status='interrupted';j.error='Shutdown interrupted job; explicit retry required';delete j.phase;j.updatedAt=Date.now();}
            await this.commit();
        } finally {clearTimeout(kill);if(joinTimer)clearTimeout(joinTimer);}
    }
}
