import maplibregl from 'maplibre-gl';
import { createLiveViewer } from './live-viewer.js';
import { createLibraryPanel } from './recordings.js';
import { createManagementPanel } from './management.js';
import 'maplibre-gl/dist/maplibre-gl.css';
import ReconnectingWebSocket from 'reconnecting-websocket';
import { emptyDeviceState, reduceDeviceState } from './device-state.js';
import { createCameraPanel } from './camera-panel.js';
import { createSpeechPanel } from './speech-panel.js';
import { distance } from "@turf/distance";
import { point } from "@turf/helpers";
import { initSensorPanel, destroySensorPanel, pushSpeed, pushAcceleration } from './sensors.js';

// =============================================================================
// CONFIGURATION
// =============================================================================

const sensorServerUrl = import.meta.env.VITE_SENSOR_SERVER_URL || window.location.origin.replace(/^http/, 'ws');
// The console once died on load and reported nothing; a page that breaks must say so out loud.
{
    const seen = new Set();
    const report = (fault, detail) => {
        const line = String(fault).slice(0, 200);
        if (seen.has(line) || seen.size > 20) return;
        seen.add(line);
        const key = (() => { try { return sessionStorage.getItem('wozway-rig-key') || ''; } catch { return ''; } })();
        fetch('/api/viewer-faults', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
            body: JSON.stringify({ kind: 'script', fault: line, detail: String(detail ?? '').slice(0, 120) }) }).catch(() => {});
    };
    window.addEventListener('error', e => report(e.message || e.error, `${e.filename ?? ''}:${e.lineno ?? ''}`));
    window.addEventListener('unhandledrejection', e => report(e.reason?.message ?? e.reason, 'unhandled rejection'));
}

const params = new URLSearchParams(window.location.search);
const wsStreamPath = params.get('wsStream') || 'live/stream';
const GPS_DISTANCE_THRESHOLD_METERS = 5;
const GPS_MIN_POINTS_BEFORE_FILTERING = 3;
const GPS_MAX_SPEED_MPS = 70;          // ~250 km/h: anything faster is a fix error, not a car
const GPS_MIN_JUMP_METERS = 50;        // floor for very short intervals
const GPS_REJECTS_BEFORE_TRUST = 3;    // consecutive rejections that agree with each other win
let gpsAcceptedAt = 0, gpsRejectedRun = 0, gpsAccuracy = null;

/** Exported for tests: is this fix a plausible move from the last accepted one? */
export function gpsPlausible(distanceM, dtSeconds, lastAccuracyM, thisAccuracyM, rejectedRun) {
    if (rejectedRun >= GPS_REJECTS_BEFORE_TRUST) return true;   // the world moved; stop refusing it
    const allowed = Math.max(GPS_MIN_JUMP_METERS, GPS_MAX_SPEED_MPS * Math.max(dtSeconds, 0))
        + (Number.isFinite(lastAccuracyM) ? lastAccuracyM : 0) + (Number.isFinite(thisAccuracyM) ? thisAccuracyM : 0);
    return distanceM <= allowed;
}

console.log('Configuration:', {
    sensorServerUrl,
    wsStreamPath,
    mode: import.meta.env.MODE
});

// =============================================================================
// ELEMENTS
// =============================================================================

const video = document.getElementById('video');
video.controls = false;
video.muted = true;
video.autoplay = true;
video.playsInline = true;

// Projection consumes this one decoder; do not create a second video/PiP playback path.
video.disablePictureInPicture = true;

// =============================================================================
// STATE
// =============================================================================

let deviceState = emptyDeviceState();

// =============================================================================
// HELPERS
// =============================================================================

// =============================================================================
// WEBSOCKET - WIZARD CONNECTION
// =============================================================================

let rigKey = '';
try { rigKey = sessionStorage.getItem('wozway-rig-key') || ''; } catch { /* Memory-only when storage is unavailable. */ }
const sensorWs = new ReconnectingWebSocket(
    () => {
        const url = new URL(sensorServerUrl);
        url.searchParams.set('stream', wsStreamPath); url.searchParams.set('type', 'wizard');
        if (rigKey) url.searchParams.set('key', rigKey); // Browser WS cannot set an Authorization header.
        return url.toString();
    },
    [],
    {
        maxRetries: Infinity, // Bounded delay, not a permanently wedged UI after a missing/wrong key.
        reconnectionDelayGrowFactor: 1.3,
        maxReconnectionDelay: 10000,
        minReconnectionDelay: 1000,
        connectionTimeout: 4000,
    }
);

