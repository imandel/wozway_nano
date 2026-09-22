import { normalizePreviewCalibration } from './preview-calibration.js';

// Control connectivity is not proof of camera/recording state or fresh video.
export function emptyDeviceState(connected = false) {
    return { connected, stateKnown: false, camera: 'unknown', stream: 'unknown',
        cameraUsb: 'unknown', cameraPhase: null, cameraAutoConnect: null,
        cameraBattery: null, phoneBattery: null, streamStartTime: null, session: 'unknown', error: null, calibration: null };
}

export function reduceDeviceState(state, message) {
    if (message.type === 'device_disconnected' || message.type === 'control_disconnected') return emptyDeviceState();
    if (message.type === 'device_connected') return emptyDeviceState(true);
    if (message.type === 'state_snapshot') {
        if (!message.deviceConnected) return emptyDeviceState();
        if (!message.deviceState) return emptyDeviceState(true);
        return reduceDeviceState(emptyDeviceState(true), message.deviceState);
    }
    if (message.type === 'device_state') return {
        connected: true, stateKnown: true, camera: message.camera, stream: message.stream,
        cameraUsb: message.cameraUsb ?? 'unknown', cameraPhase: message.cameraPhase ?? null, cameraAutoConnect: message.cameraAutoConnect ?? null,
        cameraBattery: message.cameraBattery ?? null, phoneBattery: message.phoneBattery ?? null,
        streamStartTime: message.streamStartTime ?? null,
        calibration: message.camera === 'connected' && ['live','starting'].includes(message.stream) ? normalizePreviewCalibration(message.calibration) : null,
        session: message.session ?? 'unknown', error: message.error ?? null,
    };
    return state;
}
