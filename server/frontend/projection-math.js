// Approximate equidistant, side-by-side lenses. This is NOT factory stitching.
export const DEFAULT_CALIBRATION = { lensFov: 200, swap: false, mirror: false, rotation: 0 };
export const radians = degrees => degrees * Math.PI / 180;
export function viewRay(x, y, aspect = 1, fov = 90, yaw = 0, pitch = 0) {
    const t = Math.tan(radians(fov) / 2);
    let a = x * aspect * t, b = y * t, c = 1;
    const n = Math.hypot(a, b, c); a /= n; b /= n; c /= n;
    const p = radians(pitch), q = radians(yaw);
    const yy = b * Math.cos(p) + c * Math.sin(p), zz = c * Math.cos(p) - b * Math.sin(p);
    return [a * Math.cos(q) + zz * Math.sin(q), yy, zz * Math.cos(q) - a * Math.sin(q)];
}
// UV origin at bottom-left, matching the GPU's flipped video upload.
export function directionToPackedUV([x, y, z], calibration = DEFAULT_CALIBRATION) {
    const c = { ...DEFAULT_CALIBRATION, ...calibration }, rear = z < 0;
    const theta = Math.acos(Math.min(1, Math.abs(z) / Math.hypot(x, y, z)));
    const radius = theta / radians(c.lensFov / 2), n = Math.hypot(x, y);
    let u = n ? (rear ? -x : x) / n * radius : 0, v = n ? y / n * radius : 0;
    if (c.mirror) u = -u;
    const r = radians(c.rotation), uu = u * Math.cos(r) - v * Math.sin(r);
    v = u * Math.sin(r) + v * Math.cos(r); u = uu;
    const right = rear !== c.swap;
    return { u: (right ? .75 : .25) + u * .25, v: .5 + v * .5, valid: radius <= 1, lens: right ? 'right' : 'left' };
}