// Send command to device
function sendCommand(action, options = {}) {
    if (sensorWs.readyState !== WebSocket.OPEN) {
        console.warn('WebSocket not connected, cannot send command');
        return false;
    }

    const command = {
        type: 'command',
        action,
        ...options
    };

    console.log('Sending command:', command);
    sensorWs.send(JSON.stringify(command));
    return true;
}

const liveViewer = createLiveViewer({ root: document.getElementById('live-panel'), auxiliaryRoot: document, video, stream: wsStreamPath });
const libraryPanel = createLibraryPanel(document.getElementById('recordings-panel'), () => rigKey);
void liveViewer.setKey(rigKey);
const cameraPanel = createCameraPanel(document.getElementById('device-panel'), () => deviceState, () =>
    !rigKey ? 'Key required' : sensorWs.readyState !== WebSocket.OPEN ? 'Control offline · SD unverified' : null,
    sendCommand);
const managementPanel = createManagementPanel(document.getElementById('phone-management'), sendCommand, () => deviceState);
const speechPanel = createSpeechPanel(document.getElementById('workspace'), sendCommand, () => deviceState.connected && sensorWs.readyState === WebSocket.OPEN, document.getElementById('device-details'));
const setup = document.getElementById('device-details');
const setupButton = document.getElementById('show-setup');
setupButton.onclick = () => { setup.open = !setup.open; if (setup.open) document.getElementById('rig-key').focus(); };
setup.addEventListener('toggle', () => setupButton.setAttribute('aria-expanded', String(setup.open)));
const archive = document.getElementById('recordings-panel');
archive.addEventListener('toggle', () => { if (archive.open) liveViewer.pauseTalk(); else libraryPanel.pause(); });
const rigKeyInput = document.getElementById('rig-key');
rigKeyInput.value = rigKey;
document.getElementById('rig-key-form').onsubmit = event => {
    event.preventDefault();
    rigKey = rigKeyInput.value.trim();
    try { sessionStorage.setItem('wozway-rig-key', rigKey); } catch { /* Memory-only. */ }
    deviceState = emptyDeviceState(); cameraPanel.receive(null); updateDeviceStatusUI(); sensorWs.reconnect();
    void liveViewer.setKey(rigKey); libraryPanel.reset();
    setup.open = !rigKey;
    if (rigKey) setupButton.focus();
};

// Exported command functions
window.wizardCommands = {
    connectCamera: () => sendCommand('connect_camera'),
    disconnectCamera: () => sendCommand('disconnect_camera'),
    startStream: () => sendCommand('start_stream'),
    stopStream: () => sendCommand('stop_stream'),
    speak: (text) => sendCommand('speak', { text }),
    shutdownCamera: () => sendCommand('shutdown_camera'),
};

sensorWs.onopen = () => {
    console.log('Wizard WebSocket connected');
    updateDeviceStatusUI();
};

sensorWs.onclose = () => {
    console.log('Wizard WebSocket closed');
    deviceState = emptyDeviceState();
    cameraPanel.receive(null);
    updateDeviceStatusUI();
};

sensorWs.onerror = () => {
    console.error('Control connection failed; check server and rig key'); // Never log socket URLs containing the key.
};

sensorWs.onmessage = (event) => {
    try {
        const msg = JSON.parse(event.data);
        handleServerMessage(msg);
    } catch (err) {
        console.error('Error processing message:', err);
    }
};

