import { DEFAULT_CALIBRATION, radians } from './projection-math.js';

const HEADING_KEY = 'wozway-mount-heading';
const NO_HEADING = () => ({ yaw: 0, pitch: 0, frontRoll: 0, rearRoll: 0 });
export function loadHeading(storage = globalThis.localStorage) {
    try {
        const raw = JSON.parse(storage?.getItem(HEADING_KEY) ?? 'null');
        const yaw = Number(raw?.yaw), pitch = Number(raw?.pitch);
        const frontRoll = Number(raw?.frontRoll ?? raw?.roll ?? 0), rearRoll = Number(raw?.rearRoll ?? 0);
        // A stored heading is only usable if it is a real angle; anything else means no heading.
        if (![yaw, pitch, frontRoll, rearRoll].every(Number.isFinite) || Math.abs(pitch) > 89) return NO_HEADING();
        const wrap = a => ((a % 360) + 360) % 360;
        return { yaw: wrap(yaw), pitch, frontRoll: wrap(frontRoll), rearRoll: wrap(rearRoll) };
    } catch { return NO_HEADING(); }
}
export function saveHeading(heading, storage = globalThis.localStorage) {
    try { storage?.setItem(HEADING_KEY, JSON.stringify({ yaw: heading.yaw, pitch: heading.pitch, frontRoll: heading.frontRoll ?? 0, rearRoll: heading.rearRoll ?? 0 })); } catch { /* memory only */ }
}

export const VERTEX_SHADER = `attribute vec2 position; varying vec2 uv; void main(){uv=position*.5+.5;gl_Position=vec4(position,0.,1.);}`;
export const FRAGMENT_SHADER = `precision highp float;
varying vec2 uv; uniform sampler2D source; uniform vec2 viewport; uniform vec2 sourceSize;
uniform float mode; uniform float yaw; uniform float pitch; uniform float frontRoll; uniform float rearRoll; uniform float fov; uniform float lensFov;
uniform float swapLens; uniform float mirrorLens; uniform float rotation;
uniform vec3 lensLeft; uniform vec3 lensRight;   // centre and radius as fractions of the packed frame
void main(){
 vec2 sampleUV=uv;
 if(mode>1.5){
  // Stacked: upper half looks forward, lower half looks back, each its own rectilinear view.
  bool lower=uv.y<.5;
  vec2 pane=vec2(uv.x,fract(uv.y*2.));
  vec2 screen=(pane*2.-1.)*vec2(viewport.x/(viewport.y*.5),1.)*tan(fov*.5);
  vec3 d=normalize(vec3(screen,1.));
  d=vec3(d.x,d.y*cos(pitch)+d.z*sin(pitch),d.z*cos(pitch)-d.y*sin(pitch));
  if(lower) d=vec3(-d.x,d.y,-d.z);
  bool rear=d.z<0.; float theta=acos(clamp(abs(d.z),0.,1.)); float radius=theta/(lensFov*.5);
  if(radius>1.){gl_FragColor=vec4(.08,.08,.08,1.);return;}
  vec2 p=vec2(rear?-d.x:d.x,d.y); p=length(p)>.000001?normalize(p)*radius:vec2(0.);
  p.x*=mirrorLens>.5?-1.:1.;
  p=vec2(p.x*cos(rotation)-p.y*sin(rotation),p.x*sin(rotation)+p.y*cos(rotation));
  float lensRoll=rear?rearRoll:frontRoll;
  p=vec2(p.x*cos(lensRoll)-p.y*sin(lensRoll),p.x*sin(lensRoll)+p.y*cos(lensRoll));
  bool right=rear!=(swapLens>.5);
  vec3 lens=right?lensRight:lensLeft;
  sampleUV=vec2(lens.x,lens.y)+p*lens.z*vec2(1.,sourceSize.x/sourceSize.y);
 }else if(mode<.5){
  float scale=(viewport.x/viewport.y)/(sourceSize.x/sourceSize.y);
  sampleUV=vec2((uv.x-.5)*max(scale,1.)+.5,(uv.y-.5)*max(1./scale,1.)+.5);
  if(any(lessThan(sampleUV,vec2(0.)))||any(greaterThan(sampleUV,vec2(1.)))){gl_FragColor=vec4(.035,.045,.04,1.);return;}
 }else{
  vec2 screen=(uv*2.-1.)*vec2(viewport.x/viewport.y,1.)*tan(fov*.5);
  vec3 d=normalize(vec3(screen,1.));
  d=vec3(d.x,d.y*cos(pitch)+d.z*sin(pitch),d.z*cos(pitch)-d.y*sin(pitch));
  d=vec3(d.x*cos(yaw)+d.z*sin(yaw),d.y,d.z*cos(yaw)-d.x*sin(yaw));
  bool rear=d.z<0.; float theta=acos(clamp(abs(d.z),0.,1.)); float radius=theta/(lensFov*.5);
  if(radius>1.){gl_FragColor=vec4(.08,.08,.08,1.);return;}
  vec2 p=vec2(rear?-d.x:d.x,d.y); p=length(p)>.000001?normalize(p)*radius:vec2(0.);
  p.x*=mirrorLens>.5?-1.:1.;
  p=vec2(p.x*cos(rotation)-p.y*sin(rotation),p.x*sin(rotation)+p.y*cos(rotation));
  float lensRoll=rear?rearRoll:frontRoll;
  p=vec2(p.x*cos(lensRoll)-p.y*sin(lensRoll),p.x*sin(lensRoll)+p.y*cos(lensRoll));
  bool right=rear!=(swapLens>.5);
  vec3 lens=right?lensRight:lensLeft;
  sampleUV=vec2(lens.x,lens.y)+p*lens.z*vec2(1.,sourceSize.x/sourceSize.y);
 }
 vec2 texel=1./sourceSize;
 gl_FragColor=.25*(texture2D(source,sampleUV+texel*vec2(.19,.43))
                  +texture2D(source,sampleUV+texel*vec2(-.43,.19))
                  +texture2D(source,sampleUV+texel*vec2(-.19,-.43))
                  +texture2D(source,sampleUV+texel*vec2(.43,-.19)));
}`;

