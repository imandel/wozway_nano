import { normalizePreviewCalibration, validTrackId } from './frontend/preview-calibration.js';
import { normalizeCameraUp } from './frontend/camera-up.js';
import { resolve, relative, isAbsolute } from 'node:path';
import type { Command, DeviceState, SensorData, SpeechEvent } from './types';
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
