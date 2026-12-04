import { DEFAULT_CALIBRATION, radians, rotationMatrix, composeRotations, rotationAngles, wrapDegrees, VIEW_PRESETS, projectionPanes, transformRay, slerpRotation, projectToPane } from './projection-math.js';
import { STAMP_COLUMNS, STAMP_ROWS, stampPitches, decodeStampBlocks } from './frame-stamp.js';

import { normalizeCameraUp, cameraLevelBasis } from './camera-up.js';
import { previewOptics } from './preview-calibration.js';

// Source-bound, memory-only. Old tab-wide mount storage must not override camera IMU.
const NO_HEADING = () => ({ yaw: 0, pitch: 0, roll: 0 });
/** How long a camera re-level takes to glide into place. */
export const EASE_MS = 500;
/** Horizontal FoV bounds per view, in degrees: narrow enough to read a sign, wide enough for the whole cabin. */
const FOV_LIMITS = { sphere: [35, 120], front: [30, 140], rear: [30, 140] };

export const VERTEX_SHADER = `attribute vec2 position; varying vec2 uv; void main(){uv=position*.5+.5;gl_Position=vec4(position,0.,1.);}`;
export const FRAGMENT_SHADER = `precision highp float;
varying vec2 uv; uniform sampler2D source; uniform vec2 viewport; uniform vec2 sourceSize;
uniform float mode; uniform float fov; uniform float lensFov; uniform float preferredLens;
uniform mat3 mount; uniform mat3 look;
uniform float swapLens; uniform float mirrorLens; uniform float rotation;
uniform vec3 lensLeft; uniform vec3 lensRight;
void main(){
 vec2 sampleUV=uv;
 if(mode<.5){
  float scale=(viewport.x/viewport.y)/(sourceSize.x/sourceSize.y);
  sampleUV=vec2((uv.x-.5)*max(scale,1.)+.5,(uv.y-.5)*max(1./scale,1.)+.5);
  if(any(lessThan(sampleUV,vec2(0.)))||any(greaterThan(sampleUV,vec2(1.)))){gl_FragColor=vec4(.035,.045,.04,1.);return;}
 }else{
  vec2 screen=(uv*2.-1.)*vec2(1.,viewport.y/viewport.x)*tan(fov*.5);
  vec3 ray=normalize(vec3(screen,1.));
  vec3 d=mount*look*ray;
  bool rear=d.z<0.; float theta=acos(clamp(abs(d.z),0.,1.));
  if(preferredLens>=0.){
   bool preferredRear=preferredLens>.5;
   float preferredTheta=acos(clamp(preferredRear?-d.z:d.z,-1.,1.));
   if(preferredTheta<=lensFov*.5){rear=preferredRear;theta=preferredTheta;}
  }
  float radius=theta/(lensFov*.5);
  vec2 p=vec2(rear?-d.x:d.x,d.y); p=length(p)>.000001?normalize(p)*radius:vec2(0.);
  p.x*=mirrorLens>.5?-1.:1.;
  p=vec2(p.x*cos(rotation)-p.y*sin(rotation),p.x*sin(rotation)+p.y*cos(rotation));
  bool right=rear!=(swapLens>.5);
  vec3 lens=right?lensRight:lensLeft;
  sampleUV=vec2(lens.x,lens.y)+p*lens.z*vec2(1.,sourceSize.x/sourceSize.y);
  if(radius>1.||any(lessThan(sampleUV,vec2(0.)))||any(greaterThan(sampleUV,vec2(1.)))){gl_FragColor=vec4(.035,.045,.04,1.);return;}
 }
 gl_FragColor=texture2D(source,sampleUV);
}`;

// Frame stamp (docs/frame-stamp.md): one fragment per block of the 8×6 corner grid, averaging 4×4 bilinear
// taps over the block's central half of the texture already uploaded for this frame. 192 bytes read back.
export const STAMP_FRAGMENT_SHADER = `precision highp float;
uniform sampler2D source; uniform vec2 block;
void main(){
 vec2 cell=floor(gl_FragCoord.xy);
 vec2 centre=vec2((cell.x+.5)*block.x,1.-(cell.y+.5)*block.y);
 vec4 sum=vec4(0.);
 for(int i=0;i<4;i++)for(int j=0;j<4;j++)sum+=texture2D(source,centre+(vec2(float(i),float(j))-1.5)*block*.125);
 gl_FragColor=sum/16.;
}`;

