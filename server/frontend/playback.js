import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import * as Plot from '@observablehq/plot';
import JSZip from 'jszip';
import { PlaybackController } from './playback-sync.js';
import { libraryAssetURL, previewPlaybackError } from './recordings.js';
import { legacySessionURL, legacyVideoSpans, boundedResponseJSON, validateLegacySession, OFFLINE_LIMITS, readZipEntry, zipJSON, validateOfflineZip } from './legacy-playback-data.js';

// =============================================================================
// CONFIGURATION
// =============================================================================

// Online media/downloads use only authenticated, read-only /api/library routes.

// =============================================================================
// STATE
// =============================================================================

let sessions = [];
let currentSessionIndex = -1;
const controller = new PlaybackController();

// Units
const UNITS_KEY = 'sensorUnits';
let unitSystem = localStorage.getItem(UNITS_KEY) || 'metric';
const unitConvert = {
    speed: {
        metric: { label: 'km/h', convert: (ms) => ms * 3.6 },
        imperial: { label: 'mph', convert: (ms) => ms * 2.237 },
    },
    acceleration: {
        metric: { label: 'm/s²', convert: (v) => v },
        imperial: { label: 'ft/s²', convert: (v) => v * 3.281 },
    },
};

// =============================================================================
// ELEMENTS
// =============================================================================

const sessionListView = document.getElementById('session-list-view');
const playbackView = document.getElementById('playback-view');
const sessionListEl = document.getElementById('session-list');

const video = document.getElementById('playback-video');
const videoOverlay = document.getElementById('video-overlay');

const btnPlayPause = document.getElementById('btn-play-pause');
const btnPrev = document.getElementById('btn-prev-session');
const btnNext = document.getElementById('btn-next-session');
const btnBackToList = document.getElementById('btn-back-to-list');
const playbackRateSelect = document.getElementById('playback-rate');
const timeDisplay = document.getElementById('time-display');

const timelineSlider = document.getElementById('timeline-slider');
const timelinePlayhead = document.getElementById('timeline-playhead');
const timelineSegments = document.getElementById('timeline-segments');
const timelineMarkers = document.getElementById('timeline-markers');

const colorModeSelect = document.getElementById('color-mode');

const speedPlotEl = document.getElementById('pb-speed-plot');
const accelPlotEl = document.getElementById('pb-accel-plot');
const speedValueEl = document.getElementById('pb-speed-value');
const accelValueEl = document.getElementById('pb-accel-value');

const chatLogEl = document.getElementById('chat-log');

// =============================================================================
// INIT
// =============================================================================

controller.setVideoElement(video);

// Same rig key as the console; only read-only library cookies reach media/download elements.
let rigKey = '';
try { rigKey = sessionStorage.getItem('wozway-rig-key') || ''; } catch { /* memory-only */ }
let navigationEpoch = 0, navigation = new AbortController(), authQueue = Promise.resolve(), cookieKey = '';
const importedUrls = new Set();
const keyInput = document.getElementById('legacy-rig-key'), authStatus = document.getElementById('legacy-auth-status');
const playbackError = document.getElementById('legacy-playback-error');
keyInput.value = rigKey;
function newNavigation() {
    ++navigationEpoch; navigation.abort(); navigation = new AbortController();
    controller.unload();
    for (const url of importedUrls) URL.revokeObjectURL(url); importedUrls.clear();
    playbackError.textContent = '';
    speedValueEl.textContent = '--'; accelValueEl.textContent = '--';
    return { epoch: navigationEpoch, signal: navigation.signal, key: rigKey };
}
function stillCurrent(operation) { return operation.epoch === navigationEpoch && !operation.signal.aborted; }
function revokeReadSession() {
    const old = cookieKey; cookieKey = '';
    if (old) authQueue = authQueue.catch(() => {}).then(() => fetch('/api/library/playback-session', { method:'DELETE', headers:{Authorization:`Bearer ${old}`}, credentials:'same-origin', cache:'no-store', keepalive:true })).catch(() => {});
}
async function unlockReadSession(operation) {
    if (!operation.key) throw new Error('Enter the rig key to unlock online legacy playback. Offline ZIP import remains available.');
    cookieKey = operation.key;
    // An older exchange finishes before its queued revocation/new key exchange.
    authQueue = authQueue.catch(() => {}).then(async () => {
        if (!stillCurrent(operation)) return;
        const response = await fetch('/api/library/playback-session', { method:'POST', headers:{Authorization:`Bearer ${operation.key}`}, credentials:'same-origin', cache:'no-store' });
        if (!response.ok) throw new Error('Read-session authorization failed. Check rig key and same-origin server configuration.');
    });
    await authQueue;
}
async function legacyJSON(url, operation) {
    if (!stillCurrent(operation)) throw new DOMException('Cancelled','AbortError');
    const response = await fetch(libraryAssetURL(url), { headers:{Authorization:`Bearer ${operation.key}`}, credentials:'same-origin',cache:'no-store',signal:operation.signal });
    return boundedResponseJSON(response, operation.signal);
}
function showLoadMessage(target, text) {
    const message=document.createElement('div');message.className='loading-message';message.textContent=text;target.replaceChildren(message);
}
async function useKey(value) {
    newNavigation(); revokeReadSession(); rigKey=value.trim(); keyInput.value=rigKey;
    try { sessionStorage.setItem('wozway-rig-key',rigKey); } catch { /* memory-only */ }
    sessions=[];currentSessionIndex=-1;showSessionList({pushState:false});
    authStatus.textContent = rigKey ? 'Authorizing online playback…' : 'Online locked. Offline ZIP import remains available.';
    await loadSessionList();
}
document.getElementById('legacy-unlock').onclick=()=>void useKey(keyInput.value);
document.getElementById('legacy-lock').onclick=()=>void useKey('');
video.addEventListener('error',()=>{playbackError.textContent=previewPlaybackError(video.error);});


