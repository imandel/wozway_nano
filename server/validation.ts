import { normalizePreviewCalibration, validTrackId } from './frontend/preview-calibration.js';
import { normalizeCameraUp } from './frontend/camera-up.js';
import { resolve, relative, isAbsolute } from 'node:path';
import type { AnalysisMessage, Command, DeviceState, Direction, SensorData, SpeechEvent } from './types';
const object = (v: any): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v: any): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: any, max = 1024): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f]/.test(v);
export const validStreamId = (v: any): v is string => text(v, 200) && v.split('/').every(p => p !== '.' && p !== '..' && /^[\w.-]+$/.test(p));
const battery = (v: any) => v == null || (finite(v) && v >= 0 && v <= 100);
export const commandActions: readonly string[] = ['connect_camera','disconnect_camera','start_stream','start_live_only','stop_stream','stop_service','shutdown_camera','speak',
        'refresh_camera','read_camera_clock','read_camera_calibration','read_camera_settings','apply_camera_auto','list_camera_files','list_recordings','set_recording_profile','set_live_resolution','sync_recordings','cancel_ingest',
        'delete_archived_recordings','format_storage',
        'reboot_phone','collect_diagnostics','update_app','set_volume'];
export const validCommandAction = (value: unknown): value is string => typeof value === 'string' && commandActions.includes(value);
export function validateCommand(v: any): v is Command {
    if (!object(v) || v.type !== 'command' || !validCommandAction(v.action)) return false;
    // Formatting requires explicit confirmation matching the configured camera serial.
    if (v.action === 'format_storage' ? !(typeof v.confirm === 'string' && /^[A-Za-z0-9]{7,64}$/.test(v.confirm)) : v.confirm !== undefined) return false;
    if (v.action === 'set_volume' ? !Number.isInteger(v.percent) || v.percent < 0 || v.percent > 100 : v.percent !== undefined) return false;
    if (v.action === 'update_app' ? typeof v.releaseId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(v.releaseId) : v.releaseId !== undefined) return false;
    if (v.action === 'speak' ? !(typeof v.text === 'string' && v.text.trim().length > 0 && v.text.length <= 2000) : v.text !== undefined) return false;
    if (v.action === 'set_recording_profile' ? !['8k30','5.7k30','5.7k60'].includes(v.profile) : v.profile !== undefined) return false;
    if (v.action === 'set_live_resolution' ? !['standard','full'].includes(v.resolution) : v.resolution !== undefined) return false;
    if (v.recordingId !== undefined) return false;
    return ['list_camera_files','list_recordings'].includes(v.action) ? v.offset === undefined || Number.isInteger(v.offset) && v.offset >= 0 && v.offset < (v.action === 'list_recordings' ? 1000 : 10000) : v.offset === undefined;
}

/** Lens calibration reported by the camera: bounded strings and plain integers, or absent. */
export function validCalibration(c: any): boolean {
    return c == null || normalizePreviewCalibration(c) !== null;
}

