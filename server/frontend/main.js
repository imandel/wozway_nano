import maplibregl from 'maplibre-gl';
import { readRigKey, saveRigKey } from './rig-key.js';
import { createLiveViewer } from './live-viewer.js';
import { createLibraryPanel, recordingFromURL, replayFromURL, libraryAssetURL } from './recordings.js';
import { createConsoleReplay } from './console-replay.js';
import { createManagementPanel } from './management.js';
import 'maplibre-gl/dist/maplibre-gl.css';
import ReconnectingWebSocket from 'reconnecting-websocket';
import { emptyDeviceState, reduceDeviceState } from './device-state.js';
import { createCameraPanel, cameraConnectionLabel } from './camera-panel.js';
import { createSpeechPanel } from './speech-panel.js';
import { startAction } from './session-mode.js';
import { distance } from "@turf/distance";
import { point } from "@turf/helpers";
import { GpsGate } from './gps.js';
import { initSensorPanel, destroySensorPanel, resetSensors, invalidateSpeed, pushSpeed, pushAcceleration } from './sensors.js';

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
const gpsGate = new GpsGate((a,b) => distance(point(a),point(b), {units:'meters'}));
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

let rigKey = readRigKey(location.search);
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
let consoleReplay = null, replayPanelEl = null;
const libraryPanel = createLibraryPanel(document.getElementById('recordings-panel'), () => rigKey, { onReplay: startConsoleReplay });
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
const focusButton = document.getElementById('focus-toggle');
function setFocusMode(on) {
    document.documentElement.dataset.focus = on ? 'true' : 'false';
    if (focusButton) { focusButton.setAttribute('aria-pressed', String(on)); focusButton.textContent = on ? 'Exit focus' : 'Focus'; }
    window.dispatchEvent(new Event('resize'));
}
if (focusButton) {
    focusButton.onclick = () => setFocusMode(document.documentElement.dataset.focus !== 'true');
    if (params.get('focus') === '1') setFocusMode(true);
}
const archive = document.getElementById('recordings-panel');
archive.addEventListener('toggle', () => { if (archive.open) liveViewer.pauseTalk(); else libraryPanel.pause(); });
// ?mode=test marks this session as a bench test for later filtering. Unflagged always means real.
const testSession = new URLSearchParams(location.search).get("mode") === "test";
const declarePurpose = () => { if (testSession && sensorWs.readyState === WebSocket.OPEN) sensorWs.send(JSON.stringify({ type: "session_purpose", purpose: "test" })); };
if (testSession) {
    const chip = document.createElement("span");
    chip.id = "test-session-chip"; chip.textContent = "Test session";
    chip.title = "Recorded as a bench test, not field data. Remove ?mode=test for a real run.";
    document.querySelector(".session-status")?.append(chip);
}
const linkedRecording = recordingFromURL(window.location.href);
const linkedReplay = replayFromURL(window.location.href);
if (linkedReplay && rigKey) void libraryPanel.openReplay(linkedReplay);
else if (linkedRecording) void libraryPanel.open(linkedRecording);

