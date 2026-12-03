import { afterEach, expect, test } from 'bun:test';
import { createPackedViewer, FRAGMENT_SHADER, bindProjectionControls } from '../frontend/packed-viewer.js';
import { rotationMatrix, composeRotations, VIEW_PRESETS, projectionPanes } from '../frontend/projection-math.js';
let cleanup = () => {};
afterEach(() => cleanup());
function fixture(options = {}) {
    const original = { window:globalThis.window, document:globalThis.document, ResizeObserver:globalThis.ResizeObserver };
    const doc = Object.assign(new EventTarget(), {hidden:false}), scope = Object.assign(new EventTarget(), {devicePixelRatio:4});
    let observerDisconnected=false;
    class Observer { observe(){} disconnect(){observerDisconnected=true;} }
    Object.assign(globalThis,{document:doc,window:scope,ResizeObserver:Observer});
    const calls=[],uniforms={};
    const base={getShaderParameter:()=>true,getProgramParameter:()=>true,getAttribLocation:()=>0,getUniformLocation:(_,key)=>key,uniform1f:(key,value)=>{uniforms[key]=value;},uniformMatrix3fv:(key,_,value)=>{uniforms[key]=value;}};
    const gl=new Proxy(base,{get:(obj,key)=>key in obj ? obj[key] : (...args)=>{calls.push([key,...args]);return {};}});
    const canvas=Object.assign(new EventTarget(),{width:0,height:0,getContext:()=>gl,getBoundingClientRect:()=>({left:0,top:0,bottom:1600,width:3000,height:1600}),focus(){},setPointerCapture(){}});
    let next=0,callbacks=new Map();
    const video=Object.assign(new EventTarget(),{paused:options.playing?false:true,readyState:2,videoWidth:1280,videoHeight:640,requestVideoFrameCallback(fn){callbacks.set(++next,fn);return next;},cancelVideoFrameCallback(id){callbacks.delete(id);}});
    const frames=[];const viewer=createPackedViewer(video,canvas,{onFrame:f=>frames.push(f),...options});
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
test('bounded horizontal FoV, keyboard look and optical parameters do not upload another texture',()=>{
    const f=fixture();f.viewer.setMode('sphere');f.canvas.dispatchEvent(Object.assign(new Event('keydown'),{key:'ArrowRight'}));expect(f.viewer.view().yaw).toBe(5);
    expect(f.uniforms.look).toEqual(rotationMatrix(5));
    f.viewer.setMode('rear');expect(f.uniforms.look).toEqual(rotationMatrix(180));f.viewer.setMode('sphere');
    f.viewer.calibrate({lensFov:0,rotation:Infinity});expect(f.uniforms.lensFov).toBeCloseTo(Math.PI);expect(f.uniforms.rotation).toBe(0);
    f.viewer.zoom(-1000);expect(f.uniforms.fov).toBeCloseTo(35*Math.PI/180);
    f.viewer.zoom(NaN);f.viewer.setFov(Infinity);expect(f.viewer.view().fov).toBe(35);
    f.viewer.setFov(200);expect(f.viewer.view().fov).toBe(120);
    expect(f.calls.filter(c=>c[0]==='texImage2D')).toHaveLength(1);
});
test('Both draws independent GPU viewports of the same uploaded texture',()=>{
    const f=fixture(),count=()=>f.calls.filter(c=>c[0]==='drawArrays').length,before=count();
    f.viewer.setMode('both');expect(count()-before).toBe(2);expect(f.uniforms.mode).toBe(1);
    const panes=projectionPanes('both',f.canvas.width,f.canvas.height);
    expect(f.calls.filter(c=>c[0]==='viewport').slice(-2)).toEqual(panes.map(p=>['viewport',p.x,p.y,p.width,p.height]));
    expect(f.calls.filter(c=>c[0]==='texImage2D')).toHaveLength(1);
    f.frame();expect(f.calls.filter(c=>c[0]==='texImage2D')).toHaveLength(2);
    expect(FRAGMENT_SHADER).toContain('vec2(1.,viewport.y/viewport.x)*tan(fov*.5)');
    expect(FRAGMENT_SHADER.indexOf('d=mount*look*')).toBeLessThan(FRAGMENT_SHADER.indexOf('bool rear='));
    expect((FRAGMENT_SHADER.match(/texture2D\(source,sampleUV/g)??[]).length).toBe(1);
});
test('viewer never inherits or writes tab-wide mount storage',()=>{
    const descriptor=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');let accesses=0;
    Object.defineProperty(globalThis,'sessionStorage',{configurable:true,get(){accesses++;throw Error('private');}});
    try {
        const f=fixture();f.viewer.setMode('front');f.viewer.rollBy(-90);f.viewer.clearForward();
        expect(accesses).toBe(0);expect(f.viewer.heading()).toEqual({yaw:0,pitch:0,roll:0});
    }finally{if(descriptor)Object.defineProperty(globalThis,'sessionStorage',descriptor);else delete globalThis.sessionStorage;}
});
test('adopting Sphere forward composes the complete rotation without jumping or adding Euler angles',()=>{
    const f=fixture({mountHeading:false});f.viewer.setMode('sphere');f.viewer.setMount({yaw:24,pitch:12,roll:-90});
    for(const key of ['ArrowRight','ArrowRight','ArrowUp'])f.canvas.dispatchEvent(Object.assign(new Event('keydown'),{key}));
    const before=composeRotations(f.uniforms.mount,f.uniforms.look);
    f.viewer.setForward();const after=composeRotations(f.uniforms.mount,f.uniforms.look);
    before.forEach((v,i)=>expect(after[i]).toBeCloseTo(v,10));
    expect(f.viewer.view().yaw).toBe(0);expect(f.viewer.view().pitch).toBe(0);
    const mount=f.viewer.heading();f.viewer.setMode('rear');f.viewer.setForward();expect(f.viewer.heading()).toEqual(mount);
    f.canvas.dispatchEvent(Object.assign(new Event('keydown'),{key:'Home'}));expect(f.viewer.heading()).toEqual({yaw:0,pitch:0,roll:0});
    f.viewer.clearForward();expect(f.viewer.heading()).toEqual({yaw:0,pitch:0,roll:0});
});
test('controls subscribe to wheel, keyboard, mode and mount changes and unsubscribe on disposal',()=>{
    const f=fixture({mountHeading:false});const nodes=new Map();
    const node=(selector,dataset={})=>{const el=Object.assign(new EventTarget(),{dataset,value:'',textContent:'',disabled:false,attrs:{},setAttribute(k,v){this.attrs[k]=v;},checkValidity(){return true;}});nodes.set(selector,[...(nodes.get(selector)??[]),el]);return el;};
    const select=node('[data-view-select]'),range=node('[data-fov]'),output=node('[data-fov-value]'),roll=node('[data-mount]',{mount:'roll'}),forward=node('[data-forward]');
    const unbind=bindProjectionControls({querySelectorAll:s=>nodes.get(s)??[]},f.viewer);
    expect(range.disabled).toBe(true);expect(select.value).toBe('raw');select.value='sphere';select.dispatchEvent(new Event('change'));expect(range.disabled).toBe(false);expect(select.value).toBe('sphere');
    range.value='105';range.dispatchEvent(new Event('input'));expect(output.textContent).toBe('105°');
    f.canvas.dispatchEvent(Object.assign(new Event('wheel'),{deltaY:-250,clientX:1500,clientY:800}));expect(output.textContent).toBe('95°');expect(range.value).toBe('95');
    roll.value='-90';roll.dispatchEvent(new Event('change'));expect(f.viewer.heading().roll).toBe(-90);
    expect(forward.disabled).toBe(false);
    f.viewer.setMode('rear');expect(select.value).toBe('rear');
    const shown=output.textContent;unbind();f.viewer.zoom(5);expect(output.textContent).toBe(shown);
    select.value='raw';select.dispatchEvent(new Event('change'));expect(f.viewer.view().mode).toBe('rear');
});
test('invalid geometry clears stale optical offsets; NaN cannot reach uniforms',()=>{
    const f=fixture();expect(f.viewer.setLensGeometry([{cx:.25,cy:.5,radius:.24},{cx:.75,cy:.5,radius:.24}])).toBe(true);
    expect(f.viewer.setLensGeometry([{cx:.25,cy:.5,radius:Infinity},{cx:.75,cy:.5,radius:.24}])).toBe(false);
    f.viewer.setMount({yaw:NaN,pitch:Infinity,roll:NaN});expect(f.uniforms.mount.every(Number.isFinite)).toBe(true);
    expect(f.viewer.setCameraLevel).toBeUndefined();
});

test('Front/Back zoom independently of their drag/arrows look; Sphere is separate',()=>{
    const f=fixture();f.viewer.setMode('sphere');f.viewer.setFov(85);
    f.canvas.dispatchEvent(Object.assign(new Event('keydown'),{key:'ArrowRight'}));
    f.viewer.setMode('front');f.canvas.dispatchEvent(Object.assign(new Event('keydown'),{key:'ArrowDown'}));
    expect(f.viewer.view().views.front).toEqual({yaw:0,pitch:-5,fov:100});
    f.viewer.zoom(-100);expect(f.viewer.view().fov).toBe(30);expect(f.viewer.view().views.front).toEqual({yaw:0,pitch:-5,fov:30});
    f.viewer.setMode('rear');expect(f.viewer.view().views.rear).toEqual({yaw:180,pitch:0,fov:120});expect(f.viewer.view().fov).toBe(120);
    f.viewer.setMode('sphere');expect(f.viewer.view()).toMatchObject({yaw:5,pitch:0,fov:85});
    f.viewer.resetView();expect(f.viewer.view()).toMatchObject({yaw:0,pitch:0,fov:90});
});
test('Both gestures, wheel zoom included, target the pane under the pointer',()=>{
    const f=fixture();f.viewer.setMode('both');
    const point=(type,x,y,extra={})=>f.canvas.dispatchEvent(Object.assign(new Event(type),{clientX:x,clientY:y,pointerId:1,button:0,...extra}));
    point('wheel',2400,800,{deltaY:-250});expect(f.viewer.view().views.rear.fov).toBe(110);
    point('pointerdown',2400,800);point('pointermove',2420,810);point('pointerup',2420,810);
    expect(f.viewer.view().views.front).toEqual({yaw:0,pitch:0,fov:100});
    expect(f.viewer.view().views.rear).toEqual({yaw:176,pitch:2,fov:110});
    expect(f.viewer.view().manual).toBe(false);
    f.viewer.setMode('rear');expect(f.uniforms.look).toEqual(rotationMatrix(176,2));
    f.viewer.resetAutoAlignment();expect(f.viewer.view().views.rear).toEqual({yaw:180,pitch:0,fov:120});
});
test('swap exchanges look directions without changing manual mount; quarter-turns compose rigidly and source changes clear manual alignment',()=>{
    const f=fixture();f.viewer.setMode('both');f.viewer.setMount({yaw:23,pitch:12,roll:-90});
    const before=rotationMatrix(23,12,-90);
    f.viewer.swapSides();expect(f.uniforms.mount).toEqual(before);expect(f.viewer.view().manual).toBe(true);
    expect(f.viewer.view().views.front).toEqual({yaw:180,pitch:0,fov:100});
    expect(f.viewer.view().views.rear).toEqual({yaw:0,pitch:0,fov:120});
    f.viewer.swapSides();before.forEach((v,i)=>expect(f.uniforms.mount[i]).toBeCloseTo(v,12));
    for(let i=0;i<4;i++)f.viewer.rollBy(90);before.forEach((v,i)=>expect(f.uniforms.mount[i]).toBeCloseTo(v,12));
    f.viewer.invalidateOrientation();expect(f.viewer.view().manual).toBe(false);expect(f.viewer.heading()).toEqual({yaw:0,pitch:0,roll:0});
});
test('camera up automatically aligns both views, never overrides manual roll, and Reset resumes latest auto',()=>{
    const f=fixture();f.viewer.setMode('both');
    const report=(up,t=1000)=>({profile:'x5-fisheye-56-v1',status:'ready',up,cameraTimeMs:t,alignmentTimeMs:t});
    f.viewer.applyCameraUp(report([1,0,0]));f.uniforms.mount.slice(3,6).forEach((v,i)=>expect(v).toBeCloseTo([1,0,0][i],12));
    expect(f.viewer.view().manual).toBe(false);expect(f.viewer.confirmOrientation).toBeUndefined();
    f.viewer.rollBy(12);const manual=f.viewer.heading();
    f.viewer.applyCameraUp(report([0,1,0],2000));expect(f.viewer.heading()).toEqual(manual);
    f.viewer.resetAutoAlignment();expect(f.viewer.heading()).toEqual({yaw:0,pitch:0,roll:0});
    expect(f.viewer.view().views.front).toEqual({yaw:0,pitch:0,fov:100});
    f.viewer.applyCameraUp(report([1,0,0],3000));f.viewer.applyCameraUp(null);
    expect(f.viewer.heading()).toEqual({yaw:0,pitch:0,roll:0});expect(f.viewer.view().cameraLevel).toBe('unavailable');
    expect(f.calls.filter(c=>c[0]==='texImage2D')).toHaveLength(1);
});

const waitingUp = {profile:'x5-fisheye-56-v1',status:'waiting',up:null,cameraTimeMs:1000,alignmentTimeMs:null};
const readyUp = (up=[-1,0,0],t=2000) => ({profile:'x5-fisheye-56-v1',status:'ready',up,cameraTimeMs:t,alignmentTimeMs:t-100});
const expectUp = (f,up) => f.uniforms.mount.slice(3,6).forEach((v,i)=>expect(v).toBeCloseTo(up[i],12));
const key = (f,value) => f.canvas.dispatchEvent(Object.assign(new Event('keydown'),{key:value}));
const point = (f,type,x=2400,y=800) => f.canvas.dispatchEvent(Object.assign(new Event(type),{clientX:x,clientY:y,pointerId:1,button:0}));

test.each(['front','rear','both','sphere'])('%s keyboard look does not block late auto-level or lose the chosen view',mode=>{
    const f=fixture();f.viewer.setMode(mode);f.viewer.applyCameraUp(waitingUp);
    key(f,'ArrowRight');key(f,'ArrowUp');const look=f.viewer.view();
    expect(look.manual).toBe(false);expectUp(f,[0,1,0]);
    f.viewer.applyCameraUp(readyUp());expectUp(f,[-1,0,0]);
    expect(f.viewer.view()).toMatchObject({manual:false,views:look.views,yaw:look.yaw,pitch:look.pitch,fov:look.fov});
    f.viewer.applyCameraUp(readyUp([0,0,1],3000));expectUp(f,[0,0,1]);
    expect(f.viewer.view()).toMatchObject({views:look.views,yaw:look.yaw,pitch:look.pitch});
    expect(f.calls.filter(c=>c[0]==='texImage2D')).toHaveLength(1);
});
test.each([600,2400])('Both drag at x=%d preserves its pane look when a late level arrives',x=>{
    const f=fixture();f.viewer.setMode('both');f.viewer.applyCameraUp(waitingUp);
    point(f,'pointerdown',x);point(f,'pointermove',x+20,810);point(f,'pointerup',x+20,810);
    const views=f.viewer.view().views;
    expect(views[x===600?'front':'rear'].pitch).toBe(2);expect(f.viewer.view().manual).toBe(false);
    f.viewer.applyCameraUp(readyUp());expectUp(f,[-1,0,0]);expect(f.viewer.view().views).toEqual(views);
});
test('no-op pressed pointer movement neither notifies nor disables auto-level',()=>{
    const f=fixture();f.viewer.setMode('both');f.viewer.applyCameraUp(waitingUp);
    let updates=0;const unsubscribe=f.viewer.subscribe(()=>updates++),before=updates;
    point(f,'pointerdown');point(f,'pointermove');point(f,'pointerup');
    expect(updates).toBe(before);expect(f.viewer.view().manual).toBe(false);
    f.viewer.applyCameraUp(readyUp());expectUp(f,[-1,0,0]);unsubscribe();
});
test('Swap exchanges adjusted centers but preserves FoVs, Sphere look and late automatic alignment',()=>{
    const f=fixture();f.viewer.applyCameraUp(waitingUp);
    f.viewer.setMode('sphere');key(f,'ArrowRight');f.viewer.setFov(85);
    f.viewer.setMode('front');key(f,'ArrowRight');key(f,'ArrowUp');
    f.viewer.setMode('rear');key(f,'ArrowLeft');key(f,'ArrowDown');
    f.viewer.setMode('both');const before=f.viewer.view();f.viewer.swapSides();
    expect(f.viewer.view()).toMatchObject({manual:false,yaw:before.yaw,pitch:before.pitch});
    const views=f.viewer.view().views;
    expect(views.front).toEqual({...before.views.rear,fov:100});expect(views.rear).toEqual({...before.views.front,fov:120});
    f.viewer.applyCameraUp(readyUp());expectUp(f,[-1,0,0]);expect(f.viewer.view().views).toEqual(views);
    f.viewer.swapSides();expect(f.viewer.view().views).toEqual(before.views);
    f.viewer.setMode('sphere');expect(f.viewer.view()).toMatchObject({yaw:5,pitch:0,fov:85});
});
test.each([
    ['numeric mount',v=>v.setMount({roll:12})],
    ['roll button',v=>v.rollBy(90)],
    ['Sphere forward',v=>v.setForward()],
    ['zero manual alignment',v=>v.clearForward()],
])('%s still explicitly freezes alignment; panning and swapping do not release it',(_,edit)=>{
    const f=fixture();f.viewer.applyCameraUp(waitingUp);f.viewer.setMode('sphere');key(f,'ArrowRight');edit(f.viewer);
    const manual=f.viewer.heading();expect(f.viewer.view().manual).toBe(true);
    f.viewer.setMode('both');key(f,'ArrowRight');f.viewer.swapSides();f.viewer.applyCameraUp(readyUp());
    expect(f.viewer.heading()).toEqual(manual);expect(f.viewer.view().manual).toBe(true);
    f.viewer.resetAutoAlignment();expectUp(f,[-1,0,0]);expect(f.viewer.view().manual).toBe(false);
    expect(f.viewer.view().views).toEqual({front:VIEW_PRESETS.front,rear:VIEW_PRESETS.rear});
});
test('metadata loss and source invalidation still clear level; navigation does not block recovery',()=>{
    const f=fixture();f.viewer.setMode('both');f.viewer.applyCameraUp(readyUp());expectUp(f,[-1,0,0]);
    f.viewer.applyCameraUp(null);expectUp(f,[0,1,0]);key(f,'ArrowRight');
    f.viewer.applyCameraUp(readyUp());expectUp(f,[-1,0,0]);
    f.viewer.rollBy(12);f.viewer.invalidateOrientation();expectUp(f,[0,1,0]);
    expect(f.viewer.view()).toMatchObject({manual:false,cameraLevel:'unavailable',views:{front:VIEW_PRESETS.front,rear:VIEW_PRESETS.rear}});
    f.viewer.applyCameraUp(waitingUp);f.viewer.resetAutoAlignment();expectUp(f,[0,1,0]);
    expect(f.viewer.view().cameraLevel).toBe('waiting');
    f.viewer.applyCameraUp(readyUp([0,0,1],3000));expectUp(f,[0,0,1]);
});

test('controls distinguish waiting from manual alignment and Reset does not invent a missing level',()=>{
    const f=fixture(),level={textContent:''},note={textContent:''},reset=new EventTarget();
    const nodes={'[data-level]':[level],'[data-mount-note]':[note],'[data-reset-auto]':[reset]};
    const unbind=bindProjectionControls({querySelectorAll:s=>nodes[s]??[]},f.viewer);
    f.viewer.setMode('both');f.viewer.applyCameraUp(waitingUp);key(f,'ArrowRight');f.viewer.swapSides();
    expect(level.textContent).toBe('Camera level: waiting for a quiet hold');
    expect(note.textContent).toContain('without disabling auto level');
    f.viewer.rollBy(12);expect(level.textContent).toBe('Manual alignment · use Reset views for auto');
    reset.dispatchEvent(new Event('click'));expect(level.textContent).toBe('Camera level: waiting for a quiet hold');
    f.viewer.applyCameraUp(readyUp());expect(level.textContent).toBe('Camera level: auto');expectUp(f,[-1,0,0]);
    unbind();
});
test('a camera re-level glides into place while video plays; the view model and manual edits are immediate',()=>{
    let clock=0;const f=fixture({playing:true,now:()=>clock});f.viewer.setMode('both');
    f.viewer.applyCameraUp(readyUp([0,1,0],1000));f.frame();expectUp(f,[0,1,0]);
    f.viewer.applyCameraUp(readyUp([-1,0,0],2000));
    const target=f.viewer.heading();expect(target).not.toEqual({yaw:0,pitch:0,roll:0}); // The model knows the target at once.
    expectUp(f,[0,1,0]); // The picture has not jumped.
    clock=250;f.frame();const mid=f.uniforms.mount.slice(3,6);
    const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0);
    expect(dot(mid,[0,1,0])).toBeGreaterThan(0.3);expect(dot(mid,[0,1,0])).toBeLessThan(0.95);
    expect(dot(mid,[-1,0,0])).toBeGreaterThan(0.3);expect(dot(mid,[-1,0,0])).toBeLessThan(0.95);
    clock=500;f.frame();expectUp(f,[-1,0,0]);expect(f.viewer.heading()).toEqual(target);
    // A new re-level mid-glide starts from what is on screen, not from the old target.
    f.viewer.applyCameraUp(readyUp([0,0,1],3000));clock=600;f.frame();
    const between=f.uniforms.mount.slice(3,6);expect(dot(between,[-1,0,0])).toBeGreaterThan(0.3);
    clock=1100;f.frame();expectUp(f,[0,0,1]);
    // Manual mount edits never glide.
    f.viewer.applyCameraUp(readyUp([-1,0,0],4000));f.viewer.rollBy(10);
    const manual=rotationMatrix(f.viewer.heading().yaw,f.viewer.heading().pitch,f.viewer.heading().roll);
    f.uniforms.mount.forEach((v,i)=>expect(v).toBeCloseTo(manual[i],9));
});
test('every projected view zooms by keys, wheel, trackpad pinch and two-finger pinch; Reset views restores the defaults',()=>{
    const f=fixture();f.viewer.setMode('front');
    key(f,'+');expect(f.viewer.view().views.front.fov).toBe(95);key(f,'-');key(f,'-');expect(f.viewer.view().views.front.fov).toBe(105);
    f.canvas.dispatchEvent(Object.assign(new Event('wheel'),{deltaY:-10,ctrlKey:true,clientX:1500,clientY:800}));expect(f.viewer.view().views.front.fov).toBe(100);
    expect(f.uniforms.fov).toBeCloseTo(100*Math.PI/180);
    // Two fingers on the rear view of Both: spreading them to twice the distance halves its FoV.
    f.viewer.setMode('both');const touch=(type,id,x,y)=>f.canvas.dispatchEvent(Object.assign(new Event(type),{clientX:x,clientY:y,pointerId:id,button:0}));
    touch('pointerdown',1,2300,800);touch('pointerdown',2,2500,800);touch('pointermove',2,2700,800);
    expect(f.viewer.view().views.rear.fov).toBe(60);expect(f.viewer.view().views.rear.yaw).toBe(180); // Pinch never pans.
    touch('pointerup',2,2700,800);touch('pointermove',1,2310,800);expect(f.viewer.view().views.rear.yaw).not.toBe(180); // One finger drags again.
    touch('pointerup',1,2310,800);
    expect(f.viewer.view().views.front.fov).toBe(100);expect(f.viewer.view().manual).toBe(false); // Zoom is not mount alignment.
    f.viewer.setFov(10);expect(f.viewer.view().views.rear.fov).toBe(30);f.viewer.setFov(400);expect(f.viewer.view().views.rear.fov).toBe(140);
    f.viewer.resetAutoAlignment();expect(f.viewer.view().views.rear).toEqual({yaw:180,pitch:0,fov:120});expect(f.viewer.view().views.front.fov).toBe(100);
    f.viewer.setMode('raw');f.viewer.zoom(-20);expect(f.viewer.view().views.front.fov).toBe(100);
});
