import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { AccessToken, WebhookReceiver, EgressStatus, TrackType, TrackSource } from 'livekit-server-sdk';
import { PreviewCapture, type EgressServices } from './egress';
const roots:string[]=[];
afterEach(async()=>{await Promise.all(roots.splice(0).map(r=>rm(r,{recursive:true,force:true})));});
async function fixture(max=512) {
    const root=await mkdtemp(join(tmpdir(),'woz-egress-')); roots.push(root);
    const room={name:'live/stream',sid:'RM_one'};
    const phone={identity:'phone',sid:'PA_one',tracks:[
        {sid:'TR_video',type:TrackType.VIDEO,source:TrackSource.CAMERA,mimeType:'video/H264',width:1280,height:640},
        {sid:'TR_audio',type:TrackType.AUDIO,source:TrackSource.MICROPHONE,mimeType:'audio/opus'},
    ]};
    let starts=0,stops=0,throwStart=false;
    const infos:any[]=[];
    const services:EgressServices={rooms:async()=>[room],participants:async()=>[phone,{identity:'wizard',tracks:[{sid:'wizard-audio'}]}],
        list:async()=>infos,
        start:async(p,path)=>{starts++;const i={egressId:`EG_${starts}`,roomName:p.streamId,status:EgressStatus.EGRESS_ACTIVE,startedAt:1000000000n,
            request:{case:'trackComposite',value:{audioTrackId:p.audioTrackId,videoTrackId:p.videoTrackId,fileOutputs:[{filepath:path}]}},fileResults:[]};infos.push(i);
            if(throwStart)throw Error('RPC lost after acceptance');return i;},
        stop:async(id)=>{stops++;const i=infos.find(i=>i.egressId===id);i.status=EgressStatus.EGRESS_COMPLETE;return i;}};
    const changes:any[]=[];
    const capture=new PreviewCapture(root,root,services,async p=>{changes.push(p);},max);await capture.ready;
    return {root,capture,services,room,phone,infos,changes,starts:()=>starts,stops:()=>stops,failStart:()=>{throwStart=true;}};
}
test('verified room+phone track snapshot auto-creates, pins exact phone tracks and survives duplicates/restart',async()=>{
    const f=await fixture();await f.capture.bind('live/stream',{sessionId:'session-one',masterRecordingId:'master-one',streamStartTime:123});
    await f.capture.reconcile();await f.capture.reconcile();expect(f.starts()).toBe(1);
    const p=f.capture.list()[0]!;expect(p.videoTrackId).toBe('TR_video');expect(p.audioTrackId).toBe('TR_audio');expect(p.width/p.height).toBe(2);expect(p.status).toBe('active');
    const restart=new PreviewCapture(f.root,f.root,f.services);await restart.reconcile();expect(f.starts()).toBe(1);
    expect(restart.list()[0]!.sessionId).toBe('session-one');expect(restart.bindings()['live/stream']!.streamStartTime).toBe(123);
});
test('SDK reconnection with unchanged SIDs does not stop; track replacement starts a new preview under same SD master',async()=>{
    const f=await fixture();await f.capture.bind('live/stream',{sessionId:'session-one',masterRecordingId:'master-one'});
    await f.capture.reconcile();await f.capture.reconcile();expect(f.stops()).toBe(0);
    const old=f.capture.list()[0]!;await writeFile(join(f.root,old.output),'final preview');
    f.phone.tracks[0]!.sid='TR_video2';await f.capture.reconcile();expect(f.starts()).toBe(2);expect(f.stops()).toBe(1);
    expect(f.capture.list().map(p=>p.masterRecordingId)).toEqual(['master-one','master-one']);expect(f.capture.list()[0]!.status).toBe('complete');
});
test('ambiguous start is durably recorded and recovered by exact output path without duplicate start',async()=>{
    const f=await fixture();f.failStart();await f.capture.reconcile();expect(f.capture.list()[0]!.status).toBe('uncertain');
    const restart=new PreviewCapture(f.root,f.root,f.services);await restart.reconcile();expect(restart.list()[0]!.status).toBe('active');expect(f.starts()).toBe(1);
});
test('missing accepted job is not blindly retried and explicit stop tombstone survives restart',async()=>{
    const f=await fixture();await f.capture.bind('live/stream',{sessionId:'s',streamStartTime:123});f.failStart();await f.capture.reconcile();f.infos.splice(0);
    const restart=new PreviewCapture(f.root,f.root,f.services);await restart.reconcile();expect(f.starts()).toBe(1);
    await restart.stop('live/stream');
    await restart.bind('live/stream',{sessionId:'new-backend-session',streamStartTime:123});
    expect(restart.bindings()['live/stream']!.stopped).toBe(true);
    f.phone.tracks[0]!.sid='TR_replacement';await restart.reconcile();expect(f.starts()).toBe(1);
});
test('no wizard mic fallback, incompatible geometry/codec failures exposed, bounded journal refuses extra intent',async()=>{
    const f=await fixture(1);const mic=f.phone.tracks.pop()!;await f.capture.reconcile();expect(f.starts()).toBe(0);
    f.phone.tracks.push(mic);f.phone.tracks[0]!.height=720;await f.capture.reconcile();expect(f.capture.list()[0]!.status).toBe('failed');expect(f.starts()).toBe(0);
    f.phone.tracks[0]!.height=640;f.phone.tracks[0]!.sid='TR_v2';await expect(f.capture.reconcile()).rejects.toThrow('capacity');expect(f.capture.error).toContain('capacity');
});
test('official webhook verification, body digest, idempotency, terminal monotonicity and ignored external result paths',async()=>{
    const f=await fixture();await f.capture.reconcile();const p=f.capture.list()[0]!;
    const receiver=new WebhookReceiver('key','secret');
    const request=async(body:any,signBody?:string)=>{
        const raw=JSON.stringify(body);const token=new AccessToken('key','secret',{ttl:60});token.sha256=createHash('sha256').update(signBody??raw).digest('base64');
        return new Request('https://rig/hooks/livekit',{method:'POST',headers:{authorization:await token.toJwt()},body:raw});};
    const event={id:'event-one',event:'egress_ended',egressInfo:{egressId:p.egressId,roomName:p.streamId,status:'EGRESS_COMPLETE',fileResults:[{filename:'/etc/passwd',location:'https://evil/file',size:'999'}]}};
    await expect(f.capture.webhook(await request(event,'tampered'),receiver)).rejects.toThrow('Invalid LiveKit webhook');
    await f.capture.webhook(await request(event),receiver);expect(f.capture.list()[0]!.status).toBe('failed');expect(f.capture.list()[0]!.error).toContain('local output');
    await f.capture.webhook(await request(event),receiver);expect(f.starts()).toBe(1);
    expect(JSON.parse(await readFile(join(f.root,'journal.json'),'utf8')).seen).toEqual(['event-one']);
    await f.capture.webhook(await request({...event,id:'late-active',egressInfo:{...event.egressInfo,status:'EGRESS_ACTIVE'}}),receiver);expect(f.capture.list()[0]!.status).toBe('failed');
});
test('unsafe output symlink is never treated as successful Egress',async()=>{
    const f=await fixture();await f.capture.reconcile();const p=f.capture.list()[0]!;
    await symlink('/etc/passwd',join(f.root,p.output));f.infos[0].status=EgressStatus.EGRESS_COMPLETE;
    await f.capture.reconcile();expect(f.capture.list()[0]!.status).toBe('failed');
});
test('journal corruption fails closed instead of silently starting an unowned job',async()=>{
    const f=await fixture();await writeFile(join(f.root,'journal.json'),'broken');
    const restart=new PreviewCapture(f.root,f.root,f.services);await expect(restart.ready).rejects.toThrow();expect(f.starts()).toBe(0);
});

