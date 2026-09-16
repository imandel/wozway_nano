import maplibregl from 'maplibre-gl';
import { createLiveViewer } from './live-viewer.js';
import { createLibraryPanel } from './recordings.js';
import { createManagementPanel } from './management.js';
import 'maplibre-gl/dist/maplibre-gl.css';
import ReconnectingWebSocket from 'reconnecting-websocket';
import { emptyDeviceState, reduceDeviceState } from './device-state.js';
import { createCameraPanel } from './camera-panel.js';
import { distance } from "@turf/distance";
import { point } from "@turf/helpers";
import { initSensorPanel, pushSpeed, pushAcceleration } from './sensors.js';

// =============================================================================
// CONFIGURATION
// =============================================================================

const streamDomain = import.meta.env.VITE_MEDIAMTX_DOMAIN;
const sensorServerUrl = import.meta.env.VITE_SENSOR_SERVER_URL || window.location.origin.replace(/^http/, 'ws');
const params = new URLSearchParams(window.location.search);
const videoStreamPath = params.get('stream') || 'live/stream_web';
const wsStreamPath = params.get('wsStream') || 'live/stream';
const incomingStreamPath = `/${videoStreamPath}/`;
const legacyMode = params.get('mode') === 'legacy';
const GPS_DISTANCE_THRESHOLD_METERS = 5;
const GPS_MIN_POINTS_BEFORE_FILTERING = 3;
const GPS_MAX_JUMP_METERS = 50;

console.log('Configuration:', {
    streamDomain,
    sensorServerUrl,
    videoStreamPath,
    wsStreamPath,
    mode: import.meta.env.MODE
});

// =============================================================================
// ELEMENTS
// =============================================================================

const video = document.getElementById('video');
video.controls = false;
video.muted = !legacyMode;
video.autoplay = true;
video.playsInline = true;

// Projection consumes this one decoder; do not create a second video/PiP playback path.
video.disablePictureInPicture = !legacyMode;

const message = document.getElementById('message');

// =============================================================================
// STATE
// =============================================================================

let defaultControls = false;
let deviceState = emptyDeviceState();

// =============================================================================
// HELPERS
// =============================================================================

const setMessage = (str) => {
    if (str !== '') {
        video.controls = false;
    } else {
        video.controls = defaultControls;
    }
    message.innerText = str;
};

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

const liveViewer = legacyMode ? null : createLiveViewer({ root: document.getElementById('live-panel'), video, stream: wsStreamPath });
const libraryPanel = createLibraryPanel(document.getElementById('recordings-panel'), () => rigKey);
void liveViewer?.setKey(rigKey);
const cameraPanel = createCameraPanel(document.getElementById('device-panel'), () => deviceState);
const managementPanel = createManagementPanel(document.getElementById('phone-management'), sendCommand, () => deviceState);
const rigKeyInput = document.getElementById('rig-key');
rigKeyInput.value = rigKey;
document.getElementById('rig-key-connect').onclick = () => {
    rigKey = rigKeyInput.value.trim();
    try { sessionStorage.setItem('wozway-rig-key', rigKey); } catch { /* Memory-only. */ }
    deviceState = emptyDeviceState(); cameraPanel.receive(null); updateDeviceStatusUI(); sensorWs.reconnect();
    void liveViewer?.setKey(rigKey); libraryPanel.reset();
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
    liveViewer?.updateDevice(msg);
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
            break;

        case 'device_connected':
        case 'device_disconnected':
        case 'device_state':
        case 'state_snapshot':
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
    const deviceDot = document.getElementById('device-status-dot');
    const cameraStatus = document.getElementById('camera-status');
    const streamStatus = document.getElementById('stream-status');
    const summaryCameraBattery = document.getElementById('summary-camera-battery');
    const summaryPhoneBattery = document.getElementById('summary-phone-battery');
    const shutdownBtn = document.getElementById('btn-shutdown-camera');

    // Device connection indicator
    if (deviceDot) {
        deviceDot.className = `status-dot ${deviceState.connected ? 'connected' : 'disconnected'}`;
    }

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
            pushSpeed(now, data.location.speed);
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
    center: [-73.955, 40.756],
    zoom: 14,
    attributionControl: false,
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
        recenterBtn.style.display = 'block';
    }
}

document.getElementById('recenter-btn')?.addEventListener('click', () => {
    isFollowing = true;
    document.getElementById('recenter-btn').style.display = 'none';

    if (currentPosition) {
        map.flyTo({
            center: currentPosition,
            zoom: 15,
            duration: 1000
        });
    }
});

function updateGPSPosition(lng, lat, locationData) {
    const coords = gpsTrail.features[0].geometry.coordinates;

    if (currentPosition) {
        const from = point(currentPosition);
        const to = point([lng, lat]);
        const dist = distance(from, to, { units: 'meters' });

        if (dist > GPS_MAX_JUMP_METERS) {
            console.warn(`GPS spike rejected: ${dist.toFixed(1)}m jump`);
            return;
        }
    }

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

    // First position - fly to it
    if (!currentPosition) {
        map.flyTo({
            center: [lng, lat],
            zoom: 15,
            essential: true
        });
    }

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
            essential: true
        });
    }
}

// =============================================================================
// VIDEO PLAYER
// =============================================================================

