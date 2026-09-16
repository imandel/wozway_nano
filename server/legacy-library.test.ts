import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LegacyLibrary } from './legacy-library';
import { LibraryAuth } from './library';
const roots:string[]=[];
afterEach(async()=>{await Promise.all(roots.splice(0).map(r=>rm(r,{recursive:true,force:true})));});
const req=(path:string,headers:Record<string,string>={},method='GET')=>new Request('https://rig.test'+path,{headers,method});
async function fixture(){
    const root=await mkdtemp(join(tmpdir(),'woz-legacy-'));roots.push(root);const original=join(root,'clip_1800000000_123000.mp4');await writeFile(original,'0123456789');
    const log=join(root,'session_events.jsonl');await writeFile(log,'original event log\n');
    const data={header:{sessionId:'session',streamId:'live/stream',createdAt:'now'},gpsTrail:[{lat:1,lng:2}],speechEvents:[{text:'retained'}],videoSegments:[{event:'complete',segmentPath:original,duration:1}]};
    const auth=new LibraryAuth('secret');const library=new LegacyLibrary(root,auth,async()=>[{id:'session'}],async id=>id==='session'?data:null,async()=>[{file:'session_events.jsonl',path:log}]);
    const cookie=auth.exchange(req('/api/library/playback-session',{authorization:'Bearer secret',origin:'https://rig.test'},'POST')).headers.get('set-cookie')!;
    return{root,original,log,data,library,cookie};
}
test('legacy list/detail/video range/bundle are read-cookie scoped, retaining timelines and original bundle',async()=>{
    const f=await fixture(),base='/api/library/legacy/sessions';
    expect((await f.library.handle(req(base))).status).toBe(401);expect((await f.library.handle(req(base+'?key=secret'))).status).toBe(401);
    expect((await f.library.handle(req(base,{cookie:f.cookie},'POST'))).status).toBe(401);
    expect(await (await f.library.handle(req(base,{cookie:f.cookie}))).json()).toEqual([{id:'session'}]);
    const detail:any=await (await f.library.handle(req(base+'/session',{cookie:f.cookie}))).json();expect(detail.gpsTrail).toEqual(f.data.gpsTrail);expect(detail.speechEvents).toEqual(f.data.speechEvents);
    expect(detail.videoTimespans[0].startServerTs).toBe(1800000000123);expect(detail.videoTimespans[0].endServerTs).toBe(1800000001123);
    const path=detail.videoTimespans[0].url;expect(path).toMatch(/\/files\/[a-f0-9]{64}$/);
    expect((await f.library.handle(req(path))).status).toBe(401);
    const part=await f.library.handle(req(path,{cookie:f.cookie,range:'bytes=2-5'}));expect(part.status).toBe(206);expect(await part.text()).toBe('2345');
    const head=await f.library.handle(req(path,{authorization:'Bearer secret'},'HEAD'));expect(head.headers.get('content-length')).toBe('10');
    const bundle=await f.library.handle(req(detail.bundleUrl,{cookie:f.cookie}));expect(bundle.status).toBe(200);expect(bundle.headers.get('content-type')).toBe('application/zip');expect(new Uint8Array(await bundle.arrayBuffer()).slice(0,2)).toEqual(new Uint8Array([80,75]));
    expect((await f.library.handle(req(path,{cookie:f.cookie,origin:'https://evil.test'}))).status).toBe(401);
});
test('legacy arbitrary paths, symlink derivatives and unknown asset IDs are rejected',async()=>{
    const f=await fixture(),base='/api/library/legacy/sessions/session';
    expect((await f.library.handle(req(base+'/files/arbitrary',{cookie:f.cookie}))).status).toBe(404);
    f.data.videoSegments[0]!.segmentPath='/etc/passwd.mp4';expect((await f.library.handle(req(base,{cookie:f.cookie}))).status).toBe(404);
    f.data.videoSegments[0]!.segmentPath=f.original;await symlink('/etc/passwd',f.original.replace('.mp4','_faststart.mp4'));
    expect((await f.library.handle(req(base,{cookie:f.cookie}))).status).toBe(409);
    expect((await f.library.handle(req('/api/library/legacy/sessions/%2e%2e%2ffiles',{cookie:f.cookie}))).status).toBe(400);
});