// One decoded source; no second video element, canvas copy, CPU projection or animation timer.
// `overlay` (optional): { wantsStamp(), frame(stamp|null), draw(projector|null) } — see analysis-overlay.js.
export function createPackedViewer(video, canvas, { onFrame = () => {}, onError = () => {}, now = () => performance.now(), overlay = null } = {}) {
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
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, FRAGMENT_SHADER)); gl.bindAttribLocation(program, 0, 'position'); gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Projection unavailable');
    gl.useProgram(program);
    const buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, 'position'); gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const texture = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    const locations = Object.fromEntries(['source','viewport','sourceSize','mode','mount','look','preferredLens','fov','lensFov','swapLens','mirrorLens','rotation','lensLeft','lensRight'].map(k => [k, gl.getUniformLocation(program, k)]));
    const heading = NO_HEADING();
    const views = { front: {...VIEW_PRESETS.front}, rear: {...VIEW_PRESETS.rear} };
    let autoBasis = null, upReport = null, upSignature = '', activePane = 'front';
    const state = { mode: 'raw', yaw: 0, pitch: 0, fov: 90, manual: false, optics: previewOptics(null).label, ...DEFAULT_CALIBRATION };
    const subscribers = new Set();
    const snapshot = () => ({ mode: state.mode, fov: fovOf(paneKind()) ?? state.fov, frontFov: views.front.fov, rearFov: views.rear.fov, yaw: state.yaw, pitch: state.pitch, mount: { ...heading }, manual: state.manual, cameraLevel: upReport?.status ?? 'unavailable', alternate: autoBasis?.alternate ?? false, views: structuredClone(views), optics: state.optics });
    const changed = () => { draw(); for (const fn of subscribers) fn(snapshot()); };
    // A camera re-level (after the camera is moved and set down) glides to the new orientation instead of
    // snapping. Drawn per video frame, so no timer: it advances while video plays. Manual edits stay instant.
    let shownMount = null, ease = null;
    function mountNow() {
        const target = rotationMatrix(heading.yaw, heading.pitch, heading.roll);
        if (ease) {
            const t = (now() - ease.start) / ease.ms;
            if (t < 1) return shownMount = slerpRotation(ease.from, target, t * t * (3 - 2 * t));
            ease = null;
        }
        return shownMount = target;
    }
    // Only explicit mount edits pause auto-level; per-view navigation must not.
    const manualAlignmentChanged = () => { state.manual = true; ease = null; changed(); };
    function applyCameraUp(value) {
        const report = normalizeCameraUp(value), signature = JSON.stringify(report);
        if (signature === upSignature) return;
        upSignature = signature; upReport = report;
        autoBasis = report?.up ? cameraLevelBasis(report.up,autoBasis) : null;
        if (!state.manual) {
            const from = shownMount;
            Object.assign(heading,autoBasis ? rotationAngles(autoBasis.matrix) : NO_HEADING());
            // Ease only while frames are arriving; a paused or hidden view applies it at once.
            ease = from && !video.paused && video.readyState >= 2 && !document.hidden ? { from, start: now(), ms: EASE_MS } : null;
        }
        changed();
    }
    function resetAutoAlignment() {
        state.manual = false; ease = null;
        Object.assign(views.front,VIEW_PRESETS.front); Object.assign(views.rear,VIEW_PRESETS.rear);
        Object.assign(heading,autoBasis ? rotationAngles(autoBasis.matrix) : NO_HEADING()); changed();
    }
    // Every projected view zooms: wheel, pinch, +/- and the slider act on the view under the pointer or, in
    // Both, the last one touched. Reset views restores the default FoVs.
    function paneKind() { return state.mode === 'both' ? activePane : state.mode; }
    function fovOf(kind) { return kind === 'sphere' ? state.fov : views[kind]?.fov; }
    function setPaneFov(kind, value) {
        const limits = FOV_LIMITS[kind], look = kind === 'sphere' ? state : views[kind];
        if (!limits || !look || !Number.isFinite(value)) return;
        const next = Math.max(limits[0], Math.min(limits[1], value));
        if (next === look.fov) return;
        look.fov = next; changed();
    }
    function setFov(value) { setPaneFov(paneKind(), value); }
    function zoom(delta, kind = paneKind()) { if (Number.isFinite(delta)) setPaneFov(kind, fovOf(kind) + delta); }
    function resetView() { state.yaw = 0; state.pitch = 0; state.fov = 90; changed(); }
    function setMount(value) {
        for (const key of ['yaw','pitch','roll']) if (Number.isFinite(value[key])) heading[key] = key === 'pitch' ? Math.max(-90, Math.min(90, value[key])) : wrapDegrees(value[key]);
        manualAlignmentChanged();
    }
    let disposed = false, callback = null, uploaded = false, dirty = true, drag = null, failed = false, pixelRatio = 1;
    // Stamp pass: built on first use, disabled for good if the GPU refuses any part of it.
    let stamp = null;
    const stampPixels = new Uint8Array(STAMP_COLUMNS * STAMP_ROWS * 4), stampValues = new Array(STAMP_COLUMNS * STAMP_ROWS).fill(0);
    function stampPass() {
        if (stamp) return stamp.ok ? stamp : null;
        stamp = { ok: false };
        try {
            const p = gl.createProgram(), s = gl.createShader(gl.FRAGMENT_SHADER), v = gl.createShader(gl.VERTEX_SHADER);
            Object.assign(stamp, { program: p, shaders: [s, v] });
            gl.shaderSource(v, VERTEX_SHADER); gl.compileShader(v); gl.shaderSource(s, STAMP_FRAGMENT_SHADER); gl.compileShader(s);
            if (!gl.getShaderParameter(v, gl.COMPILE_STATUS) || !gl.getShaderParameter(s, gl.COMPILE_STATUS)) return null;
            gl.attachShader(p, v); gl.attachShader(p, s); gl.bindAttribLocation(p, 0, 'position'); gl.linkProgram(p);
            if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return null;
            stamp.target = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, stamp.target);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, STAMP_COLUMNS, STAMP_ROWS, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            stamp.framebuffer = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, stamp.framebuffer);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, stamp.target, 0);
            stamp.ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
            stamp.source = gl.getUniformLocation(p, 'source'); stamp.block = gl.getUniformLocation(p, 'block');
        } catch { stamp.ok = false; }
        finally { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.bindTexture(gl.TEXTURE_2D, texture); gl.useProgram(program); }
        return stamp.ok ? stamp : null;
    }
    /** The stamp of the frame just uploaded, or null (none, unreadable, or no GPU support). */
    function readStampAt(pass, pitch) {
        try {
            gl.useProgram(pass.program); gl.bindFramebuffer(gl.FRAMEBUFFER, pass.framebuffer);
            gl.viewport(0, 0, STAMP_COLUMNS, STAMP_ROWS);
            gl.uniform1i(pass.source, 0); gl.uniform2f(pass.block, pitch / video.videoWidth, pitch / video.videoHeight);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            gl.readPixels(0, 0, STAMP_COLUMNS, STAMP_ROWS, gl.RGBA, gl.UNSIGNED_BYTE, stampPixels);
        } catch { return null; }
        finally { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.useProgram(program); }
        // readPixels row 0 is the framebuffer's bottom, which the shader made the sync row.
        for (let i = 0; i < stampValues.length; i++) stampValues[i] = (77 * stampPixels[4*i] + 150 * stampPixels[4*i+1] + 29 * stampPixels[4*i+2] + 128) >> 8;
        return decodeStampBlocks(stampValues, 1);
    }
    let exactPitchFirst = false; // a downscaled Full stream reads at H/60; try what worked last time first
    function readStamp() {
        const pitches = stampPitches(video.videoHeight), pass = pitches.length ? stampPass() : null;
        if (!pass || !video.videoWidth) return null;
        if (exactPitchFirst && pitches.length > 1) pitches.reverse();
        for (const pitch of pitches) {
            const value = readStampAt(pass, pitch);
            if (value !== null) { exactPitchFirst = pitch !== Math.round(pitch); return value; }
        }
        return null;
    }
    // What the overlay needs to put a direction where the shader shows it; rebuilt per draw.
    function projector(mount, drawn) {
        const geometry = state.lensLeft && state.lensRight ? [state.lensLeft, state.lensRight] : null;
        const calibration = { lensFov: state.lensFov, swap: state.swap, mirror: state.mirror, rotation: state.rotation };
        const sourceAspect = (video.videoWidth || 2) / (video.videoHeight || 1);
        return { width: canvas.width, height: canvas.height, pixelRatio, mode: state.mode,
            panes: drawn.map(({ pane, look, fov }) => {
                const view = { mount, look, fov, calibration, geometry, sourceAspect, canvasHeight: canvas.height };
                return { kind: pane.kind, x: pane.x, y: canvas.height - pane.y - pane.height, width: pane.width, height: pane.height,
                    project: (direction, out) => projectToPane(direction, pane, view, out) };
            }) };
    }
    function drawOverlay(value) {
        // An analyzer's drawing must never take the camera view down with it.
        try { overlay?.draw(value); } catch (e) { console.error('Analysis overlay failed:', e); }
    }
    const events = new AbortController();
    const listen = (target, name, fn, options = {}) => target.addEventListener(name, fn, { ...options, signal: events.signal });
    function draw() {
        if (disposed || failed || document.hidden) return;
        if (dirty && video.readyState >= 2 && video.videoWidth) {
            try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video); uploaded = true; dirty = false; }
            catch { failed = true; onError('Video texture unavailable. Check browser GPU and source permissions.'); return; }
            // undefined: a new frame whose stamp was not read (nothing to match it against).
            if (overlay) overlay.frame(overlay.wantsStamp() ? readStamp() : undefined);
        }
        if (!uploaded) { gl.clearColor(.035, .045, .04, 1); gl.clear(gl.COLOR_BUFFER_BIT); drawOverlay(null); return; }
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(.035, .045, .04, 1); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1i(locations.source, 0);
        gl.uniform2f(locations.sourceSize, video.videoWidth || 2, video.videoHeight || 1);
        // Default: circle centred in its half, radius a quarter of the packed width, as before.
        const left = state.lensLeft ?? { cx: 0.25, cy: 0.5, radius: 0.25 };
        const right = state.lensRight ?? { cx: 0.75, cy: 0.5, radius: 0.25 };
        gl.uniform3f(locations.lensLeft, left.cx, left.cy, left.radius);
        gl.uniform3f(locations.lensRight, right.cx, right.cy, right.radius);
        const mount = mountNow();
        gl.uniformMatrix3fv(locations.mount, false, mount);
        for (const [key, value] of Object.entries({ lensFov: radians(state.lensFov), swapLens: +state.swap, mirrorLens: +state.mirror, rotation: radians(state.rotation) })) gl.uniform1f(locations[key], value);
        // Both uses two viewports of ONE texture, not two video decoders or another upload.
        const drawn = [];
        for (const pane of projectionPanes(state.mode, canvas.width, canvas.height)) {
            if (pane.width < 1 || pane.height < 1) continue;
            const preset = views[pane.kind];
            const look = preset ? rotationMatrix(preset.yaw, preset.pitch) : rotationMatrix(state.yaw, state.pitch);
            if (overlay) drawn.push({ pane, look, fov: preset?.fov ?? state.fov });
            const centre = transformRay(mount, transformRay(look, [0, 0, 1]));
            gl.viewport(pane.x, pane.y, pane.width, pane.height);
            gl.uniform2f(locations.viewport, pane.width, pane.height);
            gl.uniformMatrix3fv(locations.look, false, look);
            gl.uniform1f(locations.preferredLens, preset ? (centre[2] < 0 ? 1 : 0) : -1);
            gl.uniform1f(locations.mode, pane.kind === 'raw' ? 0 : 1);
            gl.uniform1f(locations.fov, radians(preset?.fov ?? state.fov));
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        }
        if (overlay) drawOverlay(projector(mount, drawn));
    }
    function resize() {
        const box = canvas.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
        // Also cap total dimension on very large displays.
        const scale = Math.min(dpr, 2560 / Math.max(box.width, box.height, 1));
        canvas.width = Math.max(1, Math.round(box.width * scale)); canvas.height = Math.max(1, Math.round(box.height * scale));
        pixelRatio = box.width > 0 ? canvas.width / box.width : 1; draw();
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
    function rotateMount(rotation) {
        Object.assign(heading, rotationAngles(composeRotations(rotationMatrix(heading.yaw, heading.pitch, heading.roll), rotation))); manualAlignmentChanged();
    }
    function rollBy(degrees) { if (Number.isFinite(degrees) && state.mode !== 'raw') rotateMount(rotationMatrix(0, 0, degrees)); }
    function pan(dx, dy, kind = state.mode === 'both' ? activePane : state.mode) {
        const look = kind === 'sphere' ? state : views[kind];
        if (!look || !Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return;
        const yaw = wrapDegrees(look.yaw + dx), pitch = Math.max(-89, Math.min(89, look.pitch + dy));
        if (yaw === look.yaw && pitch === look.pitch) return;
        look.yaw = yaw; look.pitch = pitch; changed();
    }
    function paneAt(e) {
        const box = canvas.getBoundingClientRect();
        const x = (e.clientX - box.left) * canvas.width / box.width, y = (box.bottom - e.clientY) * canvas.height / box.height;
        return projectionPanes(state.mode, canvas.width, canvas.height).find(p => x >= p.x && x < p.x+p.width && y >= p.y && y < p.y+p.height)?.kind;
    }
    // One pointer drags a view; two (touch) pinch-zoom the view the gesture started on.
    const pointers = new Map(); let pinch = null;
    const spread = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    listen(canvas, 'pointerdown', e => {
        const kind = paneAt(e);
        if (e.button !== 0 || !['front','rear','sphere'].includes(kind)) return;
        if (kind !== 'sphere') activePane = kind;
        canvas.focus(); canvas.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pointers.size === 2) { const target = drag?.kind ?? kind; drag = null; pinch = { kind: target, spread: spread(), fov: fovOf(target) }; }
        else if (pointers.size === 1) drag = { id: e.pointerId, x: e.clientX, y: e.clientY, kind };
    });
    listen(canvas, 'pointermove', e => {
        const p = pointers.get(e.pointerId); if (p) { p.x = e.clientX; p.y = e.clientY; }
        if (pinch && pointers.size === 2) { const now = spread(); if (now > 0 && pinch.spread > 0) setPaneFov(pinch.kind, pinch.fov * pinch.spread / now); return; }
        if (!drag || drag.id !== e.pointerId) return; pan((drag.x-e.clientX)*.2, (e.clientY-drag.y)*.2, drag.kind); drag.x=e.clientX; drag.y=e.clientY;
    });
    for (const name of ['pointerup','pointercancel','lostpointercapture']) listen(canvas, name, e => {
        pointers.delete(e.pointerId);
        if (drag?.id === e.pointerId || pointers.size === 0) drag = null;
        // Lifting one finger of a pinch hands the drag to the one still down.
        if (pinch && pointers.size === 1) { const [[id, p]] = [...pointers]; drag = { id, x: p.x, y: p.y, kind: pinch.kind }; }
        if (pointers.size < 2) pinch = null;
    });
    listen(canvas, 'wheel', e => {
        const kind = paneAt(e);
        if (!['front','rear','sphere'].includes(kind)) return;
        e.preventDefault(); if (kind !== 'sphere') activePane = kind;
        // A trackpad pinch arrives as ctrl+wheel with small deltas.
        zoom(e.deltaY * (e.ctrlKey ? .5 : .04), kind);
    }, { passive: false });
    listen(canvas, 'keydown', e => {
        const keys = ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','+','=','-','Home','[',']']; if (state.mode === 'raw' || !keys.includes(e.key)) return; e.preventDefault();
        if (e.key === '[' || e.key === ']') { rollBy(e.key === ']' ? 1 : -1); return; }
        if (state.mode !== 'sphere') {
            if (e.key === 'Home') resetAutoAlignment();
            else if (e.key === '+' || e.key === '=') zoom(-5);
            else if (e.key === '-') zoom(5);
            else if (e.key.startsWith('Arrow')) pan(e.key === 'ArrowRight' ? 5 : e.key === 'ArrowLeft' ? -5 : 0, e.key === 'ArrowUp' ? 5 : e.key === 'ArrowDown' ? -5 : 0);
            return;
        }
        if (e.key === 'Home') resetView();
        else if (e.key === '+' || e.key === '=') zoom(-5);
        else if (e.key === '-') zoom(5);
        else pan(e.key === 'ArrowRight' ? 5 : e.key === 'ArrowLeft' ? -5 : 0, e.key === 'ArrowUp' ? 5 : e.key === 'ArrowDown' ? -5 : 0);
    });
    const observer = new ResizeObserver(resize); observer.observe(canvas); resize(); schedule();
    return {
        setMode(mode) { if (!['raw','front','rear','sphere','both'].includes(mode)) return; state.mode = mode; if (mode === 'front' || mode === 'rear') activePane = mode; drag = null; changed(); },
        // Compose rotations, never add Euler angles. No jump when adopting the sphere's current view.
        setForward() {
            if (state.mode !== 'sphere') return { ...heading };
            Object.assign(heading, rotationAngles(composeRotations(rotationMatrix(heading.yaw, heading.pitch, heading.roll), rotationMatrix(state.yaw, state.pitch))));
            state.yaw = 0; state.pitch = 0;
            Object.assign(views.front,VIEW_PRESETS.front); Object.assign(views.rear,VIEW_PRESETS.rear);
            manualAlignmentChanged(); return { ...heading };
        },
        clearForward() { Object.assign(heading, NO_HEADING()); state.yaw = 0; state.pitch = 0; manualAlignmentChanged(); },
        setMount, rollBy,
        swapSides() {
            // Exchange look directions, not the shared mount; keep each pane's fixed FoV.
            const front = {...views.front}, rear = {...views.rear};
            Object.assign(views.front,{yaw:rear.yaw,pitch:rear.pitch});
            Object.assign(views.rear,{yaw:front.yaw,pitch:front.pitch});
            changed();
        },
        applyCameraUp, resetAutoAlignment,
        invalidateOrientation() { upReport = null; autoBasis = null; upSignature = ''; resetAutoAlignment(); },
        heading: () => ({ ...heading }),
        view: snapshot,
        subscribe(fn) { subscribers.add(fn); fn(snapshot()); return () => subscribers.delete(fn); },
        setFov, zoom, resetView,
        applyPreviewCalibration(value) {
            const optics = previewOptics(value);
            state.optics = optics.label;
            [state.lensLeft, state.lensRight] = optics.geometry ?? [null, null];
            changed(); return !!optics.geometry;
        },
        /** Optical geometry only: normalized packed-frame fractions, independent of mount/view. */
        setLensGeometry(geometry) {
            if (!Array.isArray(geometry) || geometry.length !== 2) { state.lensLeft = state.lensRight = null; draw(); return false; }
            const usable = geometry.every(l => Number.isFinite(l?.cx) && Number.isFinite(l?.cy) && l.cx >= 0 && l.cx <= 1 && l.cy >= 0 && l.cy <= 1 && Number.isFinite(l.radius) && l.radius > 0 && l.radius <= .5);
            if (!usable) { state.lensLeft = state.lensRight = null; draw(); return false; }
            [state.lensLeft, state.lensRight] = geometry.map(l => ({ ...l }));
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
        dispose() {
            disposed = true; subscribers.clear(); cancel(); events.abort(); observer.disconnect(); gl.deleteTexture(texture); gl.deleteBuffer(buffer); gl.deleteProgram(program); shaders.forEach(s => gl.deleteShader(s));
            if (stamp?.program) { gl.deleteProgram(stamp.program); stamp.shaders.forEach(s => gl.deleteShader(s)); if (stamp.target) gl.deleteTexture(stamp.target); if (stamp.framebuffer) gl.deleteFramebuffer(stamp.framebuffer); }
        },
    };
}

export function bindProjectionControls(root, viewer) {
    const events = new AbortController();
    const bind = (selector, event, fn) => root.querySelectorAll(selector).forEach(el => el.addEventListener(event, e => fn(el, e), { signal: events.signal }));
    bind('[data-view-select]', 'change', el => viewer.setMode(el.value));
    bind('[data-fov]', 'input', el => viewer.setFov(Number(el.value)));
    bind('[data-reset-view]', 'click', () => viewer.resetView());
    bind('[data-swap-sides]', 'click', () => viewer.swapSides());
    bind('[data-reset-auto]', 'click', () => viewer.resetAutoAlignment());
    bind('[data-roll]', 'click', el => viewer.rollBy(Number(el.dataset.roll)));
    bind('[data-mount]', 'change', el => { if (el.value.trim() && el.checkValidity()) viewer.setMount({ [el.dataset.mount]: Number(el.value) }); else el.value = String(viewer.heading()[el.dataset.mount]); });
    bind('[data-forward]', 'click', () => viewer.setForward());
    bind('[data-reset-mount]', 'click', () => viewer.clearForward());
    const unsubscribe = viewer.subscribe?.(state => {
        root.querySelectorAll('[data-view-select]').forEach(el => { el.value = state.mode; });
        root.querySelectorAll('[data-sphere-tools]').forEach(el => { el.hidden = state.mode === 'raw'; });
        root.querySelectorAll('[data-reset-view]').forEach(el => { el.hidden = state.mode !== 'sphere'; });
        root.querySelectorAll('[data-fov]').forEach(el => { el.value = String(state.fov); el.disabled = state.mode === 'raw'; });
        root.querySelectorAll('[data-fov-value]').forEach(el => { el.textContent = Math.round(state.fov) + '°'; });
        root.querySelectorAll('[data-mount]').forEach(el => { el.value = String(Math.round(state.mount[el.dataset.mount] * 10) / 10); });
        root.querySelectorAll('[data-roll]').forEach(el => { el.disabled = state.mode === 'raw'; });
        root.querySelectorAll('[data-forward]').forEach(el => { el.disabled = state.mode !== 'sphere'; });
        const level = state.manual ? 'Manual alignment · use Reset views for auto' : ({ ready: 'Camera level: auto', moving: 'Camera level: held during motion', waiting: 'Camera level: waiting for a quiet hold', stale: 'Camera level: stale', invalid: 'Camera level: invalid IMU', unsupported: 'Camera level: unsupported profile', unavailable: 'Camera level: unavailable' }[state.cameraLevel]);
        root.querySelectorAll('[data-level]').forEach(el => { el.textContent = level + (!state.manual && state.alternate ? ' · side-axis fallback' : ''); });
        root.querySelectorAll('[data-mount-note]').forEach(el => { el.textContent = 'Drag or swap views without disabling auto level. Reset views uses the latest camera level, when available. Front and Back are interchangeable; auto level is setup alignment, not stabilization.'; });
        root.querySelectorAll('[data-optics]').forEach(el => { el.textContent = state.optics; });
    }) ?? (() => {});
    return () => { events.abort(); unsubscribe(); };
}
export function projectionControls() {
    return `<div class="projection-toolbar"><label class="projection-choice">View <select data-view-select aria-label="Video projection"><option value="raw">Raw</option><option value="front">Front</option><option value="rear">Back</option><option value="both">Both</option><option value="sphere">Sphere</option></select></label>
    <details class="projection-adjustments"><summary>Adjust view</summary><div class="projection-adjustment-content"><p data-mount-note></p><div class="mount-actions"><button data-reset-auto title="Restore camera-derived level and opposite default views">Reset views</button><button data-swap-sides>Swap front / back</button></div>
    <div class="projection-sphere-tools" data-sphere-tools hidden><label class="projection-fov">Zoom <input data-fov type="range" min="30" max="140" step="1" value="90" aria-label="Zoom: horizontal field of view of the selected view"><output data-fov-value>90°</output></label><button data-reset-view>Reset Sphere</button></div>
    <details class="projection-alignment"><summary>Manual alignment</summary><div class="mount-actions"><button data-roll="-90" disabled>Rotate −90°</button><button data-roll="90" disabled>Rotate +90°</button><button data-roll="-1" disabled>Level −1°</button><button data-roll="1" disabled>Level +1°</button></div>
    <div class="mount-fields">${['yaw','pitch','roll'].map(k => `<label>${k[0].toUpperCase()+k.slice(1)} <input data-mount="${k}" type="number" min="${k==='pitch'?-90:-180}" max="${k==='pitch'?90:180}" step="any" value="0">°</label>`).join('')}</div><div class="mount-actions"><button data-forward disabled title="Use this Sphere direction as the shared reference for both views">Use view as front</button><button data-reset-mount>Zero manual alignment</button></div><p>Manual alignment pauses auto level until Reset views. Only affects this viewer and source, not the recording.</p></details><p class="projection-optics" data-optics></p></div></details></div><p class="projection-level" data-level role="status">Camera level: unavailable</p>`;
}