function startConsoleReplay(record, file) {
    exitConsoleReplay(false);
    liveViewer.pauseTalk();
    void liveViewer.leave();
    resetTracking();
    const livePanel = document.getElementById('live-panel');
    replayPanelEl = document.createElement('div');
    replayPanelEl.id = 'replay-panel';
    const stage = document.createElement('div'); stage.className = 'video-stage';
    const rVideo = document.createElement('video'); rVideo.playsInline = true; rVideo.preload = 'metadata'; rVideo.className = 'decoder-source';
    const rCanvas = document.createElement('canvas'); rCanvas.tabIndex = 0; rCanvas.setAttribute('aria-label', 'Replay camera view.');
    stage.append(rVideo, rCanvas);
    const controlsWrap = document.createElement('div'); controlsWrap.className = 'view-controls';
    const projRoot = document.createElement('div'); projRoot.className = 'replay-projection-controls';
    controlsWrap.append(projRoot);
    replayPanelEl.append(stage, controlsWrap);
    livePanel.append(replayPanelEl);
    document.documentElement.dataset.replay = 'true';
    window.scrollTo({ top: 0, behavior: 'auto' });

    const chatEl = document.getElementById('chat-messages');
    const mapStatusEl = document.getElementById('map-status');
    consoleReplay = createConsoleReplay({
        video: rVideo, canvas: rCanvas, projectionRoot: projRoot, barHost: replayPanelEl,
        record, file, key: rigKey, resolveURL: libraryAssetURL,
        onGps(trail, jumped) {
            const coords = gpsTrail.features[0].geometry.coordinates;
            coords.length = 0;
            const stride = trail.length > 2048 ? Math.ceil(trail.length / 2048) : 1;
            for (let i = 0; i < trail.length; i += stride) coords.push([trail[i].lng, trail[i].lat]);
            const last = trail.at(-1);
            if (last && (coords.length === 0 || coords.at(-1)[0] !== last.lng || coords.at(-1)[1] !== last.lat)) coords.push([last.lng, last.lat]);
            map.getSource('gps-trail')?.setData(gpsTrail);
            if (last) {
                const firstFix = !currentPosition;
                currentPosition = [last.lng, last.lat];
                map.getSource('current-position')?.setData({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: currentPosition } }] });
                if (firstFix || jumped) map.jumpTo({ center: currentPosition, zoom: 15 });
                else if (isFollowing) map.easeTo({ center: currentPosition, duration: 500, essential: false });
                if (mapStatusEl) mapStatusEl.textContent = `GPS replay · ${last.lat.toFixed(4)}, ${last.lng.toFixed(4)}`;
            } else {
                currentPosition = null;
                map.getSource('current-position')?.setData({ type: 'FeatureCollection', features: [] });
                if (mapStatusEl) mapStatusEl.textContent = 'GPS -';
            }
        },
        onSensors(speedWindow, accelWindow) {
            resetSensors();
            for (const p of speedWindow) if (p.speed != null) pushSpeed(p.at, p.speed, p.accuracy);
            for (const a of accelWindow) pushAcceleration(a.at, a.x, a.y, a.z);
        },
        onSpeech(items) {
            if (!chatEl) return;
            chatEl.replaceChildren();
            for (const s of [...items].reverse().slice(0, 30)) {
                const row = document.createElement('button');
                row.type = 'button'; row.className = 'action-button'; row.disabled = true;
                row.textContent = s.text;
                chatEl.append(row);
            }
        },
        onExit: () => exitConsoleReplay(true),
    });
    const replayFocus = document.createElement('button');
    const syncFocusBtn = () => {
        const on = document.documentElement.dataset.focus === 'true';
        replayFocus.setAttribute('aria-pressed', String(on));
        replayFocus.textContent = on ? 'Exit focus' : 'Focus';
    };
    syncFocusBtn();
    replayFocus.onclick = () => { setFocusMode(document.documentElement.dataset.focus !== 'true'); syncFocusBtn(); };
    replayPanelEl.querySelector('.replay-bar')?.insertBefore(replayFocus, replayPanelEl.querySelector('.replay-bar')?.lastElementChild ?? null);
    window.dispatchEvent(new Event('resize'));
}

function exitConsoleReplay(rejoinLive = true) {
    if (!consoleReplay) return;
    consoleReplay.dispose(); consoleReplay = null;
    replayPanelEl?.remove(); replayPanelEl = null;
    delete document.documentElement.dataset.replay;
    resetTracking();
    speechPanel.render();
    if (rejoinLive && rigKey) void liveViewer.setKey(rigKey);
    window.dispatchEvent(new Event('resize'));
}
const rigKeyInput = document.getElementById('rig-key');
rigKeyInput.value = rigKey;
document.getElementById('rig-key-form').onsubmit = event => {
    event.preventDefault();
    rigKey = saveRigKey(rigKeyInput.value);
    // Switching rigs must not leave the previous rig's read session behind.
    void fetch('/api/library/playback-session', { method: 'DELETE', credentials: 'same-origin', cache: 'no-store' }).catch(() => {});
    resetTracking(); sensorMasterId = null;
    deviceState = emptyDeviceState(); cameraPanel.receive(null); liveViewer.updateDevice({ type: 'control_disconnected' }); updateDeviceStatusUI(); sensorWs.reconnect();
    void liveViewer.setKey(rigKey); libraryPanel.reset();
    setup.open = !rigKey;
    if (rigKey) {
        setupButton.focus();
        if (linkedReplay) void libraryPanel.openReplay(linkedReplay);
        else if (linkedRecording) void libraryPanel.open(linkedRecording);
    }
};

// Exported command functions
window.wizardCommands = {
    connectCamera: () => sendCommand('connect_camera'),
    disconnectCamera: () => sendCommand('disconnect_camera'),
    startStream: () => sendCommand(startAction()),
    stopStream: () => sendCommand('stop_stream'),
    speak: (text) => sendCommand('speak', { text }),
    shutdownCamera: () => sendCommand('shutdown_camera'),
};

sensorWs.onopen = () => {
    declarePurpose();   // Re-declare on every reconnect: the backend holds it per connection lifetime.
    console.log('Wizard WebSocket connected');
    updateDeviceStatusUI();
};