// Size the video to fit without black bars, capped at 60vh.
// The video sets the row height; the map fills the remaining width.
let videoAspect = 0;

function sizeVideoToFit() {
    if (!videoAspect) return;
    const maxH = window.innerHeight * 0.6;
    const mapMinW = 200;
    const availW = window.innerWidth - mapMinW;
    // Video width from aspect ratio at max height
    let w = maxH * videoAspect;
    let h = maxH;
    // If that's wider than available, shrink to fit width
    if (w > availW) {
        w = availW;
        h = w / videoAspect;
    }
    video.style.width = `${Math.round(w)}px`;
    video.style.height = `${Math.round(h)}px`;
}

video.addEventListener('loadedmetadata', () => {
    if (video.videoWidth && video.videoHeight) {
        videoAspect = video.videoWidth / video.videoHeight;
        sizeVideoToFit();
    }
});

window.addEventListener('resize', sizeVideoToFit);

// =============================================================================
// SESSION LIST
// =============================================================================

async function loadSessionList() {
    const operation = newNavigation();
    if (!operation.key) { showLoadMessage(sessionListEl,'Online locked. Enter a rig key above, or import an offline ZIP.'); return; }
    showLoadMessage(sessionListEl,'Authorizing and loading legacy sessions…');
    try {
        await unlockReadSession(operation);
        if (!stillCurrent(operation)) return;
        const result = await legacyJSON('/api/library/legacy/sessions',operation);
        if (!stillCurrent(operation)) return;
        if (!Array.isArray(result)) throw new Error('Invalid legacy session list.');
        sessions = result.slice(0,2000);
        authStatus.textContent = result.length>2000 ? 'Online unlocked · showing first 2,000 sessions.' : 'Online unlocked · read-only media cookie expires after 30 minutes. Refresh if playback expires.';
    } catch (err) {
        if (stillCurrent(operation)) { authStatus.textContent=err.message; showLoadMessage(sessionListEl,err.message); }
        return;
    }

    if (sessions.length === 0) {
        sessionListEl.innerHTML = '<div class="loading-message">No recorded sessions found.</div>';
        return;
    }

    sessionListEl.innerHTML = '';
    sessions.forEach((s, i) => {
        const card = document.createElement('div');
        card.className = 'session-card';

        const date = new Date(s.createdAt);
        const durMin = Math.floor(s.durationMs / 60000);
        const durSec = Math.floor((s.durationMs % 60000) / 1000);

        card.innerHTML = `
            <div class="session-card-left">
                <span class="session-card-date">${date.toLocaleDateString()} ${date.toLocaleTimeString()}</span>
                <span class="session-card-meta">
                    <span>${durMin}m ${durSec}s</span>
                    <span>${Number(s.sensorCount) || 0} sensor</span>
                    <span>${Number(s.speechCount) || 0} speech</span>
                </span>
            </div>
            <div class="session-card-right">
                <div class="session-card-badges">
                    <span class="session-badge ${s.hasVideo ? '' : 'inactive'}">video</span>
                    <span class="session-badge ${s.hasGPS ? '' : 'inactive'}">gps</span>
                    <span class="session-badge ${s.hasSpeech ? '' : 'inactive'}">chat</span>
                </div>
                <button class="session-download-btn" title="Download session" >download</button>
            </div>
        `;

        card.querySelector('.session-download-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            downloadBundle(s.id);
        });
        card.addEventListener('click', () => openSession(i));
        sessionListEl.appendChild(card);
    });
}

