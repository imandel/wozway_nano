import { normalizeCameraUp } from './camera-up.js';
import { lensGeometryForPreview, parseLensOffset } from './projection-math.js';

const strings = ['offsetV1', 'offsetV2', 'offsetV3', 'offsetV6', 'stabOffset'];
const integers = ['state', 'detectedType', 'srcWidth', 'srcHeight', 'dstWidth', 'dstHeight', 'cropOffsetX', 'cropOffsetY', 'previewWidth', 'previewHeight', 'previewFps'];
export const validTrackId = value => typeof value === 'string' && /^TR_[A-Za-z0-9_-]{1,125}$/.test(value);
/** Shared wire boundary. Copy known, bounded fields; never retain arbitrary device objects. */
export function normalizePreviewCalibration(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    /** @type {Record<string, string | number | null>} */
    const result = {};
    for (const key of Object.keys(value)) {
        const v = value[key];
        if (strings.includes(key)) {
            if (!(v === null || typeof v === 'string' && v.length <= 400 && /^[-_.,;: 0-9A-Za-z]*$/.test(v))) return null;
        } else if (integers.includes(key)) {
            if (!Number.isSafeInteger(v) || Math.abs(v) > 100000) return null;
        } else return null;
        result[key] = v;
    }
    return result;
}

/** Do not confuse a separately queried media offset with the active preview's crop/packing. */
export function previewOptics(value) {
    const c = normalizePreviewCalibration(value);
    const generic = reason => ({ geometry: null, label: `Generic optics · ${reason}` });
    if (!c) return generic('no preview calibration');
    const parsed = parseLensOffset(c.offsetV1);
    if (!parsed) return generic('SDK metadata retained; unsupported/missing V1 offset');
    // Crop coordinates are per-lens on observed X5 streams, NOT packed-frame pixels. No
    // established contract for crop-offset origin or rotations baked into pixels: never guess.
    if (!(c.srcWidth > 0 && c.srcHeight > 0 && c.dstWidth === c.srcWidth && c.dstHeight === c.srcHeight && c.cropOffsetX === 0 && c.cropOffsetY === 0))
        return generic('SDK crop unknown/unsupported');
    const perLens = c.srcWidth * 2 === parsed.width && c.srcHeight === parsed.height;
    const packed = c.srcWidth === parsed.width && c.srcHeight === parsed.height;
    if (!(perLens || packed) || parsed.width !== parsed.height * 2)
        return generic('SDK reference/packing mismatch');
    return { geometry: lensGeometryForPreview(c.offsetV1), label: 'SDK V1 circles · approximate optics; distortion/rotation not applied' };
}

/** A saved preview only uses metadata explicitly pinned to its exact phone video publication. */
export function savedPreviewCalibration(record) {
    const p = record?.previewProjection;
    if (p?.version !== 1 || !Number.isFinite(p.streamStartTime) || p.streamStartTime <= 0 || p.changed !== false || !validTrackId(p.videoTrackId) || p.videoTrackId !== record.videoTrackId || p.streamStartTime !== record.streamStartTime) return null;
    return normalizePreviewCalibration(p.calibration);
}

/** Control snapshot freshness is server-receive based, not a phone-clock comparison. */
export function previewDeviceState(previous, message) {
    if (['device_connected', 'device_disconnected', 'control_disconnected'].includes(message.type)) return null;
    if (message.type === 'state_snapshot') {
        const age = message.timestamp - message.stateReceivedAt;
        if (!message.deviceConnected || !Number.isFinite(message.timestamp) || !Number.isFinite(message.stateReceivedAt) || !Number.isFinite(age) || age < 0 || age > 15000) return null;
        return previewDeviceState(null, message.deviceState ?? {});
    }
    if (message.type !== 'device_state') return previous;
    if (message.camera !== 'connected' || !['live', 'starting'].includes(message.stream) || !validTrackId(message.videoTrackId)) return null;
    return { videoTrackId: message.videoTrackId, streamStartTime: message.streamStartTime, calibration: normalizePreviewCalibration(message.calibration), cameraUp: Number.isFinite(message.streamStartTime) && message.streamStartTime > 0 ? normalizeCameraUp(message.cameraUp) : null };
}
