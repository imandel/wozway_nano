import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, symlink, link } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LibraryAuth, RecordingLibrary } from './library';
import { fileResponse, safeFile } from './storage';
import { deviceRelease } from './device-releases';
import { validateCommand } from './validation';
const roots:string[]=[];
async function fixture(){const root=await mkdtemp(join(tmpdir(),'woz-library-'));roots.push(root);return root;}
afterEach(async()=>{await Promise.all(roots.splice(0).map(r=>rm(r,{recursive:true,force:true})));});
const request=(path='/api/library',init:RequestInit={})=>new Request('https://rig.test'+path,init);
const bearer={authorization:'Bearer secret'};
test('scoped cookie exchange requires Bearer and exact Origin, no query tokens; secure readonly HttpOnly cookie',async()=>{
    const auth=new LibraryAuth('secret');
    expect(auth.exchange(request('/api/library/playback-session',{method:'POST',headers:bearer})).status).toBe(403);
    expect(auth.exchange(request('/api/library/playback-session',{method:'POST',headers:{...bearer,origin:'https://evil.test'}})).status).toBe(403);
    expect(auth.exchange(request('/api/library/playback-session?key=secret',{method:'POST',headers:{origin:'https://rig.test'}})).status).toBe(401);
    const response=auth.exchange(request('/api/library/playback-session',{method:'POST',headers:{...bearer,origin:'https://rig.test'}}));
    const cookie=response.headers.get('set-cookie')!;expect(cookie).toContain('HttpOnly');expect(cookie).toContain('SameSite=Strict');expect(cookie).toContain('Secure');expect(cookie).toContain('Path=/api/library;');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(auth.allowed(request('/api/library',{headers:{cookie}}))).toBe(true);
    expect(auth.allowed(request('/api/library',{method:'POST',headers:{cookie}}))).toBe(false);
    expect(auth.allowed(request('/api/library',{headers:{cookie,origin:'https://evil.test'}}))).toBe(false);
    expect(auth.allowed(request('/api/library',{headers:{cookie,'sec-fetch-site':'cross-site'}}))).toBe(false);
    expect(auth.allowed(request('/api/library',{headers:{cookie,authorization:'Bearer wrong'}}))).toBe(false);
    expect(new LibraryAuth('rotated').allowed(request('/api/library',{headers:{cookie}}))).toBe(false);
    expect(auth.allowed(request('/api/library',{headers:{cookie:cookie.replace(/woz_library=./,'woz_library=x')}}))).toBe(false);
    expect(auth.exchange(request('/api/library/playback-session',{method:'DELETE',headers:{...bearer,origin:'https://rig.test'}})).headers.get('set-cookie')).toContain('Max-Age=0');
});
test('bounded streaming supports normal, open, suffix, HEAD ranges and rejects multiple/invalid/empty ranges',async()=>{
    const root=await fixture();await writeFile(join(root,'clip.mp4'),'0123456789');
    const read=(range?:string,method='GET')=>fileResponse(request('/api/library/id/files/video',{method,headers:range?{range}:undefined}),root,'clip.mp4','clip.mp4','video/mp4');
    let r=await read('bytes=2-5');expect(r.status).toBe(206);expect(r.headers.get('content-range')).toBe('bytes 2-5/10');expect(await r.text()).toBe('2345');
    expect(await (await read('bytes=-3')).text()).toBe('789');expect(await (await read('bytes=8-')).text()).toBe('89');
    r=await read('bytes=0-1','HEAD');expect(r.headers.get('content-length')).toBe('2');expect(await r.text()).toBe('');
    for(const range of ['bytes=999-','bytes=9-1','bytes=0-1,3-4','bytes=-0','bytes=-','invalid'])expect((await read(range)).status).toBe(416);
    expect(await (await read()).text()).toBe('0123456789');
    r=await fileResponse(request('/api/library/x/files/y?download=1'),root,'clip.mp4','x"\r\n.mp4','video/mp4');expect(r.headers.get('content-disposition')).toBe('attachment; filename="x___.mp4"');await r.body?.cancel();
});
test('all path components reject symlink/traversal/hardlink; regular files remain available',async()=>{
    const root=await fixture();await mkdir(join(root,'folder'));await writeFile(join(root,'folder','file'),'private');
    await symlink('/etc/passwd',join(root,'escape'));await symlink(join(root,'folder'),join(root,'alias'));await link(join(root,'folder','file'),join(root,'hardlink'));
    for(const path of ['../outside','escape','alias/file','hardlink','folder/file'])await expect(safeFile(root,path)).rejects.toThrow();
    await writeFile(join(root,'regular'),'safe');const {fd}=await safeFile(root,'regular');await fd.close();
});
test('library links existing session logs, never exposes roots; metadata export and sensor range/download authenticated',async()=>{
    const root=await fixture();await mkdir(join(root,'live_stream'));const log='session-one_events.jsonl';
    const header={type:'session_header',session_id:'session-one',stream_id:'live/stream',server_timestamp:123,created_at:'now'};
    await writeFile(join(root,'live_stream',log),JSON.stringify(header)+'\n');
    const library=new RecordingLibrary(root,join(root,'masters'),join(root,'previews'),null,'secret');
    expect((await library.handle(request())).status).toBe(401);expect((await library.handle(request('/api/library?key=secret'))).status).toBe(401);
    const listing:any=await (await library.handle(request('/api/library',{headers:bearer}))).json();expect(listing.items).toHaveLength(1);expect(JSON.stringify(listing)).not.toContain(root);
    const id=listing.items[0].id;const details:any=await (await library.handle(request(`/api/library/${id}`,{headers:bearer}))).json();
    expect(details.files[0].kind).toBe('sensor-log');expect(details.files[0].browserPlayable).toBe(false);expect(details.sessions[0].logUrl).toBe(details.files[0].url);
    expect(await (await library.handle(request(details.files[0].url,{headers:{...bearer,range:'bytes=0-0'}}))).text()).toBe('{');
    expect((await library.handle(request(details.metadataUrl,{headers:bearer}))).headers.get('content-disposition')).toContain('attachment');
});
test('device update endpoint serves only operator-staged release, fixed metadata and Bearer, never cookie/query auth',async()=>{
    const root=await fixture();await mkdir(join(root,'v2'));await writeFile(join(root,'v2','app.apk'),'apk');
    const manifest={releaseId:'v2',packageName:'com.wozway.app',versionCode:2,sizeBytes:3,sha256:'a'.repeat(64),url:'https://evil.test'};
    await writeFile(join(root,'v2','manifest.json'),JSON.stringify(manifest));
    expect((await deviceRelease(request('/api/device/releases/v2?key=secret'),root,'secret')).status).toBe(401);
    const r=await deviceRelease(request('/api/device/releases/v2',{headers:bearer}),root,'secret');const metadata:any=await r.json();expect(metadata.url).toBeUndefined();expect(metadata.versionCode).toBe(2);
    expect(await (await deviceRelease(request('/api/device/releases/v2/apk',{headers:bearer}),root,'secret')).text()).toBe('apk');
    await writeFile(join(root,'v2','manifest.json'),JSON.stringify({...manifest,sizeBytes:'3'}));expect((await deviceRelease(request('/api/device/releases/v2',{headers:bearer}),root,'secret')).status).toBe(409);
});
test('management command payloads bounded and exact parameters are forwarded only for proper actions',()=>{
    const cmd=(action:string,extra:any={})=>validateCommand({type:'command',action,...extra});
    for(const a of ['reboot_phone','collect_diagnostics'])expect(cmd(a)).toBe(true);
    expect(cmd('set_volume',{percent:0})).toBe(true);expect(cmd('set_volume',{percent:100})).toBe(true);
    for(const percent of [-1,101,2.5,'20'])expect(cmd('set_volume',{percent})).toBe(false);
    expect(cmd('update_app',{releaseId:'build-2'})).toBe(true);expect(cmd('update_app',{releaseId:'../../x'})).toBe(false);
    expect(cmd('reboot_phone',{percent:1})).toBe(false);expect(cmd('set_volume',{percent:1,releaseId:'x'})).toBe(false);
});

