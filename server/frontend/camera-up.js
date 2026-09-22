// Camera-derived SETUP alignment, not phone gravity or frame-exact stabilization.
export const CAMERA_UP_PROFILE = 'x5-fisheye-56-v1';
const fields = ['profile','status','up','cameraTimeMs','alignmentTimeMs'];
const time = v => Number.isSafeInteger(v) && v >= 0;
export function normalizeCameraUp(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !fields.includes(k)) ||
        value.profile !== CAMERA_UP_PROFILE || !['waiting','ready','moving','stale','invalid','unsupported'].includes(value.status)) return null;
    const { status, up, cameraTimeMs, alignmentTimeMs } = value;
    if (!(cameraTimeMs === null || time(cameraTimeMs)) || !(alignmentTimeMs === null || time(alignmentTimeMs))) return null;
    if (up !== null && !(Array.isArray(up) && up.length === 3 && up.every(Number.isFinite) && Math.abs(Math.hypot(...up)-1) < .001)) return null;
    if ((up === null) !== (alignmentTimeMs === null) || up !== null && (!time(cameraTimeMs) || alignmentTimeMs > cameraTimeMs)) return null;
    if (status === 'ready' && up === null || !['ready','moving'].includes(status) && up !== null) return null;
    return { profile: CAMERA_UP_PROFILE, status, up: up?.slice() ?? null, cameraTimeMs, alignmentTimeMs };
}
const dot = (a,b) => a.reduce((s,v,i) => s+v*b[i],0);
const unit = a => { const n=Math.hypot(...a); return a.map(v=>v/n); };
/** One rigid frame, opposite centers. Prefer physical lens axis, not a world/road heading.
 * Hysteresis avoids toggling axes near a vertical lens; sign continuity is free because
 * Front and Back are interchangeable. Unknown/zero vectors never reach shader uniforms. */
export function cameraLevelBasis(up, previous = null) {
    if (!Array.isArray(up) || up.length !== 3 || !up.every(Number.isFinite) || Math.hypot(...up) < 1e-6) return null;
    up = unit(up);
    const horizontal = axis => axis.map((v,i) => v-up[i]*dot(axis,up));
    const lens = horizontal([0,0,1]);
    const alternate = Math.hypot(...lens) < (previous?.alternate ? .45 : .3);
    let heading = unit(alternate ? horizontal([1,0,0]) : lens);
    if (previous && dot(heading,previous.matrix.slice(6,9)) < 0) heading=heading.map(v=>-v);
    const right = [up[1]*heading[2]-up[2]*heading[1],up[2]*heading[0]-up[0]*heading[2],up[0]*heading[1]-up[1]*heading[0]];
    return { matrix: [...right,...up,...heading], alternate };
}