// One decoded source; no second video element, canvas copy, CPU projection or animation timer.
export function createPackedViewer(video, canvas, { onFrame = () => {}, onError = () => {} } = {}) {
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL unavailable');
    const shaders = [];
    function shader(type, text) {
        const s = gl.createShader(type); shaders.push(s); gl.shaderSource(s, text); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Projection shader unavailable');
        return s;
    }
    const program = gl.createProgram();
    gl.attachShader(program, shader(gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, FRAGMENT_SHADER)); gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Projection unavailable');
    gl.useProgram(program);
    const buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, 'position'); gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const texture = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    const locations = Object.fromEntries(['source','viewport','sourceSize','mode','yaw','pitch','frontRoll','rearRoll','fov','lensFov','swapLens','mirrorLens','rotation','lensLeft','lensRight'].map(k => [k, gl.getUniformLocation(program, k)]));
    const heading = loadHeading();
    const state = { mode: 'raw', yaw: 0, pitch: 0, frontRoll: 0, rearRoll: 0, autoFrontRoll: 0, autoRearRoll: 0, levelled: false, fov: 90, ...DEFAULT_CALIBRATION };
    let disposed = false, callback = null, uploaded = false, dirty = true, drag = null, failed = false;
    const events = new AbortController();
    const listen = (target, name, fn, options = {}) => target.addEventListener(name, fn, { ...options, signal: events.signal });
    function draw() {
        if (disposed || failed || document.hidden) return;
        if (dirty && video.readyState >= 2 && video.videoWidth) {
            try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video); uploaded = true; dirty = false; }
            catch { failed = true; onError('Video texture unavailable. Check browser GPU and source permissions.'); return; }
        }
        if (!uploaded) { gl.clearColor(.035, .045, .04, 1); gl.clear(gl.COLOR_BUFFER_BIT); return; }
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.uniform1i(locations.source, 0); gl.uniform2f(locations.viewport, canvas.width, canvas.height);
        gl.uniform2f(locations.sourceSize, video.videoWidth || 2, video.videoHeight || 1);
        // Default: circle centred in its half, radius a quarter of the packed width, as before.
        const left = state.lensLeft ?? { cx: 0.25, cy: 0.5, radius: 0.25 };
        const right = state.lensRight ?? { cx: 0.75, cy: 0.5, radius: 0.25 };
        gl.uniform3f(locations.lensLeft, left.cx, left.cy, left.radius);
        gl.uniform3f(locations.lensRight, right.cx, right.cy, right.radius);
        for (const [key, value] of Object.entries({ mode: state.mode === 'raw' ? 0 : state.mode === 'both' ? 2 : 1, yaw: radians(state.yaw + heading.yaw), pitch: radians(state.pitch + heading.pitch), frontRoll: radians(state.frontRoll + heading.frontRoll + (state.autoFrontRoll ?? 0)), rearRoll: radians(state.rearRoll + heading.rearRoll + (state.autoRearRoll ?? 0)), fov: radians(state.fov), lensFov: radians(state.lensFov), swapLens: +state.swap, mirrorLens: +state.mirror, rotation: radians(state.rotation) })) gl.uniform1f(locations[key], value);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    function resize() {
        const box = canvas.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
        // Also cap total dimension on very large displays.
        const scale = Math.min(dpr, 2560 / Math.max(box.width, box.height, 1));
        canvas.width = Math.max(1, Math.round(box.width * scale)); canvas.height = Math.max(1, Math.round(box.height * scale)); draw();
    }
    function frame(now, metadata) {
        callback = null; if (disposed) return;
        dirty = true; draw(); onFrame({ at: now, mediaTime: metadata.mediaTime, presentedFrames: metadata.presentedFrames }); schedule();
    }
    function schedule() { if (!disposed && !failed && !document.hidden && callback === null && video.requestVideoFrameCallback) callback = video.requestVideoFrameCallback(frame); }
    function cancel() { if (callback !== null) video.cancelVideoFrameCallback(callback); callback = null; }
    listen(video, 'loadeddata', () => { dirty = true; draw(); schedule(); });
    listen(video, 'seeked', () => { dirty = true; draw(); });
    listen(video, 'emptied', () => { uploaded = false; dirty = true; draw(); });
    // Event-driven fallback; never a requestAnimationFrame/setInterval render loop.
    if (!video.requestVideoFrameCallback) listen(video, 'timeupdate', () => { dirty = true; draw(); onFrame({ at: performance.now(), mediaTime: video.currentTime }); });
    listen(document, 'visibilitychange', () => { if (document.hidden) cancel(); else { dirty = true; resize(); schedule(); } });
    listen(window, 'resize', resize);
    listen(canvas, 'webglcontextlost', e => { e.preventDefault(); failed = true; cancel(); onError('GPU context lost. Reload this page to restore projection; camera session is unaffected.'); });
    function rollLens(degrees) {
        if (!Number.isFinite(degrees) || state.mode === 'raw') return;
        const facingRear = state.mode === 'rear' || (state.mode === 'sphere' && Math.abs(((state.yaw + heading.yaw) % 360 + 360) % 360 - 180) < 90);
        const key = facingRear ? 'rearRoll' : 'frontRoll';
        state[key] = (((state[key] + degrees) % 360) + 360) % 360; draw();
    }
    function pan(dx, dy) { if (state.mode !== 'sphere') return; state.yaw = (state.yaw + dx) % 360; state.pitch = Math.max(-89, Math.min(89, state.pitch + dy)); draw(); }
    listen(canvas, 'pointerdown', e => { if (state.mode !== 'sphere' || e.button !== 0) return; canvas.focus(); canvas.setPointerCapture(e.pointerId); drag = { id: e.pointerId, x: e.clientX, y: e.clientY }; });
    listen(canvas, 'pointermove', e => { if (!drag || drag.id !== e.pointerId) return; pan((drag.x-e.clientX)*.2, (e.clientY-drag.y)*.2); drag.x=e.clientX; drag.y=e.clientY; });
    for (const name of ['pointerup','pointercancel','lostpointercapture']) listen(canvas, name, () => { drag = null; });
    listen(canvas, 'wheel', e => { if (state.mode === 'raw') return; e.preventDefault(); state.fov = Math.max(35, Math.min(120, state.fov + e.deltaY*.04)); draw(); }, { passive: false });
    listen(canvas, 'keydown', e => {
        const keys = ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','+','=','-','Home','[',']']; if (!keys.includes(e.key)) return; e.preventDefault();
        if (e.key === '[' || e.key === ']') { rollLens(e.key === ']' ? 5 : -5); return; }
        if (e.key === 'Home') { state.yaw = state.mode === 'rear' ? 180 : 0; state.pitch = 0; state.frontRoll = 0; state.rearRoll = 0; state.fov = 90; }
        else if (e.key === '+' || e.key === '=') state.fov = Math.max(35, state.fov-5);
        else if (e.key === '-') state.fov = Math.min(120, state.fov+5);
        else pan(e.key === 'ArrowRight' ? 5 : e.key === 'ArrowLeft' ? -5 : 0, e.key === 'ArrowUp' ? 5 : e.key === 'ArrowDown' ? -5 : 0);
        draw();
    });
    const observer = new ResizeObserver(resize); observer.observe(canvas); resize(); schedule();
    return {
        setMode(mode) { if (!['raw','front','rear','sphere','both'].includes(mode)) return; state.mode = mode; state.yaw = mode === 'rear' ? 180 : 0; state.pitch = 0; draw(); },
        /** Adopt the direction currently being looked at as forward; rear follows automatically. */
        setForward() {
            heading.yaw = (heading.yaw + state.yaw) % 360;
            heading.pitch = Math.max(-89, Math.min(89, heading.pitch + state.pitch));
            const wrap = a => ((a % 360) + 360) % 360;
            heading.frontRoll = wrap(heading.frontRoll + state.frontRoll);
            heading.rearRoll = wrap(heading.rearRoll + state.rearRoll);
            state.yaw = state.mode === 'rear' ? 180 : 0; state.pitch = 0; state.frontRoll = 0; state.rearRoll = 0;
            saveHeading(heading); draw();
            return { ...heading };
        },
        clearForward() { Object.assign(heading, NO_HEADING()); saveHeading(heading); state.yaw = state.mode === 'rear' ? 180 : 0; state.pitch = 0; state.frontRoll = 0; state.rearRoll = 0; draw(); },
        /**
         * Roll the lens currently in view. Front and Rear are unambiguous; Both rolls the front
         * (roll the rear from Rear); Sphere rolls whichever lens the centre of view faces.
         */
        rollBy: rollLens,
        heading: () => ({ ...heading }),
        zoom(delta) { state.fov = Math.max(35, Math.min(120, state.fov + delta)); draw(); },
        /**
         * Level from the camera's own gravity. Front and rear see the same roll with opposite
         * handedness, which is exactly why one shared operator roll could never fix both.
         */
        setCameraLevel(rollDegrees) {
            const usable = Number.isFinite(rollDegrees);
            state.autoFrontRoll = usable ? -rollDegrees : 0;
            state.autoRearRoll = usable ? rollDegrees : 0;
            state.levelled = usable;
            draw();
            return usable;
        },
        levelled: () => state.levelled === true,
        /** Adopt the camera's own circle geometry, in packed-preview pixels. */
        setLensGeometry(geometry) {
            if (!Array.isArray(geometry) || geometry.length !== 2) { state.lensLeft = state.lensRight = null; draw(); return false; }
            const usable = geometry.every(l => Number.isFinite(l?.cx) && Number.isFinite(l?.cy) && l?.radius > 0);
            if (!usable) return false;
            [state.lensLeft, state.lensRight] = geometry;
            draw();
            return true;
        },
        calibrate(value) {
            if (Number.isFinite(value.lensFov)) state.lensFov = Math.max(180, Math.min(240, value.lensFov));
            if (Number.isFinite(value.rotation)) state.rotation = Math.max(-180, Math.min(180, value.rotation));
            if (typeof value.swap === 'boolean') state.swap = value.swap;
            if (typeof value.mirror === 'boolean') state.mirror = value.mirror;
            draw();
        },
        dispose() { disposed = true; cancel(); events.abort(); observer.disconnect(); gl.deleteTexture(texture); gl.deleteBuffer(buffer); gl.deleteProgram(program); shaders.forEach(s => gl.deleteShader(s)); },
    };
}