async function downloadBundle(sessionId) {
    const operation={epoch:navigationEpoch,signal:navigation.signal,key:rigKey};
    try {
        await unlockReadSession(operation);
        if (!stillCurrent(operation)) return;
        const a=document.createElement('a');
        a.href=libraryAssetURL(legacySessionURL(sessionId)+'/bundle');
        a.download='legacy-session.zip';a.click();
        authStatus.textContent='Bundle download requested. It streams directly to disk; originals remain unchanged.';
    } catch(error) { if(stillCurrent(operation)) authStatus.textContent=error.message; }
}

// =============================================================================
// BUNDLE IMPORT (offline playback)
// =============================================================================

const btnImport = document.getElementById('btn-import-bundle');
const bundleFileInput = document.getElementById('bundle-file-input');

btnImport.addEventListener('click', () => bundleFileInput.click());
bundleFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    bundleFileInput.value = '';
    await importBundle(file);
});

async function importBundle(file) {
    const operation=newNavigation(), created=[];
    showLoadMessage(sessionListEl,'Importing bounded offline bundle…');
    try {
        await validateOfflineZip(file);
        if(!stillCurrent(operation))return;
        const zip=await JSZip.loadAsync(file);
        if(!stillCurrent(operation))return;
        const manifest=await zipJSON(zip.file('manifest.json'),operation.signal);
        const sessionData=validateLegacySession(await zipJSON(zip.file('session.json'),operation.signal));
        if(!Array.isArray(manifest.videos)||manifest.videos.length>OFFLINE_LIMITS.videos)throw new Error('Invalid or excessive offline video entries.');
        let expanded=2*OFFLINE_LIMITS.jsonBytes;const videoTimespans=[]; // Reserve both bounded metadata entries.
        for(const v of manifest.videos) {
            if(!v || typeof v.filename!=='string' || !/^[A-Za-z0-9_.-]+\.(mp4|webm)$/i.test(v.filename) || !Number.isFinite(v.startMs) || v.startMs<=0 || !Number.isFinite(v.durationSec) || v.durationSec<=0 || v.durationSec>86400)throw new Error('Offline video timing or filename is invalid/unknown.');
            const entry=zip.file(v.filename);if(!entry)continue;
            const content=await readZipEntry(entry,Math.min(OFFLINE_LIMITS.videoBytes,OFFLINE_LIMITS.expandedBytes-expanded),operation.signal);
            expanded+=content.size;
            if(!stillCurrent(operation))return;
            const mime=/\.webm$/i.test(v.filename)?'video/webm':'video/mp4';
            const url=URL.createObjectURL(new Blob(content.chunks,{type:mime}));created.push(url);
            videoTimespans.push({startServerTs:v.startMs,endServerTs:v.startMs+v.durationSec*1000,durationSec:v.durationSec,url,_blobUrl:true});
        }
        if(!stillCurrent(operation))return;
        videoTimespans.sort((a,b)=>a.startServerTs-b.startServerTs);
        if(videoTimespans.length)sessionData.startTimestamp=videoTimespans[0].startServerTs;
        sessionListView.style.display='none';playbackView.style.display='flex';isFollowing=true;
        document.getElementById('pb-recenter-btn').style.display='none';
        for(const url of created)importedUrls.add(url);created.length=0;
        controller.loadSession(sessionData,videoTimespans);
        renderTimeline(sessionData,videoTimespans);renderChatLog(sessionData.speechEvents);initMap(sessionData);renderPlots(sessionData);
        btnPrev.disabled=true;btnNext.disabled=true;currentSessionIndex=-1;
        authStatus.textContent='Offline ZIP loaded locally. No online media request or rig key required.';
    } catch(error) { if(stillCurrent(operation))showLoadMessage(sessionListEl,error.message||'Offline import failed.'); }
    finally { for(const url of created)URL.revokeObjectURL(url); }
}

// =============================================================================
// SESSION LOADING
// =============================================================================

