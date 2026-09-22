import { expect, test } from 'bun:test';
import { egressStartMs, timelineSession, boundedOffset, eventVideoSeconds, playheadServerMs, sampleAt, parseTimelineStream, plotPoints, TIMELINE_LIMITS } from '../frontend/timeline.js';
import { libraryAssetURL, isPlayablePreview, previewPlaybackError } from '../frontend/recordings.js';

const start = 1700000000000, ns = String(BigInt(start) * 1000000n);
const header = { type:'session_header', session_id:'test-session', server_timestamp:start };
const sensor = (at, data) => ({ type:'sensor', server_timestamp:at, timestamp:100, video_ms:999999, data });
const text = rows => rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n')+'\n';
function body(value, chunkSize = 97) {
    const bytes = new TextEncoder().encode(value); let offset=0;
    return new ReadableStream({ pull(controller) { if(offset===bytes.length) {controller.close();return;} controller.enqueue(bytes.slice(offset,offset+chunkSize));offset=Math.min(bytes.length,offset+chunkSize); } });
}
const parse = (rows, options={}) => parseTimelineStream(body(text(rows)),options);

test('Egress start accepts only explicit plausible decimal nanoseconds, not zero/phone/native/millisecond clocks',()=>{
    expect(egressStartMs(ns)).toBe(start);
    expect(egressStartMs(String(BigInt(ns)+123000n))).toBeCloseTo(start+.123,3);
    for(const missing of [null,undefined,'0',0,ns+'0',String(start),String(start*1000),Number(ns),'not-known','-123','123.5']) expect(egressStartMs(missing)).toBeNull();
    expect(playheadServerMs(0,null)).toBeNull();expect(eventVideoSeconds(start,null)).toBeNull();
});
test('association uses preview.sessionId exactly, never newest or first log; duplicates fail closed',()=>{
    const sessions=[{sessionId:'newer',logUrl:'/api/library/newer/files/log'},{sessionId:'wanted',logUrl:'/api/library/wanted/files/log'}];
    expect(timelineSession({kind:'preview',sessionId:'wanted',sessions})).toBe(sessions[1]);
    expect(timelineSession({kind:'preview',sessions})).toBeNull();
    expect(timelineSession({kind:'preview',sessionId:'missing',sessions})).toBeNull();
    expect(timelineSession({kind:'master',sessionId:'wanted',sessions})).toBeNull();
    expect(timelineSession({kind:'preview',sessionId:'wanted',sessions:[sessions[1],sessions[1]]})).toBeNull();
});
test('manual offset has explicit sign, bounded ±30 seconds, roundtrips seeks',()=>{
    expect(eventVideoSeconds(start+2000,start,3)).toBe(5);
    expect(playheadServerMs(5,start,3)).toBe(start+2000);
    expect(eventVideoSeconds(start+2000,start,-3)).toBe(-1);
    expect(boundedOffset(100)).toBe(30);expect(boundedOffset(-100)).toBe(-30);expect(boundedOffset(NaN)).toBe(0);
    for(const offset of [-30,-2.4,0,4.2,30]) for(const second of [0,1,25,3600]) expect(eventVideoSeconds(playheadServerMs(second,start,offset),start,offset)).toBeCloseTo(second,6);
});
test('receive timestamps win over video_ms, phone timestamp, unknown clock and missing data never become zero',async()=>{
    const result=await parse([header,sensor(start,{location:{speed:0},imu:{accel:[0,0,9.81]}}),sensor(start+1000,{location:{},imu:{accel:[null,0,0]}}),sensor(start+2000,{location:{speed:-1}}),sensor(start+3000,{location:{speed:'3'}}),{type:'sensor',timestamp:start+9000,video_ms:9000,data:{location:{speed:50}}}],{expectedSessionId:'test-session'});
    expect(result.headerVerified).toBe(true);expect(result.speed).toEqual([{at:start,value:0}]);expect(result.acceleration[0].value).toBeCloseTo(9.81);expect(result.stats.invalidClock).toBe(1);
    expect(sampleAt(result.speed,start-1)).toEqual({value:null,ageMs:null,stale:false});
    expect(sampleAt(result.speed,start)).toEqual({value:0,ageMs:0,stale:false});
    expect(sampleAt(result.speed,start+2001)).toEqual({value:null,ageMs:2001,stale:true});
    expect(sampleAt([],start).value).toBeNull();expect(sampleAt(result.speed,null).value).toBeNull();
});
test('sample decimation is bounded per metric; speed does not borrow the age of a newer accel-only sample',async()=>{
    const rows=[header,sensor(start,{location:{speed:4}}),...Array.from({length:60},(_,i)=>sensor(start+i*100,{imu:{accel:[0,0,10]}}))];
    const result=await parse(rows);expect(result.acceleration).toHaveLength(30);expect(result.stats.decimated).toBe(30);
    expect(sampleAt(result.speed,start+5800).stale).toBe(true);expect(sampleAt(result.acceleration,start+5800).ageMs).toBe(0);
});
test('chunk-split UTF-8/CRLF and malformed JSON/oversized lines are handled without whole-log buffering',async()=>{
    const large='x'.repeat(300), content=text([header,'{broken',large,{type:'speech_event',server_timestamp:start+1000,event:'started',text:'Turn left → café'},sensor(start+2000,{location:{speed:2}})]).replaceAll('\n','\r\n');
    const result=await parseTimelineStream(body(content,1),{expectedSessionId:'test-session',limits:{maxLineBytes:256}});
    expect(result.stats.malformed).toBe(1);expect(result.stats.oversized).toBe(1);expect(result.events[0].label).toContain('Turn left → café');expect(result.speed[0].value).toBe(2);
    expect(result.truncated).toBe(false);
});
test('byte, line, row, sample and event limits stop/cancel and explicitly report truncation',async()=>{
    const rows=Array.from({length:20},(_,i)=>sensor(start+i*1000,{location:{speed:i}}));
    for(const [limit,value,reason] of [['maxBytes',128,'byte limit'],['maxLines',2,'line limit'],['maxRows',2,'row limit'],['maxSamples',2,'sample limit']]) {
        let cancelled=false;const bytes=new TextEncoder().encode(text(rows));const stream=new ReadableStream({start(c){c.enqueue(bytes);},cancel(){cancelled=true;}});
        const result=await parseTimelineStream(stream,{limits:{[limit]:value}});expect(result.truncated).toBe(true);expect(result.reason).toBe(reason);expect(cancelled).toBe(true);
        expect(result.stats.samples).toBeLessThanOrEqual(limit==='maxSamples'?value:TIMELINE_LIMITS.maxSamples);
    }
    const result=await parse(Array.from({length:4},(_,i)=>({type:'speech_event',server_timestamp:start+i*1000,text:'hello',event:'done'})),{limits:{maxEvents:2}});
    expect(result.events).toHaveLength(2);expect(result.reason).toBe('event limit');
});
test('bad/missing session header refuses guessed association, even when sensor rows appear valid',async()=>{
    await expect(parse([{...header,session_id:'different'},sensor(start,{location:{speed:1}})],{expectedSessionId:'test-session'})).rejects.toThrow('does not match');
    await expect(parse([sensor(start,{location:{speed:1}})],{expectedSessionId:'test-session'})).rejects.toThrow('header is missing');
});
test('abort cancels a pending reader and discards the partial dataset',async()=>{
    const controller=new AbortController();let cancelled=false;
    const stream=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(text([header])));},cancel(){cancelled=true;}});
    const result=parseTimelineStream(stream,{signal:controller.signal,expectedSessionId:'test-session'});
    await Promise.resolve();controller.abort();await expect(result).rejects.toThrow('cancelled');expect(cancelled).toBe(true);
    const already=new AbortController();already.abort();await expect(parseTimelineStream(body(text([header])),{signal:already.signal})).rejects.toThrow('cancelled');
});
test('final unterminated line works; out-of-order receive timestamps are sorted and fields are bounded',async()=>{
    const rows=[{type:'speech_event',server_timestamp:start+2000,event:'done',text:'x'.repeat(500)},sensor(start+1000,{location:{speed:4}}),sensor(start,{location:{speed:3}}),{type:'stream_lifecycle',server_timestamp:start+3000,event:'idle'}, {type:'device_management',server_timestamp:start+4000,data:{type:'management_result',action:'set_volume',status:'completed',code:'ok'}}];
    const result=await parseTimelineStream(body(text(rows).trimEnd()));expect(result.speed.map(s=>s.at)).toEqual([start,start+1000]);expect(result.events[0].label.length).toBeLessThan(260);expect(result.events[2].label).toContain('set_volume');
});
test('bounded min/max plot decimation retains extrema and data-gap segments, with seek offset applied',()=>{
    const series=Array.from({length:10000},(_,i)=>({at:start+i*10,value:i===5001?100:1}));
    const points=plotPoints(series,start,100);expect(points.length).toBeLessThanOrEqual(600);expect(points.some(p=>p.value===100)).toBe(true);
    const gaps=plotPoints([{at:start,value:1},{at:start+100,value:2},{at:start+5000,value:3}],start,10,2);
    expect(gaps.map(p=>p.time)).toEqual([2,2.1,7]);expect(gaps[1].segment).not.toBe(gaps[2].segment);
    expect(plotPoints(series,null,100)).toEqual([]);expect(plotPoints(series,start,NaN)).toEqual([]);
});
test('unsupported preview codecs stay distinct from read-session expiry, including play promise rejection',()=>{
    for (const [media,cause] of [[{code:4},null],[{code:3},null],[null,{name:'NotSupportedError'}]]) {
        const message=previewPlaybackError(media,cause);expect(message).toContain('cannot decode');expect(message).not.toContain('expired');
    }
    expect(previewPlaybackError(null,{name:'NotAllowedError'})).toContain('permission blocked');
    expect(previewPlaybackError({code:2})).toContain('read session expired');
    expect(isPlayablePreview({kind:'preview',name:'preview.webm',mime:'video/webm',browserPlayable:true})).toBe(true);
    expect(isPlayablePreview({kind:'preview',name:'preview.mp4',mime:'video/mp4',browserPlayable:true})).toBe(true);
});
test('timeline integration preserves the same packed renderer and uses safe log URLs without query credentials',async()=>{
    const source=await Bun.file(new URL('../frontend/recordings.js',import.meta.url)).text();
    expect(source).toContain('createPackedViewer(video, canvas');expect(source).toContain('bindProjectionControls(projectionRoot, renderer)');
    expect(source).toContain('showPlayer(file, record)');expect(source).toContain('resolveURL: libraryAssetURL');expect(source).toContain('timeline?.dispose()');
    const timeline=await Bun.file(new URL('../frontend/timeline.js',import.meta.url)).text();
    expect(timeline).toContain('Authorization: `Bearer ${key}`');expect(timeline).not.toContain('response.text()');expect(timeline).not.toContain('response.blob()');
    expect(libraryAssetURL('/api/library/record/files/log','https://rig.invalid')).toBe('/api/library/record/files/log');
    expect(()=>libraryAssetURL('/api/library/record/files/log?key=secret','https://rig.invalid')).toThrow();
});