test('library exposes verified SD originals as downloads, links SD-only logs and retains complete previews when capture disabled',async()=>{
    const {createHash}=await import('node:crypto');const {MasterArchive}=await import('./masters');
    const root=await fixture(),masters=join(root,'masters'),previews=join(root,'previews');const archive=new MasterArchive(masters);
    const id='00000000-0000-0000-0000-000000000001',cameraPath='/DCIM/native.mp4';
    const hash=(s:string)=>createHash('sha256').update(s).digest('hex'),fileId=hash(cameraPath);
    const clock={phoneBeforeMs:1000,phoneAfterMs:1001,cameraMediaTime:'9007199254740993',cameraTimeUnit:'sdk-native'};
    const record={version:1,id,serial:'test-camera',streamId:'live/stream',profile:'8k30',phase:'finalized',files:[cameraPath],start:clock,stop:clock};
    await archive.note(record);
    const upload=(route:string,method:string,body:string,headers:Record<string,string>={})=>archive.handle(request(`/api/masters/${id}${route}`,{method,headers:{...bearer,...headers},body}),'secret');
    expect((await upload('','POST',JSON.stringify({record,files:[{id:fileId,path:cameraPath,size:6}]}))).status).toBe(201);
    expect((await upload(`/files/${fileId}`,'PUT','master',{'x-upload-offset':'0','x-chunk-sha256':hash('master')})).status).toBe(200);
    expect((await upload(`/files/${fileId}/complete`,'POST',JSON.stringify({sha256:hash('master')}))).status).toBe(200);
    await mkdir(join(root,'live_stream'));await writeFile(join(root,'live_stream','s_events.jsonl'),[
        {type:'session_header',session_id:'s',stream_id:'live/stream',server_timestamp:123},
        {type:'stream_lifecycle',master_recording_id:id,stream_start_time:1000},
    ].map(r=>JSON.stringify(r)).join('\n')+'\n');
    await mkdir(join(previews,'files'),{recursive:true});const previewId='preview-00000000-0000-0000-0000-000000000002';
    await writeFile(join(previews,'files',previewId+'.mp4'),'preview');
    await writeFile(join(previews,'journal.json'),JSON.stringify({version:1,previews:[{id:previewId,streamId:'live/stream',createdAt:123,status:'complete',output:`files/${previewId}.mp4`,masterRecordingId:id,sessionId:'s',streamStartTime:1000}]}));
    const library=new RecordingLibrary(root,masters,previews,null,'secret');
    const master:any=await (await library.handle(request(`/api/library/master-${id}`,{headers:bearer}))).json();
    const original=master.files.find((f:any)=>f.kind==='original');expect(original.browserPlayable).toBe(false);expect(original.projection).toBe('unknown');
    expect(master.sessions[0].streamStartTime).toBe(1000);expect(master.record.start.cameraMediaTime).toBe('9007199254740993');
    expect(await (await library.handle(request(original.downloadUrl,{headers:bearer}))).text()).toBe('master');
    const preview:any=await (await library.handle(request(`/api/library/${previewId}`,{headers:bearer}))).json();
    expect(preview.files[0].browserPlayable).toBe(true);expect(preview.files[0].projection).toBe('dual-fisheye');expect(preview.files[0].kind).toBe('preview');
    expect(await (await library.handle(request(preview.files[0].url,{headers:{...bearer,range:'bytes=0-2'}}))).text()).toBe('pre');
});

test('saved preview detail and metadata retain exact SDK provenance even with capture disabled',async()=>{
    const root=await fixture(),previews=join(root,'previews'),id='preview-00000000-0000-0000-0000-000000000003';
    await mkdir(previews);
    const previewProjection={version:1,videoTrackId:'TR_one',streamStartTime:1000,changed:false,calibration:{offsetV1:'synthetic',offsetV3:'opaque_3',cropOffsetX:12,previewWidth:1920}};
    const item={id,streamId:'live/stream',createdAt:123,status:'failed',output:`files/${id}.mp4`,videoTrackId:'TR_one',streamStartTime:1000,previewProjection};
    await writeFile(join(previews,'journal.json'),JSON.stringify({version:1,previews:[item]}));
    const library=new RecordingLibrary(root,join(root,'masters'),previews,null,'secret');
    for(const suffix of ['', '/metadata']){
        const response=await library.handle(request(`/api/library/${id}${suffix}`,{headers:bearer}));expect(response.status).toBe(200);
        const detail:any=await response.json();expect(detail.previewProjection).toEqual(previewProjection);expect(detail.videoTrackId).toBe('TR_one');expect(detail.output).toBeUndefined();
    }
});