async function openSession(index, { pushState = true } = {}) {
    const meta = sessions[index]; if(!meta)return;
    const operation=newNavigation(); currentSessionIndex = index;

    if (pushState) {
        history.pushState({ sessionId: meta.id }, '', `?session=${encodeURIComponent(meta.id)}`);
    }

    sessionListView.style.display = 'none';
    playbackView.style.display = 'flex';

    chatLogEl.innerHTML = '<div class="loading-message">Loading session…</div>';
    isFollowing = true;
    document.getElementById('pb-recenter-btn').style.display = 'none';

    try {
        await unlockReadSession(operation);
        if(!stillCurrent(operation))return;
        const sessionData=validateLegacySession(await legacyJSON(legacySessionURL(meta.id),operation));
        if(!stillCurrent(operation))return;
        const videoTimespans=legacyVideoSpans(sessionData);
        const unknown=sessionData.videoTimespans.length-videoTimespans.length;
        if(unknown)playbackError.textContent=`${unknown} segment(s) have unknown timing and are not linked to seek. Download the bundle to inspect originals; no clock was invented.`;

        // Clip session start to first video if available, so playback begins at the action
        if (videoTimespans.length > 0) {
            sessionData.startTimestamp = videoTimespans[0].startServerTs;
        }

        controller.loadSession(sessionData, videoTimespans);

        renderTimeline(sessionData, videoTimespans);
        renderChatLog(sessionData.speechEvents);
        initMap(sessionData);
        renderPlots(sessionData);
        updateNavButtons();

    } catch (err) {
        if(stillCurrent(operation)){playbackError.textContent=err.message;showLoadMessage(chatLogEl,err.message||'Failed to load session.');}
    }
}

function showSessionList({ pushState = true } = {}) {
    newNavigation();
    sessionListView.style.display = '';
    playbackView.style.display = 'none';

    if (pushState) {
        history.pushState({}, '', window.location.pathname);
    }
}

function updateNavButtons() {
    btnPrev.disabled = currentSessionIndex >= sessions.length - 1;
    btnNext.disabled = currentSessionIndex <= 0;
}

// =============================================================================
// TIMELINE
// =============================================================================

function renderTimeline(session, videoTimespans) {
    const duration = session.endTimestamp - session.startTimestamp;
    if (duration <= 0) return;

    // Video segment blocks
    timelineSegments.innerHTML = '';
    for (const span of videoTimespans) {
        const left = ((span.startServerTs - session.startTimestamp) / duration) * 100;
        const width = ((span.endServerTs - span.startServerTs) / duration) * 100;
        const block = document.createElement('div');
        block.className = 'timeline-segment-block';
        block.style.left = `${left}%`;
        block.style.width = `${Math.max(width, 0.3)}%`;
        timelineSegments.appendChild(block);
    }

    // Speech markers
    timelineMarkers.innerHTML = '';
    for (const evt of session.speechEvents) {
        if (evt.event !== 'started') continue;
        const left = ((evt.ts - session.startTimestamp) / duration) * 100;
        const marker = document.createElement('div');
        marker.className = 'timeline-speech-marker';
        marker.style.left = `${left}%`;
        timelineMarkers.appendChild(marker);
    }
}

// =============================================================================
// CHAT LOG
// =============================================================================

let chatEntryElements = [];

function renderChatLog(speechEvents) {
    chatLogEl.innerHTML = '';
    chatEntryElements = [];

    // Filter to just "started" events (one per utterance)
    const utterances = speechEvents.filter(e => e.event === 'started');

    if (utterances.length === 0) {
        chatLogEl.innerHTML = '<div class="loading-message">No chat events in this session.</div>';
        return;
    }

    for (const evt of utterances) {
        const row = document.createElement('div');
        row.className = 'chat-log-entry';

        const relMs = evt.ts - controller.startTime;
        const timeStr = formatTime(relMs);

        row.innerHTML = `
            <span class="chat-log-time">${timeStr}</span>
            <span class="chat-log-text">${escapeHtml(evt.text)}</span>
        `;

        row.addEventListener('click', () => {
            controller.seek(evt.ts);
        });

        row._ts = evt.ts;
        chatLogEl.appendChild(row);
        chatEntryElements.push(row);
    }
}

