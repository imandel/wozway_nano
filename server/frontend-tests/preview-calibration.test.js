import { expect, test } from 'bun:test';
import { normalizePreviewCalibration, previewOptics, savedPreviewCalibration, previewDeviceState } from '../frontend/preview-calibration.js';
import { reportedProjection, mergePreviewProjection, validPreviewProjection } from '../preview-projection.ts';

// Synthetic geometry; never presented as qualified factory calibration.
export const calibration = { offsetV1: '2_490_510_490_0_0_90_485_1495_510_0_0_90_2000_1000_1', offsetV3: 'opaque_3',
    srcWidth:1000,srcHeight:1000,dstWidth:1000,dstHeight:1000,cropOffsetX:0,cropOffsetY:0,
    previewWidth:1920,previewHeight:960,previewFps:30,stabOffset:'opaque_3',state:0,detectedType:3 };
const live = {type:'device_state',camera:'connected',stream:'live',videoTrackId:'TR_one',streamStartTime:1234,timestamp:4567,calibration};

test('wire calibration is copied, bounded, and preserves SDK-only fields without interpreting them',()=>{
    const c=normalizePreviewCalibration(calibration);expect(c).toEqual(calibration);expect(c).not.toBe(calibration);
    for(const bad of [null,[],{...calibration,cropOffsetX:1.2},{...calibration,previewWidth:NaN},{...calibration,stabOffset:'a'.repeat(401)},{...calibration,unknown:{large:'object'}},{...calibration,offsetV1:'<script>'}])expect(normalizePreviewCalibration(bad)).toBeNull();
});
test('identity crop permits only approximate V1 circles; unknown/cropped/V3-only inputs explicitly fall back',()=>{
    const p=previewOptics(calibration);expect(p.geometry[0]).toMatchObject({cx:.255,cy:.49,radius:.245});expect(p.label).toContain('distortion/rotation not applied');
    for(const change of [{dstWidth:990},{cropOffsetY:12},{srcHeight:900,dstHeight:900},{srcWidth:0},{offsetV1:null}]) {
        const rejected=previewOptics({...calibration,...change});expect(rejected.geometry).toBeNull();expect(rejected.label).toContain('Generic optics');
    }
    expect(previewOptics(null).geometry).toBeNull();
});
test('fresh state snapshot adopts preview source, never separately queried media offsets',()=>{
    const d=previewDeviceState(null,live);expect(d.calibration).toEqual(calibration);
    expect(previewDeviceState(d,{type:'camera_status',calibration:{mediaOffset:'different'}})).toBe(d);
    const snapshot={type:'state_snapshot',deviceConnected:true,deviceState:live,timestamp:50000,stateReceivedAt:49000};
    expect(previewDeviceState(null,snapshot)).toEqual(d);
    for(const patch of [{deviceConnected:false},{stateReceivedAt:100},{stateReceivedAt:null},{stateReceivedAt:'49000'},{stateReceivedAt:60000},{deviceState:null}])expect(previewDeviceState(d,{...snapshot,...patch})).toBeNull();
    for(const type of ['device_connected','device_disconnected','control_disconnected'])expect(previewDeviceState(d,{type})).toBeNull();
    for(const patch of [{camera:'disconnected'},{stream:'idle'},{videoTrackId:undefined}])expect(previewDeviceState(d,{...live,...patch})).toBeNull();
    expect(previewDeviceState(d,{...live,calibration:undefined}).calibration).toBeNull();
});
test('recording optics require exact track and anchor, with no current-camera or latest-session fallback',()=>{
    const p=reportedProjection(live),record={kind:'preview',videoTrackId:'TR_one',streamStartTime:1234,previewProjection:p};
    expect(savedPreviewCalibration(record)).toEqual(calibration);
    for(const patch of [{videoTrackId:'TR_two'},{streamStartTime:5678},{previewProjection:{...p,changed:true}},{previewProjection:undefined},{previewProjection:{...p,version:2}}])expect(savedPreviewCalibration({...record,...patch})).toBeNull();
    expect(reportedProjection({...live,videoTrackId:undefined})).toBeNull();
    expect(reportedProjection({...live,stream:'idle'})).toBeNull();
});
test('metadata changes, disappearance and anchor disagreement permanently disable whole-file calibration',()=>{
    const p=reportedProjection(live);expect(validPreviewProjection(p)).toBe(true);
    expect(mergePreviewProjection(p,structuredClone(p)).changed).toBe(false);
    const changed=mergePreviewProjection(p,{...p,calibration:{...calibration,cropOffsetX:3}});
    expect(changed.changed).toBe(true);expect(changed.calibration).toEqual(calibration);
    expect(mergePreviewProjection(changed,p).changed).toBe(true);
    expect(mergePreviewProjection(p,{...p,calibration:null}).changed).toBe(true);
    expect(mergePreviewProjection(p,{...p,streamStartTime:5678}).changed).toBe(true);
    expect(mergePreviewProjection(changed,{...p,videoTrackId:'TR_two'}).changed).toBe(false);
    expect(validPreviewProjection({...p,calibration:{...calibration,previewFps:Infinity}})).toBe(false);
});