sensorWs.onclose = () => {
    console.log('Wizard WebSocket closed');
    liveViewer.updateDevice({ type: 'control_disconnected' });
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
    if (!consoleReplay) liveViewer.updateDevice(msg);
    managementPanel.receive(msg);
    switch (msg.type) {
        case 'management_result':
        case 'diagnostics':
        case 'analysis': // drawn by the live viewer
            break;
        case 'connection_established':
            console.log('Connected to server as wizard, ID:', msg.connectionId);
            break;

        case 'camera_status':
            cameraPanel.receive(msg);
            break;

        case 'device_connected':
        case 'device_disconnected':
        case 'device_state':
        case 'state_snapshot':
            deviceState = reduceDeviceState(deviceState, msg);
            if (msg.type === 'state_snapshot') {
                cameraPanel.receive(msg.deviceConnected ? msg.cameraStatus : null, msg.cameraStatusAgeMs);
            }
            else if (msg.type === 'device_connected' || msg.type === 'device_disconnected') { cameraPanel.receive(null); }
            updateDeviceStatusUI();
            const masterId = (msg.type === 'state_snapshot' ? msg.deviceState : msg)?.masterRecordingId;
            if (masterId && masterId !== sensorMasterId) { resetTracking(); sensorMasterId = masterId; }
            if (msg.type === 'device_disconnected') resetTracking();
            if (msg.type === 'state_snapshot' && msg.deviceConnected) {
                if (msg.sensor) handleSensorUpdate(msg.sensor, msg.sensorAgeMs ?? Infinity);
                if (msg.locationSensor) handleSensorUpdate(msg.locationSensor, msg.locationSensorAgeMs ?? Infinity);
            }
            break;

        case 'sensor_update':
            if (!consoleReplay) handleSensorUpdate(msg);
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
        cameraStatus.textContent = cameraConnectionLabel(deviceState);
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

    cameraPanel.render();
}

// =============================================================================
// SENSOR DATA HANDLING
// =============================================================================

function handleSensorUpdate(msg, receiptAgeMs = 0) {
    if (receiptAgeMs + (msg.data?.ageMs ?? 0) > 5000) return;
    const data = msg.data;
    const now = data?.timestamp || Date.now();

    if (data?.location) {
        const { lat, lng } = data.location;
        const accepted = updateGPSPosition(lng, lat, data.location);

        // Feed speed into sensor panel (only if GPS fix was accepted)
        if (accepted && data.location.speed != null) {
            pushSpeed(now, data.location.speed, data.location.accuracy);
        } else invalidateSpeed();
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
    // Keep the required map credits available, but collapse the text by default to reduce clutter.
    attributionControl: { compact: true },
});
function collapseMapAttribution() {
    const attribution = map.getContainer().querySelector('.maplibregl-ctrl-attrib.maplibregl-compact');
    const credits = attribution?.querySelector('.maplibregl-ctrl-attrib-inner');
    if (!credits?.textContent.trim()) return;
    attribution.classList.remove('maplibregl-compact-show');
    attribution.removeAttribute('open');
    map.off('styledata', collapseMapAttribution);
    map.off('sourcedata', collapseMapAttribution);
}
// Style data arrives after MapLibre's initial `load`, so collapse only after credits exist.
map.on('styledata', collapseMapAttribution);
map.on('sourcedata', collapseMapAttribution);
collapseMapAttribution();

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
    if (consoleReplay) return;
    const fresh = deviceState.connected && locationReceivedAt && Date.now() - locationReceivedAt < 15000;
    const node = document.getElementById('map-status');
    const text = fresh && currentPosition ? `${currentPosition[1].toFixed(5)}, ${currentPosition[0].toFixed(5)}`
        : locationReceivedAt ? `GPS stale · ${Math.floor((Date.now() - locationReceivedAt) / 1000)}s` : 'GPS —';
    if (node.textContent !== text) node.textContent = text;
}, 1000);
let currentPosition = null, sensorMasterId = null;
function resetTracking() {
    gpsGate.reset(); resetSensors(); currentPosition = null; lastTrailPoint = null; locationReceivedAt = 0;
    gpsTrail.features[0].geometry.coordinates.length = 0;
    map.getSource('gps-trail')?.setData(gpsTrail);
    map.getSource('current-position')?.setData({type:'FeatureCollection',features:[]});
}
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

    if (!gpsGate.accept([lng,lat], locationData?.accuracy, Date.now())) return false;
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
        if (coords.length > 4096) coords.splice(0, coords.length - 4096);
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
    return true;
}

// =============================================================================
// VIDEO PLAYER
// =============================================================================

function initializeControls() {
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
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initializeControls, { once: true });
else initializeControls();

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
