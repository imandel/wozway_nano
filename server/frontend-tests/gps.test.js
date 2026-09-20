import {expect,test} from 'bun:test';
import {GpsGate,gpsPlausible} from '../frontend/gps.js';
import {trustedSpeedAccuracy} from '../frontend/sensors.js';
test('GPS needs agreeing rejected positions to recover',()=>{
    const gate = new GpsGate((a,b)=>Math.abs(a[0]-b[0]));
    expect(gate.accept([0,0],5,0)).toBe(true);
    for (const [i,x] of [10000,-10000,20000,-20000].entries()) expect(gate.accept([x,0],5,(i+1)*1000)).toBe(false);
    expect(gate.accept([10000,0],5,5000)).toBe(false);
    expect(gate.accept([10005,0],5,6000)).toBe(false);
    expect(gate.accept([10010,0],5,7000)).toBe(true);
    gate.reset(); expect(gate.accept([0,0],5,8000)).toBe(true);
});
test('speed and position do not gain trust from missing accuracy or a counter',()=>{
    expect(gpsPlausible(10000,1,5,5,99)).toBe(false);
    for(const a of [null,undefined,NaN,-1,51]) expect(trustedSpeedAccuracy(a)).toBe(false);
    expect(trustedSpeedAccuracy(5)).toBe(true);
});
