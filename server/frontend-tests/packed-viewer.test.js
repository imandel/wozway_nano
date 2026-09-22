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
    const video=Object.assign(new EventTarget(),{readyState:2,videoWidth:1280,videoHeight:640,requestVideoFrameCallback(fn){callbacks.set(++next,fn);return next;},cancelVideoFrameCallback(id){callbacks.delete(id);}});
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

test('Front/Back keep fixed FoVs while independent drag/arrows adjust their views; Sphere is separate',()=>{
    const f=fixture();f.viewer.setMode('sphere');f.viewer.setFov(85);
    f.canvas.dispatchEvent(Object.assign(new Event('keydown'),{key:'ArrowRight'}));
    f.viewer.setMode('front');f.canvas.dispatchEvent(Object.assign(new Event('keydown'),{key:'ArrowDown'}));
    expect(f.viewer.view().views.front).toEqual({yaw:0,pitch:-5,fov:100});
    f.viewer.zoom(-100);expect(f.viewer.view().fov).toBe(100);
    f.viewer.setMode('rear');expect(f.viewer.view().views.rear).toEqual({yaw:180,pitch:0,fov:120});
    f.viewer.setMode('sphere');expect(f.viewer.view()).toMatchObject({yaw:5,pitch:0,fov:85});
    f.viewer.resetView();expect(f.viewer.view()).toMatchObject({yaw:0,pitch:0,fov:90});
});
test('Both gestures target the selected pane; wheel cannot change preset FoVs',()=>{
    const f=fixture();f.viewer.setMode('both');
    const point=(type,x,y,extra={})=>f.canvas.dispatchEvent(Object.assign(new Event(type),{clientX:x,clientY:y,pointerId:1,button:0,...extra}));
    point('wheel',2400,800,{deltaY:-250});
    point('pointerdown',2400,800);point('pointermove',2420,810);point('pointerup',2420,810);
    expect(f.viewer.view().views.front).toEqual({yaw:0,pitch:0,fov:100});
    expect(f.viewer.view().views.rear).toEqual({yaw:176,pitch:2,fov:120});
    expect(f.viewer.view().manual).toBe(true);
    f.viewer.setMode('rear');expect(f.uniforms.look).toEqual(rotationMatrix(176,2));
    f.viewer.resetAutoAlignment();expect(f.viewer.view().views.rear).toEqual({yaw:180,pitch:0,fov:120});
});
test('swap and quarter-turns compose rigidly and preserve up; source changes clear manual alignment',()=>{
    const f=fixture();f.viewer.setMode('both');f.viewer.setMount({yaw:23,pitch:12,roll:-90});
    const before=rotationMatrix(23,12,-90);
    f.viewer.swapSides();const swapped=f.uniforms.mount,expected=composeRotations(before,rotationMatrix(180));
    expected.forEach((v,i)=>expect(swapped[i]).toBeCloseTo(v,12));expect(f.viewer.view().manual).toBe(true);
    f.viewer.swapSides();before.forEach((v,i)=>expect(f.uniforms.mount[i]).toBeCloseTo(v,12));
    for(let i=0;i<4;i++)f.viewer.rollBy(90);before.forEach((v,i)=>expect(f.uniforms.mount[i]).toBeCloseTo(v,12));
    f.viewer.invalidateOrientation();expect(f.viewer.view().manual).toBe(false);expect(f.viewer.heading()).toEqual({yaw:0,pitch:0,roll:0});
});
test('camera up automatically aligns both views, never overrides a drag, and Reset resumes latest auto',()=>{
    const f=fixture();f.viewer.setMode('both');
    const report=(up,t=1000)=>({profile:'x5-fisheye-56-v1',status:'ready',up,cameraTimeMs:t,alignmentTimeMs:t});
    f.viewer.applyCameraUp(report([1,0,0]));f.uniforms.mount.slice(3,6).forEach((v,i)=>expect(v).toBeCloseTo([1,0,0][i],12));
    expect(f.viewer.view().manual).toBe(false);expect(f.viewer.confirmOrientation).toBeUndefined();
    f.canvas.dispatchEvent(Object.assign(new Event('keydown'),{key:'ArrowRight'}));const manual=f.viewer.heading();
    f.viewer.applyCameraUp(report([0,1,0],2000));expect(f.viewer.heading()).toEqual(manual);
    f.viewer.resetAutoAlignment();expect(f.viewer.heading()).toEqual({yaw:0,pitch:0,roll:0});
    expect(f.viewer.view().views.front).toEqual({yaw:0,pitch:0,fov:100});
    f.viewer.applyCameraUp(report([1,0,0],3000));f.viewer.applyCameraUp(null);
    expect(f.viewer.heading()).toEqual({yaw:0,pitch:0,roll:0});expect(f.viewer.view().cameraLevel).toBe('unavailable');
    expect(f.calls.filter(c=>c[0]==='texImage2D')).toHaveLength(1);
});
