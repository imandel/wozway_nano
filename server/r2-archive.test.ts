import { test, expect, afterEach } from 'bun:test';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import worker, { safeKey, byteRange } from './r2-worker/worker.js';
import { R2Archive } from './r2-archive';
import { MasterArchive } from './masters';
import { RecordingLibrary } from './library';
const roots:string[]=[];afterEach(async()=>{for(const p of roots.splice(0))await rm(p,{recursive:true,force:true});});
const sha=(b:any)=>createHash('sha256').update(b).digest('hex');
function bucket() {
 const objects=new Map<string,any>(),uploads=new Map<string,any>();
 const api={objects,head:async(k:string)=>objects.get(k)??null,
 get:async(k:string,o:any)=>{const x=objects.get(k);return x&&{...x,body:new Blob([x.bytes.subarray(o.range.offset,o.range.offset+o.range.length)]).stream()};},
 createMultipartUpload:async(k:string,meta:any)=>{const uploadId=crypto.randomUUID();uploads.set(uploadId,{key:k,meta,parts:new Map()});return {uploadId};},
 resumeMultipartUpload:(k:string,id:string)=>({uploadPart:async(n:number,b:Uint8Array)=>{const u=uploads.get(id);if(!u||u.key!==k)throw Error();u.parts.set(n,b);return {partNumber:n,etag:sha(b)};},
 complete:async(parts:any[])=>{const u=uploads.get(id);const bytes=Buffer.concat(parts.map(p=>u.parts.get(p.partNumber)));const x={...u.meta,bytes,size:bytes.length,etag:sha(bytes),httpEtag:`"${sha(bytes)}"`};objects.set(k,x);uploads.delete(id);return {size:x.size,etag:x.etag};},abort:async()=>{uploads.delete(id);}})};return api;
}
const env=(b:any)=>({RECORDINGS:b,ARCHIVE_TOKEN:'internal-writer',RIG_KEY:'rig-reader'});
const call=(b:any,path:string,method='GET',key='rig-reader',body?:any,headers:any={})=>worker.fetch(new Request(`https://archive.example${path}`,{method,headers:{Authorization:`Bearer ${key}`,...headers},body}),env(b));
test('private gateway rejects query keys, wrong keys and reader writes; path scope is fixed',async()=>{
 const b=bucket();expect((await call(b,'/v1/objects/wozway%2Fpreviews%2Fx.mp4?key=rig-reader','GET','wrong')).status).toBe(401);
 expect((await call(b,'/v1/uploads/wozway%2Fpreviews%2Fx.mp4','POST')).status).toBe(401);
 expect(safeKey('wozway/previews/../secret')).toBe(false);expect(safeKey('parking/foo.mp4')).toBe(false);
 expect(safeKey('wozway/previews/a.mp4')).toBe(true);
});
test('single ranges, suffixes and invalid ranges are precise',()=>{
 expect(byteRange('bytes=2-4',10)).toEqual({offset:2,length:3,partial:true});expect(byteRange('bytes=-3',10)?.offset).toBe(7);
 for(const v of ['bytes=10-','bytes=-0','bytes=0-1,4-5','bytes=5-2'])expect(byteRange(v,10)).toBeNull();
});
test('worker refuses damaged upload parts before storage',async()=>{
 const b=bucket(),key=encodeURIComponent('wozway/previews/test.mp4');const begin=await call(b,`/v1/uploads/${key}`,'POST','internal-writer',JSON.stringify({size:3,sha256:sha('abc'),contentType:'video/mp4'}));
 const v:any=await begin.json();expect(begin.status).toBe(201);
 expect((await call(b,`/v1/uploads/${key}?uploadId=${v.uploadId}&partNumber=1`,'PUT','internal-writer','bad',{'X-Chunk-SHA256':sha('abc')})).status).toBe(422);
 expect(b.objects.size).toBe(0);
});
test('resumable multipart verifies R2 and serves authenticated ranges without exposing its token',async()=>{
 const root=await mkdtemp(join(tmpdir(),'r2-test-'));roots.push(root);const bytes=Buffer.alloc(8*1024**2+12,71);await writeFile(join(root,'clip.mp4'),bytes);
 const b=bucket();let failed=false;
 const transport:any=async(url:string,init:any)=>{if(url.includes('partNumber=2')&&!failed){failed=true;return new Response(null,{status:503});}return worker.fetch(new Request(url,init),env(b));};
 const r2=new R2Archive('https://archive.example','internal-writer',join(root,'state'),transport),key='wozway/previews/test.mp4';
 await expect(r2.upload(root,'clip.mp4',key,'video/mp4')).rejects.toThrow('progress retained');expect(b.objects.size).toBe(0);
 const restored=new R2Archive('https://archive.example','internal-writer',join(root,'state'),transport);
 const ref=await restored.upload(root,'clip.mp4',key,'video/mp4');expect(ref.sha256).toBe(sha(bytes));expect(await restored.reference(key)).toEqual(ref);
 const req=new Request('https://rig.example/api/library/x/files/video',{headers:{Range:'bytes=2-6'}});const response=await restored.response(req,ref,'clip.mp4');expect(response.status).toBe(206);expect(response.headers.get('content-range')).toBe(`bytes 2-6/${bytes.length}`);expect(await response.text()).toBe('GGGGG');expect(response.headers.has('authorization')).toBe(false);
 expect((await call(b,`/v1/objects/${encodeURIComponent(key)}`,'HEAD')).headers.get('content-length')).toBe(String(bytes.length));
 expect((await call(b,`/v1/objects/${encodeURIComponent(key)}`,'GET','wrong')).status).toBe(401);
});
test('master completion waits for remote verification, removes only staging, library remains rig-key protected',async()=>{
 const root=await mkdtemp(join(tmpdir(),'r2-master-'));roots.push(root);const b=bucket();let offline=true;
 const transport:any=(url:string,init:any)=>offline?Promise.resolve(new Response(null,{status:503})):worker.fetch(new Request(url,init),env(b));
 const r2=new R2Archive('https://archive.example','internal-writer',join(root,'r2'),transport),dir=join(root,'masters'),archive=new MasterArchive(dir,r2);
 const id='00000000-0000-0000-0000-000000000001',path='/DCIM/test.insv',fileId=sha(path),bytes=Buffer.from('camera-original'),clock={phoneBeforeMs:1000,phoneAfterMs:1001,cameraMediaTime:'123',cameraTimeUnit:'sdk-native'};
 const record={version:1,id,serial:'testcamera',streamId:'live/rig',profile:'8k30',phase:'finalized',files:[path],start:clock,stop:clock};
 const req=(tail:string,method:string,body:any,headers:any={})=>new Request(`https://rig.example/api/masters/${id}${tail}`,{method,body,headers:{Authorization:'Bearer rig-reader',...headers}});
 expect((await archive.handle(req('','POST',JSON.stringify({record,files:[{id:fileId,path,size:bytes.length}]})),'rig-reader')).status).toBe(201);
 await archive.handle(req(`/files/${fileId}`,'PUT',bytes,{'X-Upload-Offset':'0','X-Chunk-SHA256':sha(bytes)}),'rig-reader');
 const finish=()=>archive.handle(req(`/files/${fileId}/complete`,'POST',JSON.stringify({sha256:sha(bytes)})),'rig-reader');
 expect((await finish()).status).toBe(502);let state=JSON.parse(await readFile(join(dir,id,'manifest.json'),'utf8'));expect(state.complete).toBe(false);
 expect(await readFile(join(dir,id,`${fileId}-test.insv`))).toEqual(bytes);
 offline=false;expect((await finish()).status).toBe(200);state=JSON.parse(await readFile(join(dir,id,'manifest.json'),'utf8'));expect(state.complete).toBe(true);expect(b.objects.size).toBe(2);
 await expect(readFile(join(dir,id,`${fileId}-test.insv`))).rejects.toThrow();
 const library=new RecordingLibrary(join(root,'logs'),dir,join(root,'previews'),null,'rig-reader','https://rig.example',undefined,r2);
 const url=`https://rig.example/api/library/master-${id}/files/${fileId}`;
 expect((await library.handle(new Request(url))).status).toBe(401);
 const response=await library.handle(new Request(url,{headers:{Authorization:'Bearer rig-reader',Range:'bytes=0-5'}}));expect(response.status).toBe(206);expect(await response.text()).toBe('camera');
});
test('the phone is told only a clean HTTPS gateway origin', async () => {
    const { archiveConfigMessage } = await import('./r2-archive');
    expect(archiveConfigMessage({ R2_ARCHIVE_URL: 'https://wozway-recordings.example.workers.dev' })).toEqual({ type: 'archive_config', url: 'https://wozway-recordings.example.workers.dev' });
    for (const bad of [undefined, 'http://plain.example', 'https://user:pw@x.example', 'https://x.example/path', 'not a url'])
        expect(archiveConfigMessage({ R2_ARCHIVE_URL: bad })).toBeNull();
});