test('official SDK request uses track-composite with explicit packed geometry H264/AAC and no room/browser layout',async()=>{
    const {sdkEgress}=await import('./egress');let payload:any;let auth:string|null=null;
    const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:async req=>{
        payload=await req.json();auth=req.headers.get('authorization');expect(new URL(req.url).pathname).toBe('/twirp/livekit.Egress/StartTrackCompositeEgress');
        return Response.json({egressId:'EG_sdk',roomName:'live/stream',status:'EGRESS_STARTING'});
    }});
    try {
        const f=await fixture();await f.capture.reconcile();const p=f.capture.list()[0]!;
        await sdkEgress({url:'ws://unused',apiKey:'key',apiSecret:'secret'},`http://127.0.0.1:${server.port}`).start(p,'/out/'+p.output);
        expect(auth).toMatch(/^Bearer /);expect(payload.roomName).toBe('live/stream');expect(payload.videoTrackId).toBe('TR_video');expect(payload.audioTrackId).toBe('TR_audio');
        expect(payload.advanced).toMatchObject({width:1280,height:640,framerate:30,audioFrequency:48000,audioCodec:'AAC'});
        expect(payload.advanced.videoCodec).toBe('H264_BASELINE');
        expect(payload.fileOutputs).toHaveLength(1);
        expect(payload.fileOutputs[0]).toMatchObject({fileType:'MP4',filepath:'/out/'+p.output,disableManifest:true});
        expect(p.output.endsWith('.mp4')).toBe(true);
        expect(payload.layout).toBeUndefined();expect(payload.customBaseUrl).toBeUndefined();
    } finally {await server.stop(true);}
});

