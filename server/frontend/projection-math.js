// Approximate equidistant, side-by-side lenses. This is NOT factory stitching.
export const DEFAULT_CALIBRATION = { lensFov: 200, swap: false, mirror: false, rotation: 0 };
export const radians = degrees => degrees * Math.PI / 180;
export function viewRay(x, y, aspect = 1, fov = 90, yaw = 0, pitch = 0) {
    const t = Math.tan(radians(fov) / 2);
    // Horizontal FoV: resizing changes vertical coverage, not perspective strength.
    let a = x * t, b = y * t / aspect, c = 1;
    const n = Math.hypot(a, b, c); a /= n; b /= n; c /= n;
    const p = radians(pitch), q = radians(yaw);
    const yy = b * Math.cos(p) + c * Math.sin(p), zz = c * Math.cos(p) - b * Math.sin(p);
    return [a * Math.cos(q) + zz * Math.sin(q), yy, zz * Math.cos(q) - a * Math.sin(q)];
}
// Column-major matrices, exactly as uploaded to WebGL. Mount is applied AFTER view direction.
export const wrapDegrees = a => ((a + 180) % 360 + 360) % 360 - 180;
export function rotationMatrix(yaw = 0, pitch = 0, roll = 0) {
    const q = radians(yaw), p = radians(pitch), r = radians(roll);
    const cq = Math.cos(q), sq = Math.sin(q), cp = Math.cos(p), sp = Math.sin(p), cr = Math.cos(r), sr = Math.sin(r);
    return [cq*cr-sq*sp*sr, cp*sr, -sq*cr-cq*sp*sr,
        -cq*sr-sq*sp*cr, cp*cr, sq*sr-cq*sp*cr, sq*cp, sp, cq*cp];
}
export function transformRay(m, [x, y, z]) {
    return [m[0]*x+m[3]*y+m[6]*z, m[1]*x+m[4]*y+m[7]*z, m[2]*x+m[5]*y+m[8]*z];
}
export function composeRotations(a, b) {
    return [0, 3, 6].flatMap(i => transformRay(a, b.slice(i, i+3)));
}
export function rotationAngles(m) {
    const pitch = Math.asin(Math.max(-1, Math.min(1, m[7]))) * 180 / Math.PI;
    // At a pole yaw and roll are not individually observable. Preserve the matrix with roll=0.
    const pole = Math.abs(m[7]) > 1 - 1e-12;
    return { yaw: wrapDegrees(Math.atan2(pole ? -m[2] : m[6], pole ? m[0] : m[8]) * 180 / Math.PI),
        pitch, roll: pole ? 0 : wrapDegrees(Math.atan2(m[1], m[4]) * 180 / Math.PI) };
}
// UV origin at bottom-left, matching the GPU's flipped video upload.
export function directionToPackedUV([x, y, z], calibration = DEFAULT_CALIBRATION, geometry = null, sourceAspect = 2, preferredHemisphere = null) {
    const c = { ...DEFAULT_CALIBRATION, ...calibration }, n3 = Math.hypot(x, y, z);
    let rear = z < 0, theta = Math.acos(Math.min(1, Math.abs(z) / n3));
    // The cabin lens includes overlap beyond 90°. Prefer one lens through its support
    // rather than switching abruptly at the equator. Fall back to the other lens outside its approximate angular support.
    if (preferredHemisphere === 'front' || preferredHemisphere === 'rear') {
        const preferredRear = preferredHemisphere === 'rear';
        const preferredTheta = Math.acos(Math.max(-1, Math.min(1, (preferredRear ? -z : z) / n3)));
        if (preferredTheta <= radians(c.lensFov / 2)) { rear = preferredRear; theta = preferredTheta; }
    }
    const radius = theta / radians(c.lensFov / 2), n = Math.hypot(x, y);
    let u = n ? (rear ? -x : x) / n * radius : 0, v = n ? y / n * radius : 0;
    if (c.mirror) u = -u;
    const r = radians(c.rotation), uu = u * Math.cos(r) - v * Math.sin(r);
    v = u * Math.sin(r) + v * Math.cos(r); u = uu;
    const right = rear !== c.swap;
    const lens = geometry?.[right ? 1 : 0] ?? { cx: right ? .75 : .25, cy: .5, radius: .25 };
    const packedU = lens.cx + u * lens.radius, packedV = lens.cy + v * lens.radius * sourceAspect;
    return { u: packedU, v: packedV, valid: radius <= 1 && packedU >= 0 && packedU <= 1 && packedV >= 0 && packedV <= 1, lens: right ? 'right' : 'left' };
}