function updateChatHighlight(currentTime) {
    let activeEl = null;
    for (const el of chatEntryElements) {
        if (el._ts <= currentTime) {
            activeEl = el;
        }
        el.classList.remove('active');
    }
    if (activeEl) {
        activeEl.classList.add('active');
        // Scroll into view if needed
        const container = chatLogEl;
        const elTop = activeEl.offsetTop - container.offsetTop;
        const elBottom = elTop + activeEl.offsetHeight;
        if (elTop < container.scrollTop || elBottom > container.scrollTop + container.clientHeight) {
            activeEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
    }
}

// =============================================================================
// MAP
// =============================================================================

let map = null;
let mapLoaded = false;
let sessionGpsTrail = [];
let isFollowing = true;
let currentPosition = null;

function initMap(session) {
    sessionGpsTrail = session.gpsTrail;

    if (!map) {
        map = new maplibregl.Map({
            container: 'playback-map',
            style: 'https://tiles.openfreemap.org/styles/bright',
            center: [-73.955, 40.756],
            zoom: 14,
            attributionControl: false,
        });

        map.on('load', () => {
            mapLoaded = true;
            setupMapLayers();
            if (controller.session) loadTrailData(controller.session);
        });

        map.on('click', 'gps-trail-line', handleMapClick);
        map.on('mouseenter', 'gps-trail-line', () => { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'gps-trail-line', () => { map.getCanvas().style.cursor = ''; });

        // Re-center behavior (matches main page)
        map.on('mousedown', () => { isFollowing = false; showRecenterButton(); });
        map.on('touchstart', () => { isFollowing = false; showRecenterButton(); });
        map.on('dragstart', () => { isFollowing = false; showRecenterButton(); });

        document.getElementById('pb-recenter-btn')?.addEventListener('click', () => {
            isFollowing = true;
            document.getElementById('pb-recenter-btn').style.display = 'none';
            if (currentPosition) {
                map.flyTo({ center: currentPosition, zoom: 15, duration: 1000 });
            }
        });
    } else {
        loadTrailData(session);
    }
}

function setupMapLayers() {
    // GPS trail source
    map.addSource('gps-trail', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
        lineMetrics: true,
    });

    // Trail shadow
    map.addLayer({
        id: 'gps-trail-shadow',
        type: 'line',
        source: 'gps-trail',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
            'line-color': '#000',
            'line-width': 6,
            'line-opacity': 0.2,
            'line-blur': 2,
        },
    });

    // Trail line (colored)
    map.addLayer({
        id: 'gps-trail-line',
        type: 'line',
        source: 'gps-trail',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
            'line-color': '#3b82f6',
            'line-width': 4,
            'line-opacity': 0.8,
        },
    });

    // Current position source
    map.addSource('current-position', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
    });

    // Position outer circle
    map.addLayer({
        id: 'current-position-outer',
        type: 'circle',
        source: 'current-position',
        paint: { 'circle-radius': 12, 'circle-color': '#ffffff', 'circle-opacity': 1 },
    });

    // Position inner circle
    map.addLayer({
        id: 'current-position-inner',
        type: 'circle',
        source: 'current-position',
        paint: { 'circle-radius': 8, 'circle-color': '#3b82f6', 'circle-opacity': 1 },
    });

    // Speech event markers on trail (added BEFORE position so position renders on top)
    map.addSource('speech-markers', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
    });

    map.addLayer({
        id: 'speech-markers-layer',
        type: 'circle',
        source: 'speech-markers',
        paint: {
            'circle-radius': 4,
            'circle-color': '#d59f49',
            'circle-stroke-color': '#fff',
            'circle-stroke-width': 1,
        },
    });
}

function loadTrailData(session) {
    if (!mapLoaded) return;

    if (session.gpsTrail.length === 0) {
        map.getSource('gps-trail').setData({ type: 'FeatureCollection', features: [] });
        map.getSource('current-position').setData({ type: 'FeatureCollection', features: [] });
        map.getSource('speech-markers').setData({ type: 'FeatureCollection', features: [] });
        map._trailFeature = null;
        map._trailGpsPoints = [];
        return;
    }

    const coords = session.gpsTrail.map(p => [p.lng, p.lat]);

    // Compute per-point properties for coloring
    const speeds = session.gpsTrail.map(p => p.speed ?? 0);
    const maxSpeed = Math.max(...speeds, 0.1);

    // Compute accel magnitudes aligned to GPS points by nearest timestamp
    const accelAtPoints = session.gpsTrail.map(p => {
        if (session.imuSamples.length === 0) return 0;
        const nearest = findNearestInArray(session.imuSamples, p.ts, 'ts');
        return nearest ? nearest.accelMag : 0;
    });
    const maxAccel = Math.max(...accelAtPoints.map(Math.abs), 0.1);

    // Build a feature with per-coordinate properties encoded as a LineString
    // For coloring we'll use line-gradient with line-metrics
    const feature = {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: coords },
        properties: {
            timestamps: session.gpsTrail.map(p => p.ts),
            speeds,
            maxSpeed,
            accels: accelAtPoints,
            maxAccel,
        },
    };

    // Store for coloring updates
    map._trailFeature = feature;
    map._trailGpsPoints = session.gpsTrail;

    map.getSource('gps-trail').setData({
        type: 'FeatureCollection',
        features: [feature],
    });

    // Speech markers at GPS positions
    const speechFeatures = [];
    for (const evt of session.speechEvents) {
        if (evt.event !== 'started') continue;
        const nearest = findNearestGpsPoint(session.gpsTrail, evt.ts);
        if (nearest) {
            speechFeatures.push({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [nearest.lng, nearest.lat] },
                properties: { text: evt.text, ts: evt.ts },
            });
        }
    }
    map.getSource('speech-markers').setData({
        type: 'FeatureCollection',
        features: speechFeatures,
    });

    // Fit map to trail bounds
    if (coords.length > 0) {
        const bounds = coords.reduce(
            (b, c) => {
                b[0][0] = Math.min(b[0][0], c[0]);
                b[0][1] = Math.min(b[0][1], c[1]);
                b[1][0] = Math.max(b[1][0], c[0]);
                b[1][1] = Math.max(b[1][1], c[1]);
                return b;
            },
            [[Infinity, Infinity], [-Infinity, -Infinity]]
        );
        map.fitBounds(bounds, { padding: 40, maxZoom: 16 });
    }

    applyMapColoring();
}