window.addEventListener('DOMContentLoaded', () => {
    // Explicit legacy only; never copy page query/key into media URLs.
    if (legacyMode) {
        document.getElementById('viewer-state').textContent = 'EXPLICIT LEGACY · MediaMTX';
        document.getElementById('projection').hidden = true;
        video.classList.remove('decoder-source'); video.controls = true;
        for (const id of ['projection-controls','talk','join-viewer','leave-viewer']) document.getElementById(id).hidden = true;
        document.getElementById('listen').onclick = () => video.play().catch(() => setMessage('Legacy playback blocked'));
        const script = document.createElement('script'); script.src = '/reader.js';
        script.onload = () => {
            try { new MediaMTXWebRTCReader({ url: new URL('whep', streamDomain + incomingStreamPath).toString(),
                onError: () => setMessage('Legacy preview unavailable; camera controls remain available.'),
                onTrack: evt => { setMessage(''); video.srcObject = evt.streams[0]; },
            }); } catch { setMessage('Legacy preview endpoint unavailable.'); }
        };
        script.onerror = () => setMessage('Legacy player unavailable.'); document.head.append(script);
    }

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
// PHRASES (TTS)
// =============================================================================

const PHRASES_KEY = 'commonPhrases';
let currentPhrases = [];

const phrasesTextarea = document.getElementById('phrases-textarea');
const sayingsFileInput = document.getElementById('sayings');
const applyButton = document.getElementById('apply-phrases');
const resetButton = document.getElementById('reset-phrases');
const phraseButtonsContainer = document.getElementById('phrase-buttons');
const phrasesDetails = document.getElementById('phrases-details');

function loadPhrasesFromStorage() {
    const stored = localStorage.getItem(PHRASES_KEY);
    if (stored) {
        try {
            currentPhrases = JSON.parse(stored);
            if (phrasesTextarea) {
                phrasesTextarea.value = currentPhrases.join('\n');
            }
            renderPhraseButtons();

            if (currentPhrases.length > 0 && phrasesDetails) {
                phrasesDetails.open = false;
            }
        } catch (e) {
            console.error('Failed to load phrases from localStorage:', e);
        }
    }
}

function savePhrasesToStorage(phrases) {
    localStorage.setItem(PHRASES_KEY, JSON.stringify(phrases));
}

// Handle file upload
sayingsFileInput?.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file && file.type === 'text/plain') {
        const reader = new FileReader();
        reader.onload = (event) => {
            if (phrasesTextarea) {
                phrasesTextarea.value = event.target.result;
            }
        };
        reader.readAsText(file);
    }
});

function renderPhraseButtons() {
    if (!phraseButtonsContainer) return;

    phraseButtonsContainer.innerHTML = '';

    let currentDetails = null;
    let currentButtonList = null;

    currentPhrases.forEach(phrase => {
        // Check if this is a markdown header (starts with #)
        if (phrase.startsWith('#')) {
            const headerText = phrase.replace(/^#+\s*/, '');

            const details = document.createElement('details');
            details.className = 'phrase-section';
            details.open = true;

            const summary = document.createElement('summary');
            summary.className = 'phrase-section-header';
            summary.textContent = headerText;
            details.appendChild(summary);

            const buttonList = document.createElement('div');
            buttonList.className = 'button-list phrase-section-buttons';
            details.appendChild(buttonList);

            phraseButtonsContainer.appendChild(details);

            currentDetails = details;
            currentButtonList = buttonList;
        } else {
            const button = document.createElement('button');
            button.className = 'action-button';
            button.textContent = phrase;
            button.onclick = () => handlePhraseClick(button);

            if (currentButtonList) {
                currentButtonList.appendChild(button);
            } else {
                phraseButtonsContainer.appendChild(button);
            }
        }
    });
}

function handlePhraseClick(button) {
    const text = button.textContent;
    console.log('Phrase clicked:', text);

    // Send speak command to device
    window.wizardCommands.speak(text);

    // Visual feedback
    if (button.classList) {
        button.classList.add('clicked');
        setTimeout(() => {
            button.classList.remove('clicked');
        }, 500);
    }
}

applyButton?.addEventListener('click', () => {
    const text = phrasesTextarea?.value || '';

    const phrases = text.split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0);

    currentPhrases = phrases;
    savePhrasesToStorage(currentPhrases);
    renderPhraseButtons();

    if (phrasesDetails) {
        phrasesDetails.open = false;
    }
});

resetButton?.addEventListener('click', () => {
    if (phrasesTextarea) phrasesTextarea.value = '';
    if (sayingsFileInput) sayingsFileInput.value = '';
    currentPhrases = [];
    localStorage.removeItem(PHRASES_KEY);
    if (phraseButtonsContainer) phraseButtonsContainer.innerHTML = '';
});

loadPhrasesFromStorage();

// =============================================================================
// CHAT INPUT
// =============================================================================

const chatInput = document.getElementById('chat-input');
const chatMessagesContainer = document.getElementById('chat-messages');

chatInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        const text = chatInput.value.trim();

        if (text.length > 0) {
            // Send speak command
            handlePhraseClick({ textContent: text });

            // Add to chat history
            addChatButton(text);

            // Clear input
            chatInput.value = '';
        }
    }
});

function addChatButton(text) {
    if (!chatMessagesContainer) return;

    const button = document.createElement('button');
    button.className = 'action-button';
    button.textContent = text;
    button.onclick = () => handlePhraseClick(button);

    // Insert at beginning (newest first)
    chatMessagesContainer.insertBefore(button, chatMessagesContainer.firstChild);
}

// =============================================================================
// HEARTBEAT
// =============================================================================

setInterval(() => {
    if (sensorWs.readyState === WebSocket.OPEN) {
        sensorWs.send(JSON.stringify({ type: 'ping' }));
    }
}, 10000);
window.addEventListener('pagehide', () => { liveViewer?.dispose(); libraryPanel.dispose(); cameraPanel.dispose(); managementPanel.dispose(); sensorWs.close(); });
window.addEventListener('pageshow', event => { if (event.persisted) window.location.reload(); });