test('saved camera up is exact-session/track/anchor, time-varying and cannot borrow a future or stale pose',async()=>{
    const up={profile:'x5-fisheye-56-v1',status:'ready',up:[1,0,0],cameraTimeMs:1000,alignmentTimeMs:900};
    const row=(at,value=up,track='TR_one',anchor=1234)=>({type:'camera_up',server_timestamp:at,video_track_id:track,stream_start_time:anchor,camera_up:value});
    const result=await parse([header,row(start),row(start+2000,up,'TR_other'),row(start+3000,up,'TR_one',5678),row(start+4000,{...up,up:[0,1,0],cameraTimeMs:5000,alignmentTimeMs:4900}),row(start+5000,null)],
        {expectedSessionId:'test-session',expectedVideoTrackId:'TR_one',expectedStreamStartTime:1234});
    expect(result.cameraUp).toHaveLength(3);expect(result.events).toHaveLength(0);
    expect(sampleAt(result.cameraUp,start-1,2500).value).toBeNull();
    expect(sampleAt(result.cameraUp,start+1000,2500).value.up).toEqual([1,0,0]);
    expect(sampleAt(result.cameraUp,start+3000,2500).value).toBeNull();
    expect(sampleAt(result.cameraUp,start+4000,2500).value.up).toEqual([0,1,0]);
    expect(sampleAt(result.cameraUp,start+5000,2500).value).toBeNull();
    expect((await parse([header,row(start)])).cameraUp).toHaveLength(0);
});
