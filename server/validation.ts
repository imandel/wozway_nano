import { resolve, relative, isAbsolute } from 'node:path';
import type { Command, DeviceState, SensorData, SpeechEvent, SegmentHookPayload, StreamHookPayload } from './types';
const object = (v: any): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v: any): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: any, max = 1024): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f]/.test(v);
export const validStreamId = (v: any): v is string => text(v, 200) && v.split('/').every(p => p !== '.' && p !== '..' && /^[\w.-]+$/.test(p));
const battery = (v: any) => v == null || (finite(v) && v >= 0 && v <= 100);
export function validateCommand(v: any): v is Command {
    if (!object(v) || v.type !== 'command' || !['connect_camera','disconnect_camera','start_stream','stop_stream','stop_service','shutdown_camera','speak'].includes(v.action)) return false;
    return v.action === 'speak' ? typeof v.text === 'string' && v.text.trim().length > 0 && v.text.length <= 2000 : v.text === undefined;
}
export function validateDeviceState(v: any): v is DeviceState {
    return object(v) && v.type === 'device_state' &&
        ['disconnected','connecting','connected','waking_up','shutting_down','shutdown'].includes(v.camera) &&
        ['idle','starting','live','stopping','error'].includes(v.stream) && finite(v.timestamp) &&
        (v.streamStartTime == null || (finite(v.streamStartTime) && v.streamStartTime > 0)) &&
        (v.cameraTimestampMs === undefined || (finite(v.cameraTimestampMs) && v.cameraTimestampMs >= 0)) &&
        (v.micRoute === undefined || ['phone', 'bluetooth', 'wired'].includes(v.micRoute)) &&
        battery(v.cameraBattery) && battery(v.phoneBattery) && (v.error === undefined || typeof v.error === 'string');
}
export function validateSensorData(v: any): v is SensorData {
    if (!object(v) || !finite(v.timestamp)) return false;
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
export function withinDirectory(root: string, file: string): boolean {
    const rel = relative(resolve(root), resolve(file));
    return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}
export function validateSegmentHook(v: any, root: string): v is SegmentHookPayload {
    return object(v) && ['create','complete'].includes(v.event) && validStreamId(v.path) && text(v.segmentPath, 4096) &&
        v.segmentPath.endsWith('.mp4') && withinDirectory(root, v.segmentPath) &&
        (v.duration === undefined || (typeof v.duration === 'string' && v.duration.trim() !== '' && Number.isFinite(Number(v.duration)) && Number(v.duration) >= 0));
}
export function validateStreamHook(v: any): v is StreamHookPayload {
    return object(v) && ['ready','not_ready'].includes(v.event) && validStreamId(v.path) && text(v.sourceId, 200) &&
        (v.sourceType === undefined || text(v.sourceType, 100));
}