export function validateDeviceState(v: any): v is DeviceState {
    return object(v) && v.type === 'device_state' &&
        ['disconnected','connecting','connected','waking_up','shutting_down','shutdown'].includes(v.camera) &&
        ['idle','starting','live','stopping','error'].includes(v.stream) && finite(v.timestamp) &&
        (v.cameraUsb === undefined || ['present','absent','multiple','unknown'].includes(v.cameraUsb)) &&
        (v.cameraPhase === undefined || ['IDLE','WAKING','CONNECTING','CONNECTED','SHUTTING_DOWN','SHUTDOWN','STOPPING','FAILED','RELEASE_FAILED'].includes(v.cameraPhase)) &&
        (v.cameraAutoConnect === undefined || typeof v.cameraAutoConnect === 'boolean') &&
        (v.streamStartTime == null || (finite(v.streamStartTime) && v.streamStartTime > 0)) &&
        (v.cameraTimestampMs === undefined || (finite(v.cameraTimestampMs) && v.cameraTimestampMs >= 0)) &&
        (v.micRoute === undefined || ['phone', 'bluetooth', 'wired'].includes(v.micRoute)) &&
        (v.cameraUp == null || normalizeCameraUp(v.cameraUp) !== null) &&
        validCalibration(v.calibration) && (v.videoTrackId === undefined || validTrackId(v.videoTrackId)) &&
        (v.session === undefined || ['idle','starting','active','ending','error'].includes(v.session)) &&
        (v.masterRecordingId === undefined || typeof v.masterRecordingId === 'string' && /^[a-f0-9-]{36}$/.test(v.masterRecordingId)) &&
        (v.liveOnly === undefined || typeof v.liveOnly === 'boolean') &&
        battery(v.cameraBattery) && battery(v.phoneBattery) && (v.error === undefined || typeof v.error === 'string');
}
export function validateSensorData(v: any): v is SensorData {
    if (!object(v) || !finite(v.timestamp)) return false;
    for (const key of ['ageMs', 'elapsedRealtimeMs'])
        if (v[key] !== undefined && (!finite(v[key]) || v[key] < 0)) return false;
    if (v.location != null && (!object(v.location) || !finite(v.location.lat) || !finite(v.location.lng) ||
        Math.abs(v.location.lat) > 90 || Math.abs(v.location.lng) > 180 ||
        ['speed','bearing','accuracy','altitude'].some(k => v.location[k] != null && !finite(v.location[k])))) return false;
    const vector = (a: any) => Array.isArray(a) && a.length === 3 && a.every(finite);
    if (v.imu != null && (!object(v.imu) || !vector(v.imu.accel) || !vector(v.imu.gyro) || (v.imu.mag != null && !vector(v.imu.mag)))) return false;
    return (v.activity === undefined || ['IN_VEHICLE','ON_BICYCLE','ON_FOOT','RUNNING','STILL','WALKING','TILTING','UNKNOWN'].includes(v.activity)) &&
        (v.confidence === undefined || (finite(v.confidence) && v.confidence >= 0 && v.confidence <= 100));
}
export function validateSpeechEvent(v: any): v is SpeechEvent {
    return object(v) && v.type === 'speech_event' && ['started','done','error'].includes(v.event) && typeof v.text === 'string' && finite(v.timestamp);
}

// =============================================================================
// ANALYSIS (docs/frame-stamp.md §3). Strict: a malformed result is an error to the analyzer, never relayed.
// =============================================================================
export const ANALYSIS_LIMITS = Object.freeze({ messageBytes: 16 * 1024, dataBytes: 8 * 1024, shapes: 64, directions: 64, label: 80, perSecond: 60 });
const ANALYSIS_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const ANALYSIS_COLOR = /^#[0-9a-fA-F]{6}$/;
const MIN_EPOCH_MS = 946684800000, MAX_EPOCH_MS = 4102444800000;
const TOP_KEYS = new Set(['type', 'source', 'kind', 'name', 'frame', 'at', 'shapes', 'data']);
const SHAPE_KEYS: Record<string, Set<string>> = {
    points: new Set(['points', 'color', 'size']), line: new Set(['line', 'color', 'width']), label: new Set(['label', 'at', 'color']),
};
type AnalysisResult = { ok: true; message: AnalysisMessage } | { ok: false; error: string };
const direction = (d: any): d is Direction => Array.isArray(d) && d.length === 2 && finite(d[0]) && finite(d[1]) &&
    Math.abs(d[0]) <= 360 && Math.abs(d[1]) <= 90;
