import { afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, chmod, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { CompatibilityCopies } from './compatibility';
import { RecordingLibrary } from './library';
const roots:string[]=[],workers:CompatibilityCopies[]=[];let sourceBytes:Buffer;
const ids=Array.from({length:4},(_,i)=>`preview-00000000-0000-0000-0000-${String(i+1).padStart(12,'0')}`);
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
beforeAll(async()=>{
    const root=await mkdtemp(join(tmpdir(),'woz-compat-source-'));const path=join(root,'source.mp4');
    try {
        const p=Bun.spawn(['ffmpeg','-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=128x64:rate=30','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','1','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',path],{stdout:'ignore',stderr:'pipe'});
        const stderr=await new Response(p.stderr).text();expect(await p.exited,stderr).toBe(0);sourceBytes=await readFile(path);
    } finally {await rm(root,{recursive:true,force:true});}
});
afterEach(async()=>{await Promise.all(workers.splice(0).map(w=>w.shutdown()));await Promise.all(roots.splice(0).map(r=>rm(r,{recursive:true,force:true})));});
async function fixture(options:ConstructorParameters<typeof CompatibilityCopies>[1]={}) {
    const root=await mkdtemp(join(tmpdir(),'woz-compat-'));roots.push(root);await mkdir(join(root,'files'));
    const previews=ids.map(id=>({id,streamId:'live/stream',status:'complete',egressId:'EG_test',width:128,height:64,createdAt:1,updatedAt:1,output:`files/${id}.mp4`,size:sourceBytes.length}));
    for(const p of previews)await writeFile(join(root,p.output),sourceBytes);
    await writeFile(join(root,'journal.json'),JSON.stringify({version:1,previews}));
    // These tests exercise the conversion path itself, which production keeps switched off.
    const worker=new CompatibilityCopies(root,{acceptRequests:true,...options});workers.push(worker);await worker.ready;return{root,worker,previews};
}
async function wait(worker:CompatibilityCopies,id:string,accept:(status:any)=>boolean,timeout=5000) {
    const deadline=Date.now()+timeout;while(Date.now()<deadline){const value=worker.status(id);if(accept(value))return value!;await Bun.sleep(10);}throw Error('Timed out: '+JSON.stringify(worker.status(id)));
}
async function script(root:string,name:string,body:string){const p=join(root,name);await writeFile(p,'#!/bin/sh\n'+body+'\n');await chmod(p,0o700);return p;}
const request=(path:string,init:RequestInit={})=>new Request('https://rig.test'+path,init);
const bearer={authorization:'Bearer secret'};

test('real bounded VP8/Opus copy verifies geometry/duration, publishes once and preserves original checksum',async()=>{
    const f=await fixture();expect((await f.worker.request(ids[0]!)).status).toBe('queued');
    const done=await wait(f.worker,ids[0]!,s=>s?.status==='ready'||s?.status==='failed');expect(done.error).toBeUndefined();expect(done.status).toBe('ready');expect(done.width).toBe(128);expect(done.height).toBe(64);expect(done.durationSeconds).toBeGreaterThan(0.9);
    const asset=f.worker.asset(ids[0]!)!;expect(asset.path).toEndWith('.webm');expect(asset.size).toBeGreaterThan(100);
    const journal=await readFile(join(f.root,'compatibility-journal.json'),'utf8');await f.worker.request(ids[0]!);expect(await readFile(join(f.root,'compatibility-journal.json'),'utf8')).toBe(journal);
    expect(hash(await readFile(join(f.root,f.previews[0]!.output)))).toBe(hash(sourceBytes));
    expect((await readdir(join(f.root,'compatibility'))).filter(n=>n.startsWith('.tmp-'))).toHaveLength(0);
    const decoder=Bun.spawn(['ffmpeg','-v','error','-i',join(f.root,asset.path),'-f','null','-'],{stdout:'ignore',stderr:'pipe'});const stderr=await new Response(decoder.stderr).text();expect(await decoder.exited,stderr).toBe(0);
});
test('Bearer+exact Origin required for POST; read cookie only reads status/range, original remains downloadable',async()=>{
    const f=await fixture();const library=new RecordingLibrary(f.root,join(f.root,'masters'),f.root,null,'secret',undefined,f.worker);
    const route=`/api/library/${ids[0]}/compatibility`;
    const cookie=library.auth.exchange(request('/api/library/playback-session',{method:'POST',headers:{...bearer,origin:'https://rig.test'}})).headers.get('set-cookie')!;
    expect((await library.handle(request(route,{method:'POST',headers:{cookie,origin:'https://rig.test'}}))).status).toBe(401);
    expect((await library.handle(request(route+'?key=secret',{method:'POST',headers:{origin:'https://rig.test'}}))).status).toBe(401);
    expect((await library.handle(request(route,{method:'POST',headers:bearer}))).status).toBe(403);
    expect((await library.handle(request(route,{method:'POST',headers:{...bearer,origin:'https://evil.test'}}))).status).toBe(403);
    expect((await library.handle(request(route,{method:'POST',headers:{...bearer,origin:'https://rig.test'},body:'{"url":"https://evil.test"}'}))).status).toBe(400);
    const started=await library.handle(request(route,{method:'POST',headers:{...bearer,origin:'https://rig.test'}}));expect(started.status).toBe(202);expect((await started.json() as any).compatibility.status).toBe('queued');
    await wait(f.worker,ids[0]!,s=>s?.status==='ready');
    const detail:any=await (await library.handle(request(`/api/library/${ids[0]}`,{headers:{cookie}}))).json();
    expect(detail.compatibility.status).toBe('ready');expect(JSON.stringify(detail)).not.toContain(f.root);
    const webm=detail.files.find((f:any)=>f.id==='compatibility');expect(webm.mime).toBe('video/webm');expect(webm.projection).toBe('dual-fisheye');expect(webm.browserPlayable).toBe(true);expect(detail.files.some((f:any)=>f.id==='video'&&f.mime==='video/mp4')).toBe(true);
    const range=await library.handle(request(webm.url,{headers:{cookie,range:'bytes=0-3'}}));expect(range.status).toBe(206);expect((await range.arrayBuffer()).byteLength).toBe(4);
    expect((await library.handle(request(route,{method:'POST',headers:{...bearer,origin:'https://rig.test'}}))).status).toBe(200);
    const oldAsset=f.worker.asset(ids[0]!)!;await rm(join(f.root,oldAsset.path));
    const missing:any=await (await library.handle(request(`/api/library/${ids[0]}`,{headers:{cookie}}))).json();
    expect(missing.compatibility.status).toBe('failed');expect(f.worker.asset(ids[0]!)).toBeNull();
    await f.worker.request(ids[0]!);await wait(f.worker,ids[0]!,s=>s?.status==='ready');expect(f.worker.asset(ids[0]!)!.path).not.toBe(oldAsset.path);
});
test('unsafe IDs, unowned/incomplete paths, symlink source and source-size bounds fail admission',async()=>{
    const f=await fixture();for(const id of ['../file','master-'+ids[0],ids[0]+'/x'])await expect(f.worker.request(id)).rejects.toMatchObject({status:400});
    f.previews[0]!.output='../escape.mp4';f.previews[1]!.status='failed';await writeFile(join(f.root,'journal.json'),JSON.stringify({version:1,previews:f.previews}));
    for(const id of ids.slice(0,2))await expect(f.worker.request(id)).rejects.toMatchObject({status:409});
    await rm(join(f.root,f.previews[2]!.output));await symlink('/etc/passwd',join(f.root,f.previews[2]!.output));await expect(f.worker.request(ids[2]!)).rejects.toMatchObject({status:409});
    const small=await fixture({maxSourceBytes:1});await expect(small.worker.request(ids[0]!)).rejects.toMatchObject({status:413});
    const full=await fixture({reserveBytes:Number.MAX_SAFE_INTEGER});await expect(full.worker.request(ids[0]!)).rejects.toMatchObject({status:507});
});
test('duration/output limits and a mislabeled MP4 output fail validation instead of ready',async()=>{
    const short=await fixture({maxDurationSeconds:0.1});await short.worker.request(ids[0]!);expect((await wait(short.worker,ids[0]!,s=>s?.status==='failed')).error).toContain('duration');
    const limited=await fixture({maxOutputBytes:100});await limited.worker.request(ids[0]!);expect((await wait(limited.worker,ids[0]!,s=>s?.status==='failed')).status).toBe('failed');expect(limited.worker.asset(ids[0]!)).toBeNull();
    const wrong=await fixture();await wrong.worker.shutdown();const fake=await script(wrong.root,'fake-ffmpeg',`for out do :; done\ncp '${join(wrong.root,wrong.previews[0]!.output)}' "$out"`);
    const worker=new CompatibilityCopies(wrong.root,{acceptRequests:true,ffmpeg:fake});workers.push(worker);await worker.request(ids[0]!);expect((await wait(worker,ids[0]!,s=>s?.status==='failed')).error).toContain('codec');expect(worker.asset(ids[0]!)).toBeNull();
});
test('single active child plus two queued jobs, duplicate admission, bounded shutdown and restart interruption',async()=>{
    const f=await fixture();await f.worker.shutdown();const slow=await script(f.root,'slow-ffmpeg','exec sleep 60');
    const worker=new CompatibilityCopies(f.root,{acceptRequests:true,ffmpeg:slow});workers.push(worker);
    await worker.request(ids[0]!);await wait(worker,ids[0]!,s=>s?.phase==='encoding');
    const duplicate=await worker.request(ids[0]!);expect(duplicate.status).toBe('running');
    await Promise.all([worker.request(ids[1]!),worker.request(ids[2]!)]);await expect(worker.request(ids[3]!)).rejects.toMatchObject({status:429});
    const before=Date.now();await worker.shutdown();expect(Date.now()-before).toBeLessThan(3000);
    for(const id of ids.slice(0,3))expect(worker.status(id)!.status).toBe('interrupted');
    const journal=JSON.parse(await readFile(join(f.root,'compatibility-journal.json'),'utf8'));journal.jobs[0].status='running';await writeFile(join(f.root,'compatibility-journal.json'),JSON.stringify(journal));
    await mkdir(join(f.root,journal.jobs[0].temporary));await writeFile(join(f.root,journal.jobs[0].temporary,'owned.partial'),'temporary');
    const restart=new CompatibilityCopies(f.root,{acceptRequests:true});workers.push(restart);await restart.ready;expect(restart.status(ids[0]!)!.status).toBe('interrupted');await Bun.sleep(50);expect(restart.asset(ids[0]!)).toBeNull();
    expect((await readdir(join(f.root,'compatibility'))).some(n=>n.startsWith('.tmp-'))).toBe(false);
    await restart.request(ids[0]!);expect((await wait(restart,ids[0]!,s=>s?.status==='ready')).status).toBe('ready');expect(hash(await readFile(join(f.root,f.previews[0]!.output)))).toBe(hash(sourceBytes));
});
test('tool failure and timeouts stay failed; explicit retry after restart can prepare safely',async()=>{
    const f=await fixture({ffmpeg:'/nonexistent/ffmpeg'});await f.worker.request(ids[0]!);const failed=await wait(f.worker,ids[0]!,s=>s?.status==='failed');expect(failed.error).not.toContain(f.root);await f.worker.shutdown();
    const retry=new CompatibilityCopies(f.root,{acceptRequests:true});workers.push(retry);await retry.request(ids[0]!);await wait(retry,ids[0]!,s=>s?.status==='ready');await retry.shutdown();
    const slow=await script(f.root,'timeout-ffmpeg','exec sleep 60');const timed=new CompatibilityCopies(f.root,{acceptRequests:true,ffmpeg:slow,timeoutMs:200});workers.push(timed);await timed.request(ids[1]!);expect((await wait(timed,ids[1]!,s=>s?.status==='failed')).error).toContain('time limit');
});
test('tampered derived journal paths and symlinked derived directory fail closed',async()=>{
    const f=await fixture();await f.worker.shutdown();await writeFile(join(f.root,'compatibility-journal.json'),JSON.stringify({version:1,jobs:[{id:ids[0],attempt:'00000000-0000-0000-0000-000000000001',status:'running',output:'../original.mp4',temporary:'../files',createdAt:1,updatedAt:1}]}));
    const corrupt=new CompatibilityCopies(f.root,{acceptRequests:true});await expect(corrupt.ready).rejects.toThrow('journal');
    expect(hash(await readFile(join(f.root,f.previews[0]!.output)))).toBe(hash(sourceBytes));
    await rm(join(f.root,'compatibility'),{recursive:true});await symlink('/tmp',join(f.root,'compatibility'));
    const unsafe=new CompatibilityCopies(f.root,{acceptRequests:true});await expect(unsafe.ready).rejects.toThrow('Unsafe compatibility directory');
});
