import ReconnectingWebSocket from 'reconnecting-websocket';
import { readRigKey, saveRigKey } from './rig-key.js';
import { emptyDeviceState, reduceDeviceState } from './device-state.js';
import { createCameraPanel } from './camera-panel.js';
import { createSpeechPanel } from './speech-panel.js';
import { startAction } from './session-mode.js';
import { createRemotePreview } from './remote-preview.js';

// The quick remote intentionally does not load maps, plots, the archive or live media at startup.
const el = id => document.getElementById(id);
const events = new AbortController();
const on = (node, event, handler) => node.addEventListener(event, handler, { signal: events.signal });
const stream = new URLSearchParams(location.search).get('wsStream') || 'live/stream';
const origin = import.meta.env.VITE_SENSOR_SERVER_URL || location.origin.replace(/^http/, 'ws');
let key = readRigKey(location.search), device = emptyDeviceState();

const socket = new ReconnectingWebSocket(() => {
    const url = new URL(origin);
    url.searchParams.set('stream', stream); url.searchParams.set('type', 'wizard');
    if (key) url.searchParams.set('key', key);
    return url.toString();
}, [], { maxRetries: Infinity, minReconnectionDelay: 1000, maxReconnectionDelay: 10000, reconnectionDelayGrowFactor: 1.3, connectionTimeout: 4000 });
const connected = () => device.connected && socket.readyState === WebSocket.OPEN;
function send(action, options = {}) {
    if (!connected()) return false;
    try { socket.send(JSON.stringify({ type: 'command', action, ...options })); return true; }
    catch { return false; }
}
const camera = createCameraPanel(el('device-panel'), () => device, () =>
    !key ? 'Open Setup to connect' : socket.readyState !== WebSocket.OPEN ? 'Control offline · SD unverified' : null);
const speech = createSpeechPanel(el('workspace'), send, connected, el('device-details'));
el('speech-title').textContent = 'Message';
el('chat-input').placeholder = 'Text to speak on the phone';
el('device-panel').querySelector('h1').textContent = 'WozWay remote';

const disclosure = document.createElement('details');
disclosure.className = 'remote-preview';
const summary = document.createElement('summary'); summary.textContent = 'Check video';
disclosure.append(summary, el('live-panel'));
el('workspace').prepend(disclosure);
const preview = createRemotePreview({ disclosure, getKey: () => key,
    onError: message => { el('viewer-error').textContent = message; },
    loadViewer: async () => {
        const { createLiveViewer } = await import('./live-viewer.js');
        return () => {
            const video = el('video'); video.disablePictureInPicture = true;
            return createLiveViewer({ root: el('live-panel'), auxiliaryRoot: document, video, stream });
        };
    },
});

function render() {
    el('control-status').textContent = !key ? 'Not connected' : socket.readyState !== WebSocket.OPEN ? 'Control disconnected' : device.connected ? 'Phone connected' : 'Phone offline';
    camera.render(); speech.render();
}
function disconnected() {
    device = emptyDeviceState(); camera.receive(null);
    preview.updateDevice({ type: 'control_disconnected' }); render();
}
on(socket, 'open', render);
on(socket, 'close', disconnected);
on(socket, 'error', () => { el('control-status').textContent = 'Connection failed · check Setup'; });
on(socket, 'message', event => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    preview.updateDevice(message);
    if (message.type === 'camera_status') camera.receive(message);
    if (['device_state', 'state_snapshot', 'device_connected', 'device_disconnected'].includes(message.type)) {
        device = reduceDeviceState(device, message);
        if (message.type === 'state_snapshot') camera.receive(message.deviceConnected ? message.cameraStatus : null, message.cameraStatusAgeMs);
        else if (message.type !== 'device_state') camera.receive(null);
        render();
    }
    if (message.type === 'ping') socket.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
});

const setup = el('device-details'), setupButton = el('show-setup');
on(setupButton, 'click', () => { setup.open = !setup.open; if (setup.open) el('rig-key').focus(); });
on(setup, 'toggle', () => { setupButton.setAttribute('aria-expanded', String(setup.open)); });
el('rig-key').value = key;
on(el('rig-key-form'), 'submit', event => {
    event.preventDefault(); key = saveRigKey(el('rig-key').value);
    disconnected(); socket.reconnect(); void preview.keyChanged();
    setup.open = !key;
    if (key) setupButton.focus();
});
for (const [id, action] of [['btn-connect-camera', 'connect_camera'], ['btn-start-stream', startAction()], ['btn-stop-stream', 'stop_stream']]) {
    on(el(id), 'click', () => {
        if (!send(action)) el('camera-ops-error').textContent = 'Command not sent. Reconnect in Setup and try again.';
    });
}
const heartbeat = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }));
}, 10000);
on(window, 'pagehide', () => {
    events.abort(); clearInterval(heartbeat); camera.dispose(); speech.dispose(); preview.dispose(); socket.close();
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
render();
