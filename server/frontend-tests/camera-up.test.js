import { expect, test } from 'bun:test';
import { normalizeCameraUp, cameraLevelBasis } from '../frontend/camera-up.js';
import { transformRay } from '../frontend/projection-math.js';
import { validateDeviceState } from '../validation.ts';

export const cameraUp = { profile:'x5-fisheye-56-v1',status:'ready',up:[0,1,0],cameraTimeMs:2000,alignmentTimeMs:1800 };
test('camera level wire boundary rejects unknown format, malformed vectors and invented confidence',()=>{
    const n=normalizeCameraUp(cameraUp);expect(n).toEqual(cameraUp);expect(n.up).not.toBe(cameraUp.up);
    for(const patch of [{profile:'guess-48'},{status:'settled'},{up:[0,0,0]},{up:[null,1,0]},{up:[NaN,1,0]}, {up:[0,2,0]},{up:null},{cameraTimeMs:1700},{cameraTimeMs:Infinity},{cameraTimeMs:'2000'},{alignmentTimeMs:null},{extra:'unbounded'}])
        expect(normalizeCameraUp({...cameraUp,...patch})).toBeNull();
    expect(normalizeCameraUp({...cameraUp,status:'moving'})).toMatchObject({status:'moving'});
    expect(normalizeCameraUp({...cameraUp,status:'stale',up:null,alignmentTimeMs:null,cameraTimeMs:null})).not.toBeNull();
    const d={type:'device_state',camera:'connected',stream:'live',timestamp:1,cameraUp};
    expect(validateDeviceState(d)).toBe(true);expect(validateDeviceState({...d,cameraUp:{...cameraUp,up:[0,0,0]}})).toBe(false);
});
test('level frame is finite orthonormal and preserves camera up with opposite default centers, including poles',()=>{
    let seed=9021;const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)|0)>>>0)/2**32;
    const vectors=[[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1],...Array.from({length:1000},()=>[random()*2-1,random()*2-1,random()*2-1])];
    for(const up of vectors){
        const {matrix:m}=cameraLevelBasis(up),n=Math.hypot(...up);expect(m.every(Number.isFinite)).toBe(true);
        m.slice(3,6).forEach((v,i)=>expect(v).toBeCloseTo(up[i]/n,12));
        const axes=[m.slice(0,3),m.slice(3,6),m.slice(6,9)];
        for(let i=0;i<3;i++)for(let j=0;j<3;j++)expect(axes[i].reduce((s,v,k)=>s+v*axes[j][k],0)).toBeCloseTo(i===j?1:0,12);
        const front=transformRay(m,[0,0,1]),back=transformRay(m,[0,0,-1]);front.forEach((v,i)=>expect(v+back[i]).toBeCloseTo(0,12));
    }
    for(const bad of [null,[0,0,0],[NaN,1,0],[1,2]])expect(cameraLevelBasis(bad)).toBeNull();
});
test('near-vertical fallback has hysteresis and does not randomly swap opposite labels',()=>{
    const up=n=>[n,0,Math.sqrt(1-n*n)];
    let b=cameraLevelBasis(up(.2));expect(b.alternate).toBe(true);
    b=cameraLevelBasis(up(.4),b);expect(b.alternate).toBe(true);
    const old=b;b=cameraLevelBasis(up(.5),b);expect(b.alternate).toBe(false);
    expect(b.matrix.slice(6,9).reduce((s,v,i)=>s+v*old.matrix[i+6],0)).toBeGreaterThan(0);
    b=cameraLevelBasis(up(.4),b);expect(b.alternate).toBe(false);
    b=cameraLevelBasis(up(.2),b);expect(b.alternate).toBe(true);
});