export function bindProjectionControls(root, viewer) {
    const events = new AbortController();
    root.querySelectorAll('[data-view]').forEach(button => button.addEventListener('click', () => {
        viewer.setMode(button.dataset.view);
        root.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
    }, { signal: events.signal }));
    root.querySelectorAll('[data-zoom]').forEach(button => button.addEventListener('click', () => viewer.zoom(Number(button.dataset.zoom)), { signal: events.signal }));
    root.querySelectorAll('[data-roll]').forEach(button =>
        button.addEventListener('click', () => viewer.rollBy(Number(button.dataset.roll)), { signal: events.signal }));
    const forward = root.querySelector('[data-forward]');
    if (forward) forward.addEventListener('click', () => {
        // Shift-click clears it, so a wrong heading is never a trap.
        const h = forward.dataset.armed === 'clear' ? (viewer.clearForward(), viewer.heading()) : viewer.setForward();
        forward.title = h.yaw || h.pitch || h.frontRoll || h.rearRoll
            ? `Mount ${Math.round(h.yaw)}° yaw, ${Math.round(h.pitch)}° pitch · front roll ${Math.round(h.frontRoll)}°, rear roll ${Math.round(h.rearRoll)}° · shift-click to clear`
            : 'Forward is the camera default';
    }, { signal: events.signal });
    if (forward) forward.addEventListener('pointerdown', e => { forward.dataset.armed = e.shiftKey ? 'clear' : ''; }, { signal: events.signal });
    root.querySelectorAll('[data-calibration]').forEach(input => input.addEventListener('input', () => viewer.calibrate({ [input.dataset.calibration]: input.type === 'checkbox' ? input.checked : Number(input.value) }), { signal: events.signal }));
    return () => events.abort();
}
function calibrationInputs() {
    return `<p>Approximate projection · front = left lens · unstitched · edges are rough near the seam</p><label>Lens FOV <input data-calibration="lensFov" type="number" min="180" max="240" value="200" step="1">°</label><label><input data-calibration="swap" type="checkbox">Swap lenses</label><label><input data-calibration="mirror" type="checkbox">Mirror both lenses</label><label>Lens rotation <input data-calibration="rotation" type="number" min="-180" max="180" value="0" step="1">°</label>`;
}
export function projectionControls({ zoom = true, calibration = true } = {}) {
    return `<div class="projection-modes" role="group" aria-label="Video projection"><button data-view="raw" aria-pressed="true">Raw</button><button data-view="front" aria-pressed="false">Front</button><button data-view="rear" aria-pressed="false">Rear</button><button data-view="both" aria-pressed="false" title="Front and rear unwrapped, stacked">Both</button><button data-view="sphere" aria-pressed="false">Sphere</button><button data-roll="-15" aria-label="Roll view left">⟲</button><button data-roll="15" aria-label="Roll view right">⟳</button><button data-roll="180" title="Flip the lens in view (Front, Rear, or the side the sphere faces)">Flip</button><button data-forward title="Aim the view the way the vehicle points, level it, then set this as forward">Set forward</button>${zoom ? '<button data-zoom="-10" aria-label="Zoom in">+</button><button data-zoom="10" aria-label="Zoom out">−</button>' : ''}</div>
    ${calibration ? '<details class="calibration"><summary>Adjust view</summary>' + calibrationInputs() + '</details>' : ''}`;
}