function handleServerMessage(msg) {
    liveViewer.updateDevice(msg);
    managementPanel.receive(msg);
    switch (msg.type) {
        case 'management_result':
        case 'diagnostics':
            break;
        case 'connection_established':
            console.log('Connected to server as wizard, ID:', msg.connectionId);
            break;

        case 'camera_status':
            cameraPanel.receive(msg);
            // The camera knows where its lens circles are; stop guessing as soon as it says.
            if (msg.calibration?.mediaOffset) liveViewer.applyLensOffset(msg.calibration.mediaOffset);
            break;

        case 'device_connected':
        case 'device_disconnected':
        case 'device_state':
        case 'state_snapshot': {
            const state = msg.type === 'state_snapshot' ? msg.deviceState : msg;
            // The camera levels itself while it is publishing; nobody has to set the horizon.
            if (state?.cameraOrientation) liveViewer.applyCameraLevel(state.cameraOrientation);
        }
            deviceState = reduceDeviceState(deviceState, msg);
            if (msg.type === 'state_snapshot') cameraPanel.receive(msg.deviceConnected ? msg.cameraStatus : null, msg.cameraStatusAgeMs);
            else if (msg.type === 'device_connected' || msg.type === 'device_disconnected') cameraPanel.receive(null);
            updateDeviceStatusUI();
            if (msg.type === 'state_snapshot' && msg.deviceConnected && msg.sensor) handleSensorUpdate(msg.sensor);
            break;

        case 'sensor_update':
            handleSensorUpdate(msg);
            break;

        case 'error':
            console.error('Server error:', msg.message);
            break;

        case 'ping':
            sensorWs.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
            break;

        case 'pong':
            // Heartbeat response
            break;

        default:
            console.log('Unknown message type:', msg.type);
    }
}

// =============================================================================
// DEVICE STATUS UI
// =============================================================================

function updateDeviceStatusUI() {
    document.getElementById('control-status').textContent = !rigKey ? 'Rig key needed' : sensorWs.readyState !== WebSocket.OPEN ? 'Control disconnected' : deviceState.connected ? 'Phone connected' : 'Phone offline';
    speechPanel.render();
    const cameraStatus = document.getElementById('camera-status');
    const streamStatus = document.getElementById('stream-status');
    const summaryCameraBattery = document.getElementById('summary-camera-battery');
    const summaryPhoneBattery = document.getElementById('summary-phone-battery');
    const shutdownBtn = document.getElementById('btn-shutdown-camera');


    // Camera status
    if (cameraStatus) {
        cameraStatus.textContent = deviceState.camera;
        cameraStatus.className = `status-value ${deviceState.camera}`;
    }

    // Stream status  
    if (streamStatus) {
        streamStatus.textContent = deviceState.stream;
        streamStatus.className = `status-value ${deviceState.stream}`;
    }

    // Battery levels in summary
    if (summaryCameraBattery) {
        const val = summaryCameraBattery.querySelector('.battery-value');
        if (val) val.textContent = deviceState.cameraBattery !== null
            ? `${deviceState.cameraBattery}%`
            : '--';
    }

    if (summaryPhoneBattery) {
        const val = summaryPhoneBattery.querySelector('.battery-value');
        if (val) val.textContent = deviceState.phoneBattery !== null
            ? `${deviceState.phoneBattery}%`
            : '--';
    }

    if (shutdownBtn) {
        shutdownBtn.disabled = !deviceState.connected || !deviceState.stateKnown || ['disconnected', 'shutdown'].includes(deviceState.camera);
    }

    // Update button states
    const connectBtn = document.getElementById('btn-connect-camera');
    const disconnectBtn = document.getElementById('btn-disconnect-camera');
    const startStreamBtn = document.getElementById('btn-start-stream');
    const stopStreamBtn = document.getElementById('btn-stop-stream');

    if (connectBtn) {
        connectBtn.hidden = !deviceState.connected || !deviceState.stateKnown || !['disconnected', 'shutdown'].includes(deviceState.camera);
        connectBtn.disabled = !deviceState.connected || !deviceState.stateKnown || !['disconnected', 'shutdown'].includes(deviceState.camera);
    }
    if (disconnectBtn) {
        disconnectBtn.disabled = !deviceState.connected || !deviceState.stateKnown || ['disconnected', 'shutdown'].includes(deviceState.camera);
    }
    if (startStreamBtn) {
        startStreamBtn.disabled = !deviceState.connected || deviceState.camera !== 'connected' || deviceState.stream !== 'idle';
    }
    if (stopStreamBtn) {
        stopStreamBtn.disabled = !deviceState.connected || !['live','starting'].includes(deviceState.stream);
    }
    cameraPanel.render();
}