// Repeatable perspective presets, not a fitted optical model or detected cabin pose.
// 4:3 framing is constant whether shown alone or in Both. Mount sets their shared axes.
export const VIEW_PRESETS = Object.freeze({
    front: Object.freeze({ yaw: 0, pitch: 0, fov: 100 }),
    rear: Object.freeze({ yaw: 180, pitch: 0, fov: 120 }),
});
/** Integer 4:3 viewports keep BOTH angular dimensions stable at every window size. */
export function projectionPanes(mode, width, height) {
    const full = { x: 0, y: 0, width, height };
    const fit = (kind, x, available) => {
        const unit = Math.floor(Math.min(available / 4, height / 3));
        return { kind, x: x + Math.floor((available - unit * 4) / 2), y: Math.floor((height - unit * 3) / 2), width: unit * 4, height: unit * 3 };
    };
    if (mode === 'front' || mode === 'rear') return [fit(mode, 0, width)];
    if (mode === 'both') {
        const half = Math.floor(width / 2);
        return [fit('front', 0, half), fit('rear', width - half, half)];
    }
    return [{ ...full, kind: mode }];
}

/**
 * Decode the camera's own lens offset string.
 *
 * Observed on an X5 (firmware v1.11.10); not a qualified optical model: a lens count, then per lens a circle radius,
 * centre x, centre y and three small rotations, then the reference frame size the values describe.
 * Everything is in sensor pixels, which is not the space the preview arrives in.
 */
export function parseLensOffset(offset) {
    if (typeof offset !== 'string' || offset.length > 400) return null;
    const tokens = offset.split('_');
    // Only the observed V1 shape; never reinterpret V2/V3 coefficients as circle fields.
    if (![15,16].includes(tokens.length) || tokens.some(t => !t.trim())) return null;
    const f = tokens.map(Number);
    if (f.some(n => !Number.isFinite(n))) return null;
    if (f[0] !== 2) return null;                       // two lenses, or we do not understand it
    const lens = o => ({ radius: f[o], cx: f[o + 1], cy: f[o + 2], rx: f[o + 3], ry: f[o + 4], rz: f[o + 5] });
    const lenses = [lens(1), lens(7)];
    const width = f[13], height = f[14];
    if (!(width > 0 && height > 0)) return null;
    for (const l of lenses)
        if (!(l.radius > 0 && l.cx > 0 && l.cy > 0 && l.cx <= width && l.cy <= height && l.radius <= width / 2)) return null;
    return { lenses, width, height };
}

/**
 * Normalize the reported reference-space circles to packed-frame fractions.
 *
 * Assumes preview packing scales the reported reference frame without cropping. That mapping and
 * the distortion/rotation fields still require qualification. The observed offset string differs
 * from nominal centred circles; that alone does not prove correspondence with decoded image support.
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
// Shortest-path blend between two rotations (column-major), t in [0, 1]: exact at both ends.
const quatFrom = m => {
    const e = (r, c) => m[c * 3 + r], tr = e(0, 0) + e(1, 1) + e(2, 2);
    let q;
    if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; q = [s / 4, (e(2, 1) - e(1, 2)) / s, (e(0, 2) - e(2, 0)) / s, (e(1, 0) - e(0, 1)) / s]; }
    else if (e(0, 0) > e(1, 1) && e(0, 0) > e(2, 2)) { const s = Math.sqrt(1 + e(0, 0) - e(1, 1) - e(2, 2)) * 2; q = [(e(2, 1) - e(1, 2)) / s, s / 4, (e(0, 1) + e(1, 0)) / s, (e(0, 2) + e(2, 0)) / s]; }
    else if (e(1, 1) > e(2, 2)) { const s = Math.sqrt(1 + e(1, 1) - e(0, 0) - e(2, 2)) * 2; q = [(e(0, 2) - e(2, 0)) / s, (e(0, 1) + e(1, 0)) / s, s / 4, (e(1, 2) + e(2, 1)) / s]; }
    else { const s = Math.sqrt(1 + e(2, 2) - e(0, 0) - e(1, 1)) * 2; q = [(e(1, 0) - e(0, 1)) / s, (e(0, 2) + e(2, 0)) / s, (e(1, 2) + e(2, 1)) / s, s / 4]; }
    const n = Math.hypot(...q); return q.map(v => v / n);
};
const matrixFrom = ([w, x, y, z]) => [
    1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y),
    2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x),
    2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)];
export function slerpRotation(a, b, t) {
    if (t <= 0) return a.slice(); if (t >= 1) return b.slice();
    const qa = quatFrom(a); let qb = quatFrom(b);
    let dot = qa.reduce((s, v, i) => s + v * qb[i], 0);
    if (dot < 0) { qb = qb.map(v => -v); dot = -dot; } // The shorter of the two arcs.
    if (dot > 0.9995) { const q = qa.map((v, i) => v + (qb[i] - v) * t), n = Math.hypot(...q); return matrixFrom(q.map(v => v / n)); }
    const angle = Math.acos(Math.min(1, dot)), sin = Math.sin(angle);
    const wa = Math.sin((1 - t) * angle) / sin, wb = Math.sin(t * angle) / sin;
    return matrixFrom(qa.map((v, i) => wa * v + wb * qb[i]));
}

// ---------------------------------------------------------------------------------------------
// Directions for analysis overlays (docs/frame-stamp.md §3): [yaw, pitch] in degrees in the
// camera frame used above (x right, y up, z = front lens axis; yaw 0/pitch 0 = front, yaw 180 = back).
// Must match wizbots/wozway.py (pixel_to_direction / direction_to_pixel).

/** Unit vector for [yaw, pitch] degrees; same convention as rotationMatrix(yaw, pitch) applied to +z. */
export function directionFromAngles(yaw, pitch, out = [0, 0, 0]) {
    const q = radians(yaw), p = radians(pitch), cp = Math.cos(p);
    out[0] = cp * Math.sin(q); out[1] = Math.sin(p); out[2] = cp * Math.cos(q);
    return out;
}
export function anglesFromDirection([x, y, z]) {
    const n = Math.hypot(x, y, z) || 1;
    return [Math.atan2(x, z) * 180 / Math.PI, Math.asin(Math.max(-1, Math.min(1, y / n))) * 180 / Math.PI];
}
/** m^T · v: the inverse of transformRay for a rotation. */
export function inverseTransformRay(m, [x, y, z], out = [0, 0, 0]) {
    out[0] = m[0]*x+m[1]*y+m[2]*z; out[1] = m[3]*x+m[4]*y+m[5]*z; out[2] = m[6]*x+m[7]*y+m[8]*z;
    return out;
}
/**
 * Inverse of directionToPackedUV: packed UV (origin bottom-left) → unit camera-frame direction, or null
 * outside both lens circles. The point belongs to the lens whose circle it is nearest the centre of.
 */
