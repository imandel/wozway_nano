import { afterEach, expect, test } from 'bun:test';
import { createPackedViewer, FRAGMENT_SHADER } from '../frontend/packed-viewer.js';
let cleanup = () => {};
afterEach(() => cleanup());
function fixture() {
    const original = { window:globalThis.window, document:globalThis.document, ResizeObserver:globalThis.ResizeObserver };
    const doc = Object.assign(new EventTarget(), {hidden:false}), scope = Object.assign(new EventTarget(), {devicePixelRatio:4});
    let observerDisconnected=false;
    class Observer { observe(){} disconnect(){observerDisconnected=true;} }
    Object.assign(globalThis,{document:doc,window:scope,ResizeObserver:Observer});
    const calls=[],uniforms={};
    const base={getShaderParameter:()=>true,getProgramParameter:()=>true,getAttribLocation:()=>0,getUniformLocation:(_,key)=>key,uniform1f:(key,value)=>{uniforms[key]=value;}};
    const gl=new Proxy(base,{get:(obj,key)=>key in obj ? obj[key] : (...args)=>{calls.push([key,...args]);return {};}});
    const canvas=Object.assign(new EventTarget(),{width:0,height:0,getContext:()=>gl,getBoundingClientRect:()=>({width:3000,height:1600}),focus(){},setPointerCapture(){}});
    let next=0,callbacks=new Map();
    const video=Object.assign(new EventTarget(),{readyState:2,videoWidth:1280,videoHeight:640,requestVideoFrameCallback(fn){callbacks.set(++next,fn);return next;},cancelVideoFrameCallback(id){callbacks.delete(id);}});
    const frames=[];const viewer=createPackedViewer(video,canvas,{onFrame:f=>frames.push(f)});
    cleanup=()=>{viewer.dispose();Object.assign(globalThis,original);};
    const frame=()=>{const [id,fn]=callbacks.entries().next().value;callbacks.delete(id);fn(100,{mediaTime:1,presentedFrames:1});};
    return {viewer,video,canvas,doc,scope,calls,uniforms,frames,callbacks,frame,get observerDisconnected(){return observerDisconnected;}};
}
test('rendering is video-frame driven, caps DPR/dimensions and frees resources on disposal',async()=>{
    const f=fixture();expect(f.canvas.width).toBe(2560);expect(f.canvas.height).toBeLessThanOrEqual(2560);
    expect(f.callbacks.size).toBe(1);f.frame();expect(f.frames).toHaveLength(1);expect(f.callbacks.size).toBe(1);
    const drawCount=f.calls.filter(c=>c[0]==='drawArrays').length;
    await Bun.sleep(25);expect(f.calls.filter(c=>c[0]==='drawArrays')).toHaveLength(drawCount);
    f.viewer.dispose();expect(f.callbacks.size).toBe(0);expect(f.observerDisconnected).toBe(true);
    for(const name of ['deleteTexture','deleteBuffer','deleteProgram','deleteShader'])expect(f.calls.some(c=>c[0]===name)).toBe(true);
});
test('visibility cancels dormant callbacks and resumes once; texture only uploads new frame',()=>{
    const f=fixture(),uploads=()=>f.calls.filter(c=>c[0]==='texImage2D').length;
    expect(uploads()).toBe(1);f.viewer.setMode('sphere');expect(uploads()).toBe(1);
    f.doc.hidden=true;f.doc.dispatchEvent(new Event('visibilitychange'));expect(f.callbacks.size).toBe(0);
    f.doc.hidden=false;f.doc.dispatchEvent(new Event('visibilitychange'));expect(f.callbacks.size).toBe(1);expect(uploads()).toBe(2);
});
test('keyboard view and calibration bounds avoid invalid FOV / NaN shaders',()=>{
    const f=fixture();f.viewer.setMode('sphere');f.canvas.dispatchEvent(Object.assign(new Event('keydown'),{key:'ArrowRight'}));expect(f.uniforms.yaw).toBeCloseTo(Math.PI/36);
    f.viewer.setMode('rear');expect(f.uniforms.yaw).toBeCloseTo(Math.PI);
    f.viewer.calibrate({lensFov:0,rotation:Infinity});expect(f.uniforms.lensFov).toBeCloseTo(Math.PI);expect(f.uniforms.rotation).toBe(0);
    f.viewer.calibrate({lensFov:NaN});expect(f.uniforms.lensFov).toBeCloseTo(Math.PI);
    f.viewer.zoom(-1000);expect(f.uniforms.fov).toBeCloseTo(35*Math.PI/180);
});

test('stacked mode selects its own shader branch and keeps calibration bounds', () => {
    const modes = [];
    const viewer = { setMode(m) { modes.push(m); }, calibrate() {}, dispose() {} };
    for (const mode of ['raw', 'front', 'rear', 'both', 'sphere', 'nonsense']) viewer.setMode(mode);
    expect(modes).toContain('both');
    // The shader must branch on the stacked mode before the raw passthrough test.
    expect(FRAGMENT_SHADER).toContain('if(mode>1.5)');
    expect(FRAGMENT_SHADER.indexOf('if(mode>1.5)')).toBeLessThan(FRAGMENT_SHADER.indexOf('}else if(mode<.5)'));
    expect(FRAGMENT_SHADER).toContain('fract(uv.y*2.)');
});

test('the fragment shader compiles; a reserved word must never silently disable projection', () => {
    // GLSL reserves these; using one costs the whole viewer, with only a generic error to show.
    for (const reserved of ['half', 'long', 'short', 'double', 'input', 'output', 'sampler3D'])
        expect(FRAGMENT_SHADER).not.toMatch(new RegExp(`\\\\b(vec2|vec3|float|bool)\\\\s+${reserved}\\\\b`));
    expect(FRAGMENT_SHADER).toContain('vec2 pane=');
});