function shapeError(s: any, i: number): string | null {
    const where = `shapes[${i}]`;
    if (!object(s)) return `${where} must be an object`;
    const kinds = ['points', 'line', 'label'].filter(k => s[k] !== undefined);
    if (kinds.length !== 1) return `${where} needs exactly one of points, line, label`;
    const kind = kinds[0]!;
    const extra = Object.keys(s).find(k => !SHAPE_KEYS[kind]!.has(k));
    if (extra) return `${where}: unknown field ${JSON.stringify(extra.slice(0, 40))}`;
    if (s.color !== undefined && !(typeof s.color === 'string' && ANALYSIS_COLOR.test(s.color))) return `${where}.color must be #rrggbb`;
    if (kind === 'label') {
        if (!(typeof s.label === 'string' && s.label.length > 0 && s.label.length <= ANALYSIS_LIMITS.label && !/[\u0000-\u001f\u007f]/.test(s.label)))
            return `${where}.label must be 1-${ANALYSIS_LIMITS.label} printable characters`;
        return direction(s.at) ? null : `${where}.at must be [yaw, pitch] in degrees`;
    }
    const list = s[kind], min = kind === 'line' ? 2 : 1;
    if (!Array.isArray(list) || list.length < min || list.length > ANALYSIS_LIMITS.directions) return `${where}.${kind} needs ${min}-${ANALYSIS_LIMITS.directions} directions`;
    if (!list.every(direction)) return `${where}.${kind}: directions are [yaw, pitch] degrees, |yaw| <= 360, |pitch| <= 90`;
    if (kind === 'points' && s.size !== undefined && !(finite(s.size) && s.size >= 1 && s.size <= 20)) return `${where}.size must be 1-20`;
    if (kind === 'line' && s.width !== undefined && !(finite(s.width) && s.width >= 1 && s.width <= 10)) return `${where}.width must be 1-10`;
    return null;
}
/** Validate an analyzer result; `bytes` is the raw WebSocket message size. Returns a normalized copy. */
export function validateAnalysis(v: any, bytes: number): AnalysisResult {
    const fail = (error: string): AnalysisResult => ({ ok: false, error });
    if (!(bytes <= ANALYSIS_LIMITS.messageBytes)) return fail(`message is ${bytes} bytes (max ${ANALYSIS_LIMITS.messageBytes})`);
    if (!object(v) || v.type !== 'analysis') return fail('not an analysis message');
    const extra = Object.keys(v).find(k => !TOP_KEYS.has(k));
    if (extra) return fail(`unknown field ${JSON.stringify(extra.slice(0, 40))}`);
    if (!(typeof v.source === 'string' && ANALYSIS_NAME.test(v.source))) return fail('source must match ^[a-z0-9][a-z0-9._-]{0,39}$');
    if (v.kind !== 'frame' && v.kind !== 'event') return fail('kind must be "frame" or "event"');
    if (v.name !== undefined && !(typeof v.name === 'string' && ANALYSIS_NAME.test(v.name))) return fail('name must match ^[a-z0-9][a-z0-9._-]{0,39}$');
    if (!(v.frame == null || (Number.isInteger(v.frame) && v.frame >= 0 && v.frame <= 0xffffffff))) return fail('frame must be a uint32 stamp or null');
    if (!(finite(v.at) && v.at >= MIN_EPOCH_MS && v.at < MAX_EPOCH_MS)) return fail('at must be epoch milliseconds');
    if (v.shapes !== undefined && !(Array.isArray(v.shapes) && v.shapes.length <= ANALYSIS_LIMITS.shapes)) return fail(`shapes must be an array of at most ${ANALYSIS_LIMITS.shapes}`);
    const shapes: any[] = v.shapes ?? [];
    for (let i = 0; i < shapes.length; i++) { const error = shapeError(shapes[i], i); if (error) return fail(error); }
    if (v.data !== undefined) {
        if (!object(v.data)) return fail('data must be a JSON object');
        if (Buffer.byteLength(JSON.stringify(v.data)) > ANALYSIS_LIMITS.dataBytes) return fail(`data exceeds ${ANALYSIS_LIMITS.dataBytes} bytes`);
    }
    return { ok: true, message: { type: 'analysis', source: v.source, kind: v.kind, ...(v.name !== undefined ? { name: v.name } : {}),
        frame: v.frame ?? null, at: v.at, shapes, ...(v.data !== undefined ? { data: v.data } : {}) } };
}

/** Token bucket: `perSecond` sustained, bursts up to the same. One per analyzer connection. */
export function rateLimiter(perSecond: number, now: () => number = Date.now) {
    let tokens = perSecond, last = now();
    return () => {
        const t = now();
        tokens = Math.min(perSecond, tokens + (t - last) * perSecond / 1000); last = t;
        if (tokens < 1) return false;
        tokens -= 1; return true;
    };
}