function applyMapColoring() {
    if (!mapLoaded || !map._trailFeature) return;

    const feature = map._trailFeature;
    const mode = colorModeSelect.value;
    const coords = feature.geometry.coordinates;
    if (coords.length < 2) return;

    const { speeds, maxSpeed, accels, maxAccel } = feature.properties;

    // Build line-gradient stops
    const stops = [];
    const totalLen = coords.length - 1;

    for (let i = 0; i < coords.length; i++) {
        const t = i / totalLen;
        let color;

        if (mode === 'speed') {
            const norm = (speeds[i] ?? 0) / maxSpeed;
            color = valueToColor(norm);
        } else if (mode === 'acceleration') {
            const norm = Math.min(Math.abs(accels[i] ?? 0) / maxAccel, 1);
            color = valueToColor(norm);
        } else if (mode === 'chat') {
            // Check proximity to speech events
            const ts = feature.properties.timestamps[i];
            const nearSpeech = controller.session?.speechEvents.some(
                e => e.event === 'started' && Math.abs(e.ts - ts) < 5000
            );
            color = nearSpeech ? '#d59f49' : '#3b82f6';
        } else {
            color = '#3b82f6';
        }

        stops.push(t, color);
    }

    // line-gradient and line-color are mutually exclusive in MapLibre.
    // We always use line-gradient for colored trails.
    try {
        map.setPaintProperty('gps-trail-line', 'line-gradient', [
            'interpolate', ['linear'], ['line-progress'],
            ...stops,
        ]);
    } catch (e) {
        console.warn('Failed to set line-gradient:', e);
    }
}

function handleMapClick(e) {
    if (!e.features || e.features.length === 0) return;
    if (!map._trailGpsPoints || map._trailGpsPoints.length === 0) return;

    const clickLng = e.lngLat.lng;
    const clickLat = e.lngLat.lat;

    // Find nearest GPS point
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < map._trailGpsPoints.length; i++) {
        const p = map._trailGpsPoints[i];
        const d = (p.lng - clickLng) ** 2 + (p.lat - clickLat) ** 2;
        if (d < bestDist) { bestDist = d; bestIdx = i; }
    }

    controller.seek(map._trailGpsPoints[bestIdx].ts);
}

function showRecenterButton() {
    const btn = document.getElementById('pb-recenter-btn');
    if (btn) btn.style.display = 'block';
}

function updateMapPosition(currentTime) {
    if (!mapLoaded || !sessionGpsTrail.length) return;

    const nearest = findNearestGpsPoint(sessionGpsTrail, currentTime);
    if (!nearest) return;

    currentPosition = [nearest.lng, nearest.lat];

    map.getSource('current-position').setData({
        type: 'FeatureCollection',
        features: [{
            type: 'Feature',
            geometry: { type: 'Point', coordinates: currentPosition },
        }],
    });

    if (isFollowing) {
        map.easeTo({ center: currentPosition, duration: 700, essential: true });
    }
}

// =============================================================================
// SENSOR PLOTS
// =============================================================================

let speedPlotData = [];
let accelPlotData = [];

function renderPlots(session) {
    const speedConv = unitConvert.speed[unitSystem];
    const accelConv = unitConvert.acceleration[unitSystem];

    document.getElementById('pb-speed-unit').textContent = speedConv.label;
    document.getElementById('pb-accel-unit').textContent = accelConv.label;

    speedPlotData = session.gpsTrail
        .filter(p => p.speed != null)
        .map(p => ({ time: p.ts - session.startTimestamp, value: speedConv.convert(p.speed) }));

    accelPlotData = session.imuSamples.map(p => ({
        time: p.ts - session.startTimestamp,
        value: accelConv.convert(p.accelMag),
    }));

    renderPlot(speedPlotEl, speedPlotData, speedConv.label);
    renderPlot(accelPlotEl, accelPlotData, accelConv.label);
}

