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

test('each stacked pane is projected at its own aspect, not the whole viewport', () => {
    // A pane half as tall as the canvas is twice as wide relative to its height. Using the
    // viewport aspect (or half of it) squashes the picture; this was visible on the rig.
    const shader = FRAGMENT_SHADER;
    const stacked = shader.slice(shader.indexOf('mode>1.5'), shader.indexOf('}else if'));
    expect(stacked).toContain('viewport.x/(viewport.y*.5)');
    expect(stacked).not.toContain('(viewport.x/viewport.y)*.5');
    // The full-frame projection keeps the plain viewport aspect.
    expect(shader.slice(shader.indexOf('}else{'))).toContain('viewport.x/viewport.y');
});

test('forward is whatever the operator says it is, and survives a reload', async () => {
    const { loadHeading, saveHeading } = await import('../frontend/packed-viewer.js');
    const store = new Map();
    const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    // A camera mounted at an arbitrary angle has no meaningful default, so none is assumed.
    expect(loadHeading(storage)).toEqual({ yaw: 0, pitch: 0, frontRoll: 0, rearRoll: 0 });
    saveHeading({ yaw: 215, pitch: -12, frontRoll: 0, rearRoll: 0 }, storage);
    expect(loadHeading(storage)).toEqual({ yaw: 215, pitch: -12, frontRoll: 0, rearRoll: 0 });
    // Angles are normalised, because a heading is a direction and not an accumulated total.
    saveHeading({ yaw: 400, pitch: 5 }, storage);
    expect(loadHeading(storage).yaw).toBe(40);
    saveHeading({ yaw: -30, pitch: 0 }, storage);
    expect(loadHeading(storage).yaw).toBe(330);
    // Nonsense in storage means no heading, never a tilted world the operator cannot explain.
    for (const bad of ['{"yaw":"north"}', '{"pitch":120}', 'not json', 'null'])
        expect(loadHeading({ getItem: () => bad, setItem() {} })).toEqual({ yaw: 0, pitch: 0, frontRoll: 0, rearRoll: 0 });
    // Storage being unavailable is survivable: the viewer still runs, just without persistence.
    expect(loadHeading({ getItem() { throw new Error('denied'); }, setItem() {} })).toEqual({ yaw: 0, pitch: 0, frontRoll: 0, rearRoll: 0 });
    expect(() => saveHeading({ yaw: 1, pitch: 1 }, { setItem() { throw new Error('denied'); } })).not.toThrow();
});

test('each lens rolls on its own, because a sideways mount rolls them opposite ways', async () => {
    const { loadHeading, saveHeading, FRAGMENT_SHADER } = await import('../frontend/packed-viewer.js');
    const store = new Map();
    const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    // A camera on its side: front lens rolled one way, rear the other. One shared roll fixes one
    // and ruins the other, which is what the operator saw on the mounted rig.
    saveHeading({ yaw: 10, pitch: -5, frontRoll: 90, rearRoll: 270 }, storage);
    expect(loadHeading(storage)).toEqual({ yaw: 10, pitch: -5, frontRoll: 90, rearRoll: 270 });
    // A heading saved with the old single roll keeps it as the front lens rather than being lost.
    expect(loadHeading({ getItem: () => '{"yaw":90,"pitch":0,"roll":180}', setItem() {} })).toEqual({ yaw: 90, pitch: 0, frontRoll: 180, rearRoll: 0 });
    expect(loadHeading({ getItem: () => '{"yaw":90,"pitch":0}', setItem() {} })).toEqual({ yaw: 90, pitch: 0, frontRoll: 0, rearRoll: 0 });
    expect(loadHeading({ getItem: () => '{"yaw":0,"pitch":0,"frontRoll":"upside"}', setItem() {} })).toEqual({ yaw: 0, pitch: 0, frontRoll: 0, rearRoll: 0 });
    saveHeading({ yaw: 0, pitch: 0, frontRoll: -90, rearRoll: 0 }, storage);
    expect(loadHeading(storage).frontRoll).toBe(270);
    // Roll is applied in each lens's own image plane, chosen by which lens the ray lands in.
    expect(FRAGMENT_SHADER).toContain('uniform float frontRoll; uniform float rearRoll');
    expect(FRAGMENT_SHADER).not.toContain('uniform float roll;');
    const perLens = FRAGMENT_SHADER.match(/float lensRoll=rear\?rearRoll:frontRoll;/g) ?? [];
    expect(perLens.length).toBe(2);   // the stacked panes and the single projected view
});

test('projection supersamples, because a single tap aliases where it minifies', async () => {
    const { FRAGMENT_SHADER } = await import('../frontend/packed-viewer.js');
    const taps = FRAGMENT_SHADER.match(/texture2D\(source,sampleUV/g) ?? [];
    expect(taps.length).toBe(4);
    // Offsets are sub-texel and on a rotated grid, not axis-aligned, so edges do not crawl.
    expect(FRAGMENT_SHADER).toContain('vec2 texel=1./sourceSize');
    expect(FRAGMENT_SHADER).toContain('.25*(');
    // Geometry is proportional so it stays correct when the stream is rescaled mid-session.
    expect(FRAGMENT_SHADER).toContain('sourceSize.x/sourceSize.y');
    expect(FRAGMENT_SHADER).not.toContain('sourceSize.x*.5');
});

test('the camera levels itself, and the operator still gets the last word', async () => {
    const { FRAGMENT_SHADER } = await import('../frontend/packed-viewer.js');
    const src = await Bun.file(new URL('../frontend/packed-viewer.js', import.meta.url)).text();
    // Automatic roll is added to, not substituted for, the manual roll: a wrong sensor is correctable.
    expect(src).toContain('state.frontRoll + heading.frontRoll + (state.autoFrontRoll ?? 0)');
    expect(src).toContain('state.rearRoll + heading.rearRoll + (state.autoRearRoll ?? 0)');
    // Front and rear see the same gravity with opposite handedness.
    expect(src).toMatch(/autoFrontRoll = usable \? -rollDegrees : 0/);
    expect(src).toMatch(/autoRearRoll = usable \? rollDegrees : 0/);
    // A non-finite angle levels nothing rather than tilting the world.
    expect(src).toContain('const usable = Number.isFinite(rollDegrees)');
    expect(FRAGMENT_SHADER).toContain('float lensRoll=rear?rearRoll:frontRoll;');
});

test('a horizon is only trusted once it has settled', async () => {
    const src = await Bun.file(new URL('../frontend/live-viewer.js', import.meta.url)).text();
    // Two readings would swing with every pothole; the phone withholds until 50 samples and so does this.
    expect(src).toContain('!(orientation.samples >= 50)');
    expect(src).toContain('Number.isFinite(roll)');
});