export function packedUVToDirection(u, v, calibration = DEFAULT_CALIBRATION, geometry = null, sourceAspect = 2) {
    const c = { ...DEFAULT_CALIBRATION, ...calibration };
    let best = null;
    for (const right of [false, true]) {
        const lens = geometry?.[right ? 1 : 0] ?? { cx: right ? .75 : .25, cy: .5, radius: .25 };
        let lu = (u - lens.cx) / lens.radius, lv = (v - lens.cy) / (lens.radius * sourceAspect);
        const radius = Math.hypot(lu, lv);
        if (radius <= 1 && (!best || radius < best.radius)) best = { right, lu, lv, radius };
    }
    if (!best) return null;
    const r = radians(c.rotation);
    // Undo rotation, then mirror (forward order: mirror, then rotate).
    let lu = best.lu * Math.cos(r) + best.lv * Math.sin(r);
    const lv = -best.lu * Math.sin(r) + best.lv * Math.cos(r);
    if (c.mirror) lu = -lu;
    const rear = best.right !== c.swap, theta = best.radius * radians(c.lensFov / 2), s = Math.sin(theta);
    if (best.radius < 1e-12) return [0, 0, rear ? -1 : 1];
    return [(rear ? -lu : lu) / best.radius * s, lv / best.radius * s, (rear ? -1 : 1) * Math.cos(theta)];
}

/**
 * Where camera-frame direction `d` appears on the projection canvas, in backing pixels with the origin at
 * the TOP-left (canvas 2D convention), or null when it is behind the view / outside the lens model.
 * `pane` is a projectionPanes() entry (GL viewport, origin bottom-left). `view` carries what the shader
 * used for that pane: mount, look (column-major), fov (degrees), calibration, geometry, sourceAspect,
 * canvasHeight. Same math as FRAGMENT_SHADER, inverted.
 */
export function projectToPane(d, pane, view, out = [0, 0]) {
    let uvx, uvy;
    if (pane.kind === 'raw') {
        const p = directionToPackedUV(d, view.calibration, view.geometry, view.sourceAspect);
        if (!p.valid) return null;
        const scale = (pane.width / pane.height) / view.sourceAspect;
        uvx = (p.u - .5) / Math.max(scale, 1) + .5;
        uvy = (p.v - .5) / Math.max(1 / scale, 1) + .5;
    } else {
        const m = view.mount, l = view.look, x = d[0], y = d[1], z = d[2];
        // ray = look^T · mount^T · d
        const a = m[0]*x+m[1]*y+m[2]*z, b = m[3]*x+m[4]*y+m[5]*z, c = m[6]*x+m[7]*y+m[8]*z;
        const rx = l[0]*a+l[1]*b+l[2]*c, ry = l[3]*a+l[4]*b+l[5]*c, rz = l[6]*a+l[7]*b+l[8]*c;
        if (!(rz > 1e-3 * Math.hypot(rx, ry, rz))) return null;
        const t = Math.tan(radians(view.fov) / 2);
        uvx = (rx / rz / t + 1) / 2;
        uvy = (ry / rz / (t * pane.height / pane.width) + 1) / 2;
    }
    out[0] = pane.x + uvx * pane.width;
    out[1] = view.canvasHeight - (pane.y + uvy * pane.height);
    return out;
}