function renderPlot(el, data, label) {
    if (data.length < 2) {
        el.innerHTML = '';
        return;
    }

    const width = el.clientWidth || 400;
    const plot = Plot.plot({
        width,
        height: 64,
        marginTop: 4,
        marginRight: 8,
        marginBottom: 16,
        marginLeft: 36,
        x: { type: 'linear', axis: null },
        y: { grid: true, label: null, nice: true },
        marks: [
            Plot.lineY(data, { x: 'time', y: 'value', strokeWidth: 1.5, stroke: '#e8e3d3' }),
        ],
        style: {
            background: 'transparent',
            fontSize: '11px',
            color: '#999',
        },
    });

    el.replaceChildren(plot);

    // Add playhead element
    let playhead = el.querySelector('.plot-playhead');
    if (!playhead) {
        playhead = document.createElement('div');
        playhead.className = 'plot-playhead';
        el.appendChild(playhead);
    }

    // Click to seek
    el.style.cursor = 'pointer';
    el.onclick = (e) => {
        const rect = el.getBoundingClientRect();
        const clickX = e.clientX - rect.left;
        const innerLeft = 36;  // marginLeft
        const innerRight = 8;  // marginRight
        const innerWidth = rect.width - innerLeft - innerRight;
        const pct = Math.max(0, Math.min(1, (clickX - innerLeft) / innerWidth));
        const ts = controller.startTime + pct * controller.duration;
        controller.seek(ts);
    };
}

function updatePlotPlayheads(currentTime) {
    const elapsed = currentTime - controller.startTime;
    const duration = controller.duration;
    if (duration <= 0) return;

    const pct = (elapsed / duration) * 100;

    for (const el of [speedPlotEl, accelPlotEl]) {
        const playhead = el.querySelector('.plot-playhead');
        if (playhead) {
            // Account for plot margins (marginLeft: 36, marginRight: 8)
            const plotWidth = el.clientWidth || 400;
            const innerLeft = 36;
            const innerWidth = plotWidth - 36 - 8;
            const px = innerLeft + (elapsed / duration) * innerWidth;
            playhead.style.left = `${px}px`;
        }
    }

    // Update current readouts
    if (speedPlotData.length > 0) {
        const nearest = findNearestInArray(speedPlotData, elapsed, 'time');
        speedValueEl.textContent = nearest ? nearest.value.toFixed(1) : '--';
    }

    if (accelPlotData.length > 0) {
        const nearest = findNearestInArray(accelPlotData, elapsed, 'time');
        accelValueEl.textContent = nearest ? nearest.value.toFixed(1) : '--';
    }
}

// =============================================================================
// VIDEO OVERLAY
// =============================================================================

function updateVideoOverlay(currentTime) {
    const span = controller.findVideoSpan(currentTime);
    if (span) {
        videoOverlay.classList.add('hidden');
    } else {
        videoOverlay.classList.remove('hidden');
    }
}

// =============================================================================
// TRANSPORT CONTROLS
// =============================================================================

btnPlayPause.addEventListener('click', () => {
    if (controller.isPlaying) {
        controller.pause();
    } else {
        controller.play();
    }
});

btnPrev.addEventListener('click', () => {
    if (currentSessionIndex < sessions.length - 1) {
        openSession(currentSessionIndex + 1);
    }
});

btnNext.addEventListener('click', () => {
    if (currentSessionIndex > 0) {
        openSession(currentSessionIndex - 1);
    }
});

btnBackToList.addEventListener('click', showSessionList);

playbackRateSelect.addEventListener('change', () => {
    controller.setRate(parseFloat(playbackRateSelect.value));
});

colorModeSelect.addEventListener('change', applyMapColoring);

const unitsToggle = document.getElementById('pb-units-toggle');
unitsToggle.textContent = unitSystem;
unitsToggle.addEventListener('click', () => {
    unitSystem = unitSystem === 'metric' ? 'imperial' : 'metric';
    localStorage.setItem(UNITS_KEY, unitSystem);
    unitsToggle.textContent = unitSystem;
    document.getElementById('pb-speed-unit').textContent = unitConvert.speed[unitSystem].label;
    document.getElementById('pb-accel-unit').textContent = unitConvert.acceleration[unitSystem].label;
    if (controller.session) renderPlots(controller.session);
});

// Timeline slider
let sliderDragging = false;
let wasPlayingBeforeScrub = false;

timelineSlider.addEventListener('mousedown', () => {
    sliderDragging = true;
    wasPlayingBeforeScrub = controller.isPlaying;
    if (controller.isPlaying) controller.pause();
});