test('a failed journal write cannot prevent stopping an identified optional recorder',async()=>{
    const f=await fixture();await f.capture.reconcile();
    // Inject the same persistence failure ENOSPC produces, without filling the test machine's disk.
    (f.capture as any).save=async()=>{throw Error('ENOSPC');};
    await expect(f.capture.stop('live/stream')).rejects.toThrow('ENOSPC');
    expect(f.stops()).toBe(1);
});

test('preview optics bind only to the exact track, survive restart and remain immutable after completion',async()=>{
    const f=await fixture();
    const projection={version:1 as const,videoTrackId:'TR_video',streamStartTime:123,calibration:{offsetV1:'synthetic',srcWidth:1000},changed:false};
    await f.capture.bind('live/stream',{sessionId:'session-one',streamStartTime:123,previewProjection:projection});
    await f.capture.reconcile();let p=f.capture.list()[0]!;expect(p.previewProjection).toEqual(projection);
    const restart=new PreviewCapture(f.root,f.root,f.services);await restart.ready;expect(restart.list()[0]!.previewProjection).toEqual(projection);
    // Missing metadata from a starting replacement cannot erase the previous file's provenance.
    await restart.bind('live/stream',{sessionId:'session-one',previewProjection:null});
    expect(restart.list()[0]!.previewProjection).toEqual(projection);
    // A different track's metadata must neither contaminate the old preview nor leak onto a third track.
    await restart.bind('live/stream',{sessionId:'session-one',streamStartTime:456,previewProjection:{...projection,videoTrackId:'TR_video2',streamStartTime:456}});
    expect(restart.list()[0]!.previewProjection).toEqual(projection);
    await writeFile(join(f.root,p.output),'final');f.phone.tracks[0]!.sid='TR_video3';await restart.reconcile();
    expect(restart.list()[1]!.previewProjection).toBeUndefined();
    const late={...projection,videoTrackId:'TR_video3',streamStartTime:789};
    await restart.bind('live/stream',{sessionId:'session-one',previewProjection:late});
    expect(restart.list()[1]!.previewProjection).toEqual(late);expect(restart.list()[1]!.streamStartTime).toBe(789);
    await restart.bind('live/stream',{sessionId:'session-one',previewProjection:{...late,calibration:{...late.calibration,srcWidth:2000}}});
    expect(restart.list()[1]!.previewProjection?.changed).toBe(true);
    await restart.bind('live/stream',{sessionId:'session-one',previewProjection:late});expect(restart.list()[1]!.previewProjection?.changed).toBe(true);
    expect(restart.list()[0]!.previewProjection).toEqual(projection);
    const restored=new PreviewCapture(f.root,f.root,f.services);await restored.ready;expect(restored.list()[1]!.previewProjection?.changed).toBe(true);
});
