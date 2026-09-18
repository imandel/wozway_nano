import { validCalibration } from './validation';
const object = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: any, n = 256) => typeof v === 'string' && v.length <= n;
const number = (v: any) => Number.isFinite(v) && v >= 0;
const uuid = (v: any) => text(v, 36) && /^[a-f0-9-]{36}$/.test(v);
const optional = (v: any, check: (v: any) => boolean) => v == null || check(v);
export function validCameraStatus(v: any): boolean {
    if (!object(v) || v.type !== 'camera_status' || !number(v.timestamp) || !optional(v.operation, text) || !optional(v.error, x => text(x, 2000)) ||
        !validCalibration(v.calibration) || !optional(v.configuredProfile, (x: unknown) => ['8k30','5.7k30','5.7k60'].includes(x as string))) return false;
    const h = v.health;
    if (h != null && (!object(h) || !text(h.serial, 64) || !optional(h.firmware, text) || !number(h.sampledAt) ||
        !['IDLE','RECORDING','SAVING','BUSY','UNKNOWN'].includes(h.capture) || !optional(h.batteryPercent, x => number(x) && x <= 100) ||
        !optional(h.charging, x => typeof x === 'boolean') || !optional(h.freeBytes, number) || !optional(h.remainingSeconds, number) ||
        !optional(h.temperature, text) || !optional(h.temperatureAgeMs, (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0) || !optional(h.storageState, text) || !optional(h.profile, x => ['8k30','5.7k30','5.7k60'].includes(x)))) return false;
    if (!optional(v.ownedId, uuid) || !Array.isArray(v.recordings) || v.recordings.length > 20 || !v.recordings.every((r: any) =>
        object(r) && uuid(r.id) && ['preparing','recording','stopping','finalized','uncertain'].includes(r.phase) && text(r.profile, 16) && number(r.startedAt) && number(r.fileCount))) return false;
    if (v.inventory != null && (!object(v.inventory) || !number(v.inventory.total) || !number(v.inventory.offset) || !Array.isArray(v.inventory.paths) ||
        v.inventory.paths.length > 50 || !v.inventory.paths.every((p: any) => text(p, 256)))) return false;
    const i = v.ingest;
    return i == null || object(i) && ['idle','running','complete','paused','error'].includes(i.phase) && optional(i.recordingId, uuid) &&
        number(i.bytes) && number(i.total) && i.bytes <= i.total && optional(i.error, x => text(x, 2000));
}
