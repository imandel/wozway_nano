import { expect, test } from 'bun:test';
import { supportsPreview, previewCodecType, pollPreviewCompatibility } from '../frontend/recordings.js';
const mp4={kind:'preview',name:'preview.mp4',mime:'video/mp4',browserPlayable:true};
const webm={...mp4,name:'compatible.webm',mime:'video/webm'};
test('capability gate probes both video and audio codecs, without blocking original downloads',()=>{
    const queried=[],probe={canPlayType:mime=>{queried.push(mime);return mime.includes('webm')?'probably':'';}};
    expect(supportsPreview(mp4,probe)).toBe(false);expect(supportsPreview(webm,probe)).toBe(true);
    expect(queried[0]).toContain('avc1.42E01F');expect(queried[0]).toContain('mp4a.40.2');expect(queried[1]).toContain('vp8, opus');
    expect(supportsPreview({...mp4,name:'master.insv'},{canPlayType:()=> 'probably'})).toBe(false);
    expect(previewCodecType({...mp4,mime:'video/other'})).toBe('video/other');
});
test('compatibility polling terminates at ready and exposes updates, never creates a job',async()=>{
    const updates=[],controller=new AbortController();let calls=0;
    const result=await pollPreviewCompatibility(async()=>({compatibility:{status:++calls===1?'running':'ready'}}),{signal:controller.signal,onUpdate:r=>updates.push(r.compatibility.status),wait:async()=>{}});
    expect(result).toBe('ready');expect(calls).toBe(2);expect(updates).toEqual(['running','ready']);
});
test('pending status polling is bounded by both count and two-minute deadline',async()=>{
    let at=0,calls=0;const controller=new AbortController();
    const load=async()=>{calls++;return {compatibility:{status:'running'}};};
    expect(await pollPreviewCompatibility(load,{signal:controller.signal,onUpdate(){},now:()=>at,wait:async ms=>{at+=ms;}})).toBe('paused');
    expect(at).toBe(120000);expect(calls).toBeLessThanOrEqual(24);
    calls=0;expect(await pollPreviewCompatibility(load,{signal:controller.signal,onUpdate(){},maxPolls:3,wait:async()=>{}})).toBe('paused');expect(calls).toBe(3);
});
test('failed/interrupted/unknown states stop automatically; retry is not a polling action',async()=>{
    for(const state of ['failed','interrupted',null]) {
        let calls=0;const controller=new AbortController();
        const result=await pollPreviewCompatibility(async()=>{calls++;return {compatibility:state?{status:state}:null};},{signal:controller.signal,onUpdate(){},wait:async()=>{}});
        expect(result).toBe(state||'unknown');expect(calls).toBe(1);
    }
});
test('selection/disposal abort prevents callbacks even if in-flight detail completes',async()=>{
    const controller=new AbortController();let updates=0,resolve;
    const pending=pollPreviewCompatibility(()=>new Promise(r=>{resolve=r;}),{signal:controller.signal,onUpdate(){updates++;},wait:async()=>{}});
    await Promise.resolve();await Promise.resolve();controller.abort();resolve({compatibility:{status:'ready'}});
    await expect(pending).rejects.toThrow('Cancelled');expect(updates).toBe(0);
    await expect(pollPreviewCompatibility(async()=>({}),{signal:controller.signal,onUpdate(){}})).rejects.toThrow('Cancelled');
});
test('UI compatibility path is explicit Bearer POST and cancels on selection/disposal',async()=>{
    const source=await Bun.file(new URL('../frontend/recordings.js',import.meta.url)).text();
    expect(source).toContain('prepare.onclick = async');expect(source).toContain("`${base}/compatibility`,'POST',key,signal");
    expect(source).toContain('Authorization: `Bearer ${key}`');expect(source).toContain('compatibilityPanel?.dispose()');
    expect(source).toContain('button.disabled = !supported');expect(source).toContain('li.append(assetLink(file)');
    expect(source).not.toContain('URL.createObjectURL');
});
