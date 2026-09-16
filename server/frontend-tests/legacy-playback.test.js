import { expect, test } from 'bun:test';
import JSZip from 'jszip';
import { legacySessionURL, legacyVideoSpans, boundedResponseJSON, validateLegacySession, OFFLINE_LIMITS, readZipEntry, zipJSON, validateOfflineZip } from '../frontend/legacy-playback-data.js';
import { PlaybackController } from '../frontend/playback-sync.js';
const start=1700000000000;
const session={startTimestamp:start,endTimestamp:start+10000,gpsTrail:[],imuSamples:[],speechEvents:[]};

test('legacy online media uses only returned opaque library URLs, never reconstructed static paths',()=>{
    const url='/api/library/legacy/sessions/session-test/files/'+'a'.repeat(64);
    expect(legacySessionURL('session-test')).toBe('/api/library/legacy/sessions/session-test');
    const spans=legacyVideoSpans({videoTimespans:[{startServerTs:start,endServerTs:start+1000,durationSec:1,url}]},'https://rig.invalid');
    expect(spans[0].url).toBe(url);
    for(const id of ['..','a/b','x?key=secret',''])expect(()=>legacySessionURL(id)).toThrow();
    for(const bad of ['/recordings/segment.mp4',url+'?key=secret','https://elsewhere.invalid'+url,'/api/library/another/file'])expect(()=>legacyVideoSpans({videoTimespans:[{...spans[0],url:bad}]},'https://rig.invalid')).toThrow();
    expect(()=>legacyVideoSpans({videoSegments:[]},'https://rig.invalid')).toThrow('authenticated legacy media');
});
test('legacy unknown timing does not invent zero/time alignment',()=>{
    expect(legacyVideoSpans({videoTimespans:[{startServerTs:null,endServerTs:null,durationSec:1,url:'/unused',timingSource:'unknown'}]},'https://rig.invalid')).toEqual([]);
    expect(()=>legacyVideoSpans({videoTimespans:[{startServerTs:0,endServerTs:1000,durationSec:1,url:'/unused'}]},'https://rig.invalid')).toThrow('timeline');
    expect(validateLegacySession(session)).toBe(session);expect(()=>validateLegacySession({...session,speechEvents:[{ts:start,text:'hello'}]})).toThrow();
});
test('legacy JSON metadata enforces authorization/size/abort bounds without a video blob',async()=>{
    expect(await boundedResponseJSON(new Response(JSON.stringify(session)))).toEqual(session);
    await expect(boundedResponseJSON(new Response('{}',{status:401}))).rejects.toThrow('Authorization');
    await expect(boundedResponseJSON(new Response('bad-json'))).rejects.toThrow('Invalid');
    let cancelled=false;const stream=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('x'.repeat(100)));},cancel(){cancelled=true;}});
    await expect(boundedResponseJSON(new Response(stream),undefined,50)).rejects.toThrow('limit');expect(cancelled).toBe(true);
    const abort=new AbortController();abort.abort();await expect(boundedResponseJSON(new Response('{}'),abort.signal)).rejects.toThrow('Cancelled');
});
test('offline ZIP import preserves metadata/local media, bounds real decompressed output, and can abort',async()=>{
    const zip=new JSZip();zip.file('manifest.json',JSON.stringify({videos:[]}));zip.file('session.json',JSON.stringify(session));zip.file('small.mp4',new Uint8Array([1,2,3]));zip.file('oversized.mp4','x'.repeat(100000));
    const encoded=await zip.generateAsync({type:'uint8array',compression:'DEFLATE'});
    await validateOfflineZip(new Blob([encoded]));
    const loaded=await JSZip.loadAsync(encoded);
    expect(await zipJSON(loaded.file('session.json'))).toEqual(session);
    expect((await readZipEntry(loaded.file('small.mp4'),10)).size).toBe(3);
    await expect(readZipEntry(loaded.file('oversized.mp4'),100)).rejects.toThrow('bounded import limit');
    const controller=new AbortController();controller.abort();await expect(readZipEntry(loaded.file('small.mp4'),10,controller.signal)).rejects.toThrow('Cancelled');
    await expect(readZipEntry(null,10)).rejects.toThrow('missing');
    await expect(validateOfflineZip({size:OFFLINE_LIMITS.zipBytes+1})).rejects.toThrow('128 MiB');
    await expect(validateOfflineZip(new Blob(['not a zip']))).rejects.toThrow('directory');
});
test('offline ZIP rejects excessive directory entries before JSZip expansion',async()=>{
    const zip=new JSZip();for(let i=0;i<=OFFLINE_LIMITS.entries;i++)zip.file(`entry_${i}`,'');
    await expect(validateOfflineZip(new Blob([await zip.generateAsync({type:'uint8array'})]))).rejects.toThrow('too many entries');
});
test('controller unload cancels pending loads, clears decoder source and cannot resume stale playback',async()=>{
    const video=Object.assign(new EventTarget(),{paused:true,currentTime:0,src:'',playCount:0,pause(){this.paused=true;},removeAttribute(name){if(name==='src')this.src='';},load(){},play(){this.playCount++;this.paused=false;return Promise.resolve();}});
    const controller=new PlaybackController();controller.setVideoElement(video);
    controller.loadSession(session,[{startServerTs:start,endServerTs:start+10000,url:'/api/library/legacy/sessions/test/files/hash'}]);
    // Force the new-file async path, then unload while loadeddata is pending.
    controller._currentVideoSpan=null;controller.play();expect(controller._pendingWaits.size).toBe(1);
    controller.unload();video.dispatchEvent(new Event('loadeddata'));await Promise.resolve();await Promise.resolve();
    expect(controller._pendingWaits.size).toBe(0);expect(video.src).toBe('');expect(video.playCount).toBe(0);expect(controller.session).toBeNull();expect(controller.isPlaying).toBe(false);
});
test('legacy page keeps offline import while all online routes are Bearer/library-scoped',async()=>{
    const source=await Bun.file(new URL('../frontend/playback.js',import.meta.url)).text();
    expect(source).not.toContain("fetch('/api/sessions'");expect(source).not.toContain('`/api/sessions/');expect(source).not.toContain('`/recordings/');expect(source).not.toContain('probeVideoUrls');
    expect(source).toContain('Authorization:`Bearer ${operation.key}`');expect(source).toContain("'/api/library/legacy/sessions'");
    expect(source).toContain('legacyVideoSpans(sessionData)');expect(source).toContain("legacySessionURL(sessionId)+'/bundle'");
    expect(source).toContain('JSZip.loadAsync(file)');expect(source).toContain('validateOfflineZip(file)');expect(source).toContain('URL.revokeObjectURL');
});
