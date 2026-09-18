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

/**
 * Decode the camera's own lens offset string.
 *
 * Format, confirmed against an X5 (firmware v1.11.10): a lens count, then per lens a circle radius,
 * centre x, centre y and three small rotations, then the reference frame size the values describe.
 * Everything is in sensor pixels, which is not the space the preview arrives in.
 */
export function parseLensOffset(offset) {
    if (typeof offset !== 'string' || offset.length > 400) return null;
    const f = offset.split('_').map(Number);
    if (f.length < 15 || f.some(n => !Number.isFinite(n))) return null;
    if (f[0] !== 2) return null;                       // two lenses, or we do not understand it
    const lens = o => ({ radius: f[o], cx: f[o + 1], cy: f[o + 2], rx: f[o + 3], ry: f[o + 4], rz: f[o + 5] });
    const lenses = [lens(1), lens(7)];
    const width = f[13], height = f[14];
    if (!(width > 0 && height > 0)) return null;
    for (const l of lenses)
        if (!(l.radius > 0 && l.cx > 0 && l.cy > 0 && l.cx <= width && l.cy <= height && l.radius <= width)) return null;
    return { lenses, width, height };
}

/**
 * Put the camera's sensor-space circles into the packed preview's own pixels.
 *
 * The preview is a scaled copy of the sensor frame, so geometry must be rescaled before use; the
 * shader previously assumed each circle was exactly centred with radius half the frame height,
 * which is wrong by a few pixels in centre and four in radius on a real X5.
 */
export function lensGeometryForPreview(offset) {
    const parsed = parseLensOffset(offset);
    if (!parsed) return null;
    // Fractions of the packed frame, not pixels: congestion control rescales the stream mid-session
    // (1280 to 960 and back), and geometry pinned to one size is 80px of centre error at another.
    return parsed.lenses.map(l => ({
        cx: l.cx / parsed.width,
        cy: l.cy / parsed.height,
        radius: l.radius / parsed.width,
        rollDegrees: l.rz,
    }));
}