timelineSlider.addEventListener('touchstart', () => {
    sliderDragging = true;
    wasPlayingBeforeScrub = controller.isPlaying;
    if (controller.isPlaying) controller.pause();
}, { passive: true });

timelineSlider.addEventListener('input', () => {
    const pct = timelineSlider.value / 1000;
    const ts = controller.startTime + pct * controller.duration;
    controller.seek(ts);
});

function endScrub() {
    if (!sliderDragging) return;
    sliderDragging = false;
    if (wasPlayingBeforeScrub) controller.play();
}

timelineSlider.addEventListener('mouseup', endScrub);
timelineSlider.addEventListener('touchend', endScrub);
timelineSlider.addEventListener('change', endScrub);

// =============================================================================
// UNIFIED TIME UPDATE
// =============================================================================

controller.onTimeUpdate((currentTime, ctrl) => {
    // Play/pause button
    btnPlayPause.textContent = ctrl.isPlaying ? '⏸' : '▶';

    // Timeline
    if (!sliderDragging) {
        timelineSlider.value = Math.round(ctrl.progress * 1000);
    }
    timelinePlayhead.style.left = `${ctrl.progress * 100}%`;

    // Time display
    timeDisplay.textContent = `${formatTime(ctrl.elapsed)} / ${formatTime(ctrl.duration)}`;

    // Video overlay
    updateVideoOverlay(currentTime);

    // Map
    updateMapPosition(currentTime);

    // Plots
    updatePlotPlayheads(currentTime);

    // Chat
    updateChatHighlight(currentTime);
});

// =============================================================================
// HELPERS
// =============================================================================

function formatTime(ms) {
    const totalSec = Math.floor(Math.abs(ms) / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    return `${min}:${String(sec).padStart(2, '0')}`;
}

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

function findNearestGpsPoint(trail, ts) {
    if (trail.length === 0) return null;

    // Binary search for efficiency
    let lo = 0, hi = trail.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (trail[mid].ts < ts) lo = mid + 1;
        else hi = mid;
    }

    // Check neighbors
    const candidates = [lo - 1, lo, lo + 1].filter(i => i >= 0 && i < trail.length);
    let best = candidates[0];
    let bestDist = Math.abs(trail[best].ts - ts);
    for (const i of candidates) {
        const d = Math.abs(trail[i].ts - ts);
        if (d < bestDist) { bestDist = d; best = i; }
    }
    return trail[best];
}

function findNearestInArray(arr, target, key) {
    if (arr.length === 0) return null;
    let lo = 0, hi = arr.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid][key] < target) lo = mid + 1;
        else hi = mid;
    }
    const candidates = [lo - 1, lo].filter(i => i >= 0 && i < arr.length);
    let best = candidates[0];
    let bestDist = Math.abs(arr[best][key] - target);
    for (const i of candidates) {
        const d = Math.abs(arr[i][key] - target);
        if (d < bestDist) { bestDist = d; best = i; }
    }
    return arr[best];
}

function valueToColor(norm) {
    // Blue (0) → Yellow (0.5) → Red (1)
    norm = Math.max(0, Math.min(1, norm));
    let r, g, b;
    if (norm < 0.5) {
        const t = norm * 2;
        r = Math.round(59 + (234 - 59) * t);
        g = Math.round(130 + (179 - 130) * t);
        b = Math.round(246 + (8 - 246) * t);
    } else {
        const t = (norm - 0.5) * 2;
        r = Math.round(234 + (239 - 234) * t);
        g = Math.round(179 + (68 - 179) * t);
        b = Math.round(8 + (68 - 8) * t);
    }
    return `rgb(${r},${g},${b})`;
}

// =============================================================================
// URL ROUTING
// =============================================================================

function checkUrlForSession() {
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get('session');
    if (sessionId) {
        // Find session in list and open it
        const idx = sessions.findIndex(s => s.id === sessionId);
        if (idx >= 0) {
            openSession(idx);
        }
    }
}

// =============================================================================
// STARTUP
// =============================================================================

window.addEventListener('popstate', () => {
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get('session');
    if (sessionId) {
        const idx = sessions.findIndex(s => s.id === sessionId);
        if (idx >= 0) {
            openSession(idx, { pushState: false });
        }
    } else {
        showSessionList({ pushState: false });
    }
});

window.addEventListener('DOMContentLoaded', async () => {
    await loadSessionList();
    checkUrlForSession();
});

// Handle window resize for plots
window.addEventListener('resize', () => {
    if (controller.session) {
        renderPlots(controller.session);
    }
});

window.addEventListener('pagehide',()=>{newNavigation();revokeReadSession();map?.remove();});
window.addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
