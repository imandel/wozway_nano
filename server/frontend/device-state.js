// Control connectivity is not proof of camera/recording state or fresh video.
export function emptyDeviceState(connected = false) {
    return { connected, stateKnown: false, camera: 'unknown', stream: 'unknown',
        cameraBattery: null, phoneBattery: null, streamStartTime: null, session: 'unknown', error: null };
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
        cameraBattery: message.cameraBattery ?? null, phoneBattery: message.phoneBattery ?? null,
        streamStartTime: message.streamStartTime ?? null,
        session: message.session ?? 'unknown', error: message.error ?? null,
    };
    return state;
}