// =============================================================================
// SENSOR DATA HANDLING
// =============================================================================

function handleSensorUpdate(msg) {
    const data = msg.data;
    const now = data?.timestamp || Date.now();

    if (data?.location) {
        const { lat, lng } = data.location;
        updateGPSPosition(lng, lat, data.location);

        // Feed speed into sensor panel (only if GPS fix was accepted)
        if (data.location.speed != null) {
            pushSpeed(now, data.location.speed, data.location.accuracy);
        }
    }

    if (data?.imu?.accel) {
        const [x, y, z] = data.imu.accel;
        pushAcceleration(now, x, y, z);
    }
}

initSensorPanel();


// =============================================================================
// MAP
// =============================================================================

const map = new maplibregl.Map({
    container: 'map',
    style: 'https://tiles.openfreemap.org/styles/bright',
    center: [0, 0],
    zoom: 1,
    attributionControl: { compact: true },
});

const gpsTrail = {
    'type': 'FeatureCollection',
    'features': [{
        'type': 'Feature',
        'geometry': {
            'type': 'LineString',
            'coordinates': []
        }
    }]
};

let locationReceivedAt = 0;
const locationTimer = setInterval(() => {
    const fresh = deviceState.connected && locationReceivedAt && Date.now() - locationReceivedAt < 15000;
    const node = document.getElementById('map-status');
    const text = fresh && currentPosition ? `${currentPosition[1].toFixed(5)}, ${currentPosition[0].toFixed(5)}`
        : locationReceivedAt ? `GPS stale · ${Math.floor((Date.now() - locationReceivedAt) / 1000)}s` : 'GPS —';
    if (node.textContent !== text) node.textContent = text;
}, 1000);
let currentPosition = null;
let lastTrailPoint = null;
let isFollowing = true;

map.on('load', () => {
    // GPS trail source
    map.addSource('gps-trail', {
        'type': 'geojson',
        'data': gpsTrail
    });

    // Trail shadow
    map.addLayer({
        'id': 'gps-trail-shadow',
        'type': 'line',
        'source': 'gps-trail',
        'layout': {
            'line-cap': 'round',
            'line-join': 'round'
        },
        'paint': {
            'line-color': '#000',
            'line-width': 6,
            'line-opacity': 0.2,
            'line-blur': 2
        }
    });

    // Trail line
    map.addLayer({
        'id': 'gps-trail-line',
        'type': 'line',
        'source': 'gps-trail',
        'layout': {
            'line-cap': 'round',
            'line-join': 'round'
        },
        'paint': {
            'line-color': '#3b82f6',
            'line-width': 4,
            'line-opacity': 0.8
        }
    });

    // Current position source
    map.addSource('current-position', {
        'type': 'geojson',
        'data': {
            'type': 'FeatureCollection',
            'features': []
        }
    });

    // Position outer circle
    map.addLayer({
        'id': 'current-position-outer',
        'type': 'circle',
        'source': 'current-position',
        'paint': {
            'circle-radius': 12,
            'circle-color': '#ffffff',
            'circle-opacity': 1
        }
    });

    // Position inner circle
    map.addLayer({
        'id': 'current-position-inner',
        'type': 'circle',
        'source': 'current-position',
        'paint': {
            'circle-radius': 8,
            'circle-color': '#3b82f6',
            'circle-opacity': 1
        }
    });
});

// Map interaction handlers
map.on('mousedown', () => {
    isFollowing = false;
    showRecenterButton();
});

map.on('touchstart', () => {
    isFollowing = false;
    showRecenterButton();
});

map.on('dragstart', () => {
    isFollowing = false;
    showRecenterButton();
});

function showRecenterButton() {
    const recenterBtn = document.getElementById('recenter-btn');
    if (recenterBtn) {
        recenterBtn.hidden = !currentPosition;
    }
}

document.getElementById('recenter-btn')?.addEventListener('click', () => {
    isFollowing = true;
    document.getElementById('recenter-btn').hidden = true;

    if (currentPosition) {
        map.flyTo({
            center: currentPosition,
            zoom: 15,
            duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1000
        });
    }
});

