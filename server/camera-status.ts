const object = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: any, n = 256) => typeof v === 'string' && v.length <= n;
const number = (v: any) => Number.isFinite(v) && v >= 0;
const uuid = (v: any) => text(v, 36) && /^[a-f0-9-]{36}$/.test(v);
const optional = (v: any, check: (v: any) => boolean) => v == null || check(v);
/** Explicit camera query is a different SDK schema from the preview callback. */
export function validCameraCalibration(c: any): boolean {
    if (c == null) return true;
    if (!object(c)) return false;
    const offsets = ['mediaOffset','mediaOffsetV2','mediaOffsetV3','mediaOffsetV6','originOffset','originOffsetV2','originOffsetV3'];
    return Object.entries(c).every(([key,value]) => key === 'rollingShutterMs'
        ? value === null || number(value) && (value as number) <= 100000
        : offsets.includes(key) && (value === null || text(value,4096) && /^[-_.,;: 0-9A-Za-z]*$/.test(value as string)));
}
export function validCameraStatus(v: any): boolean {
    if (!object(v) || v.type !== 'camera_status' || !number(v.timestamp) || !optional(v.operation, text) || !optional(v.error, x => text(x, 2000)) ||
        !validCameraCalibration(v.calibration) || !optional(v.configuredProfile, (x: unknown) => ['8k30','5.7k30','5.7k60'].includes(x as string)) || !optional(v.liveResolution, (x: unknown) => ['standard','full'].includes(x as string))) return false;
    const h = v.health;
    if (h != null && (!object(h) || !text(h.serial, 64) || !optional(h.firmware, text) || !number(h.sampledAt) ||
        !['IDLE','RECORDING','SAVING','BUSY','UNKNOWN'].includes(h.capture) || !optional(h.batteryPercent, x => number(x) && x <= 100) ||
        !optional(h.charging, x => typeof x === 'boolean') || !optional(h.freeBytes, number) || !optional(h.remainingSeconds, number) ||
        !optional(h.temperature, text) || !optional(h.temperatureAgeMs, (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0) || !optional(h.storageState, text) || !optional(h.profile, x => ['8k30','5.7k30','5.7k60'].includes(x)))) return false;
    if (!optional(v.ownedId, uuid) || !Array.isArray(v.recordings) || v.recordings.length > 20 || !v.recordings.every((r: any) =>
        object(r) && uuid(r.id) && ['preparing','recording','stopping','finalized','uncertain'].includes(r.phase) && text(r.profile, 16) && number(r.startedAt) && number(r.fileCount))) return false;
    if (v.inventory != null && (!object(v.inventory) || !number(v.inventory.total) || !number(v.inventory.offset) || !Array.isArray(v.inventory.paths) ||
        v.inventory.paths.length > 50 || !v.inventory.paths.every((p: any) => text(p, 256)))) return false;
    // Exposure/colour settings as the camera reports them (v73+): a small, flat map of short values.
    const IMAGING = ['exposureProgram','iso','shutter','isoTopLimit','exposureBias','whiteBalance','colorMode','iLog','mode3A','perLensExposure','flowState','hdr','fov'];
    if (v.imaging != null && (!object(v.imaging) || !Object.entries(v.imaging).every(([k, x]) => IMAGING.includes(k) && text(x, 64)))) return false;
    if (!optional(v.imagingSummary, (x: unknown) => text(x, 200)) || !optional(v.imagingWarning, (x: unknown) => text(x, 300))) return false;
    const i = v.ingest;
    // v71 uploads straight to R2: checksumming then uploading, besides the earlier phases.
    return i == null || object(i) && ['idle','running','checksumming','uploading','complete','paused','error'].includes(i.phase) && optional(i.recordingId, uuid) &&
        number(i.bytes) && number(i.total) && i.bytes <= i.total && optional(i.error, x => text(x, 2000));
}