function updateGPSPosition(lng, lat, locationData) {
    if (!Number.isFinite(lng) || !Number.isFinite(lat) || Math.abs(lng) > 180 || Math.abs(lat) > 90) return;
    const coords = gpsTrail.features[0].geometry.coordinates;

    if (currentPosition) {
        const from = point(currentPosition);
        const to = point([lng, lat]);
        const dist = distance(from, to, { units: 'meters' });

        const dt = gpsAcceptedAt ? (Date.now() - gpsAcceptedAt) / 1000 : 0;
        if (!gpsPlausible(dist, dt, gpsAccuracy, locationData?.accuracy, gpsRejectedRun)) {
            gpsRejectedRun++;
            console.warn(`GPS spike rejected: ${dist.toFixed(1)}m in ${dt.toFixed(1)}s (${gpsRejectedRun}/${GPS_REJECTS_BEFORE_TRUST})`);
            return;
        }
    }
    gpsRejectedRun = 0; gpsAcceptedAt = Date.now(); gpsAccuracy = locationData?.accuracy ?? null;

    locationReceivedAt = Date.now();

    // Determine if we should add this point to the trail
    let shouldAddToTrail = false;

    if (coords.length < GPS_MIN_POINTS_BEFORE_FILTERING) {
        shouldAddToTrail = true;
    } else if (lastTrailPoint) {
        const from = point(lastTrailPoint);
        const to = point([lng, lat]);
        const dist = distance(from, to, { units: 'meters' });

        if (dist >= GPS_DISTANCE_THRESHOLD_METERS) {
            shouldAddToTrail = true;
        }
    }

    // Update trail if needed
    if (shouldAddToTrail) {
        coords.push([lng, lat]);
        lastTrailPoint = [lng, lat];

        if (map.getSource('gps-trail')) {
            map.getSource('gps-trail').setData(gpsTrail);
        }
    }

    // Establish the first fix synchronously: following updates must not cancel the initial zoom.
    if (!currentPosition) map.jumpTo({ center: [lng, lat], zoom: 15 });

    // Update current position marker
    currentPosition = [lng, lat];
    if (map.getSource('current-position')) {
        map.getSource('current-position').setData({
            'type': 'FeatureCollection',
            'features': [{
                'type': 'Feature',
                'geometry': {
                    'type': 'Point',
                    'coordinates': [lng, lat]
                }
            }]
        });
    }

    // Follow if enabled
    if (isFollowing) {
        map.easeTo({
            center: [lng, lat],
            duration: 700,
            essential: false
        });
    }
}

// =============================================================================
// VIDEO PLAYER
// =============================================================================

window.addEventListener('DOMContentLoaded', () => {
    // Setup device control buttons
    document.getElementById('btn-connect-camera')?.addEventListener('click', () => {
        window.wizardCommands.connectCamera();
    });

    document.getElementById('btn-disconnect-camera')?.addEventListener('click', () => {
        window.wizardCommands.disconnectCamera();
    });

    document.getElementById('btn-start-stream')?.addEventListener('click', () => {
        window.wizardCommands.startStream();
    });

    document.getElementById('btn-stop-stream')?.addEventListener('click', () => {
        window.wizardCommands.stopStream();
    });

    document.getElementById('btn-shutdown-camera')?.addEventListener('click', () => {
        window.wizardCommands.shutdownCamera();
    });

    // Initialize UI state
    updateDeviceStatusUI();

});

// =============================================================================
// HEARTBEAT
// =============================================================================

setInterval(() => {
    if (sensorWs.readyState === WebSocket.OPEN) {
        sensorWs.send(JSON.stringify({ type: 'ping' }));
    }
}, 10000);
window.addEventListener('pagehide', () => { liveViewer.dispose(); libraryPanel.dispose(); cameraPanel.dispose(); managementPanel.dispose(); speechPanel.dispose(); destroySensorPanel(); clearInterval(locationTimer); map.remove(); sensorWs.close(); });
window.addEventListener('pageshow', event => { if (event.persisted) window.location.reload(); });
