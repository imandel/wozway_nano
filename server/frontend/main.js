import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import ReconnectingWebSocket from 'reconnecting-websocket';
import { distance } from "@turf/distance";
import { point } from "@turf/helpers";

// Configuration
const streamDomain = import.meta.env.VITE_MEDIAMTX_DOMAIN;
const sensorServerUrl = import.meta.env.VITE_SENSOR_SERVER_URL;
const params = new URLSearchParams(window.location.search);
const streamPath = params.get('stream') || 'live/stream_web';
const incomingStreamPath = `/${streamPath}/`;
const micStreamName = 'wizard';
const GPS_DISTANCE_THRESHOLD_METERS = 5
const GPS_MIN_POINTS_BEFORE_FILTERING = 3

console.log('Configuration:', {
    streamDomain,
    mode: import.meta.env.MODE
});

// Elements
const video = document.getElementById('video');
const message = document.getElementById('message');
const micButton = document.getElementById('micButton');

// State
let defaultControls = false;
let isMicStreaming = false;
let micPublisher = null;

// Helper functions
const setMessage = (str) => {
    if (str !== '') {
        video.controls = false;
    } else {
        video.controls = defaultControls;
    }
    message.innerText = str;
};

const parseBoolString = (str, defaultVal) => {
    str = (str || '');
    if (['1', 'yes', 'true'].includes(str.toLowerCase())) {
        return true;
    }
    if (['0', 'no', 'false'].includes(str.toLowerCase())) {
        return false;
    }
    return defaultVal;
};

const loadAttributesFromQuery = () => {
    const params = new URLSearchParams(window.location.search);
    video.controls = parseBoolString(params.get('controls'), true);
    video.muted = parseBoolString(params.get('muted'), true);
    video.autoplay = parseBoolString(params.get('autoplay'), true);
    video.playsInline = parseBoolString(params.get('playsinline'), true);
    defaultControls = video.controls;
};

// Microphone functions
const setMicStatus = (state) => {
    micButton.className = state;
};

const startMicStreaming = async () => {
    try {
        setMicStatus('loading');

        const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                autoGainControl: true,
                echoCancellation: true,
                noiseSuppression: true
            },
            video: false
        });

        const whipUrl = `${streamDomain}/${micStreamName}/whip`;

        micPublisher = new MediaMTXWebRTCPublisher({
            url: whipUrl,
            stream: stream,
            videoCodec: '',
            videoBitrate: 0,
            audioCodec: 'opus/48000',
            audioBitrate: 64,
            audioVoice: true,
            onError: (err) => {
                console.error('Mic streaming error:', err);
                setMicStatus('error');
                setTimeout(() => {
                    setMicStatus('');
                    isMicStreaming = false;
                }, 2000);
            },
            onConnected: () => {
                setMicStatus('active');
            }
        });

        isMicStreaming = true;

    } catch (err) {
        console.error('Microphone access failed:', err);
        setMicStatus('error');
        setTimeout(() => {
            setMicStatus('');
            isMicStreaming = false;
        }, 2000);
    }
};

const stopMicStreaming = () => {
    if (micPublisher) {
        micPublisher.close();
        micPublisher = null;
    }

    isMicStreaming = false;
    setMicStatus('');
};

// Event listeners
micButton.addEventListener('click', () => {
    if (isMicStreaming) {
        stopMicStreaming();
    } else {
        startMicStreaming();
    }
});

// Initialize
window.addEventListener('DOMContentLoaded', () => {
    loadAttributesFromQuery();

    // Start receiving video/audio stream
    new MediaMTXWebRTCReader({
        url: new URL('whep', streamDomain + incomingStreamPath) + window.location.search,
        onError: (err) => {
            setMessage(err);
        },
        onTrack: (evt) => {
            setMessage('');
            video.srcObject = evt.streams[0];
        },
    });

    // Check if WebRTC is supported for microphone
    if (!navigator.mediaDevices) {
        micButton.style.display = 'none';
    }
});

// Map

const map = new maplibregl.Map({
    container: 'map',
    style: 'https://tiles.openfreemap.org/styles/bright',
    center: [-73.955, 40.756],
    zoom: 14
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

map.on('load', () => {
    // Add GPS trail source
    map.addSource('gps-trail', {
        'type': 'geojson',
        'data': gpsTrail
    });

    // Add GPS trail line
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

    // Add trail shadow for depth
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
    }, 'gps-trail-line');

    map.addSource('current-position', {
        'type': 'geojson',
        'data': {
            'type': 'FeatureCollection',
            'features': []
        }
    });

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

const sensorWs = new ReconnectingWebSocket(`${sensorServerUrl}/?stream=${streamPath}&type=viewer`, [], {
    maxRetries: 10,
    reconnectionDelayGrowFactor: 1.3,
    maxReconnectionDelay: 10000,
    minReconnectionDelay: 1000,
    connectionTimeout: 4000,
});
sensorWs.onmessage = (event) => {
    try {
        const message = JSON.parse(event.data);

        if (message.type === 'sensor_update' && message.data && message.data.location) {
            const { lat, lng } = message.data.location;
            const coords = gpsTrail.features[0].geometry.coordinates;

            // Determine if we should add this point to the trail
            let shouldAddToTrail = false;

            if (coords.length < GPS_MIN_POINTS_BEFORE_FILTERING) {
                // Always add initial points
                shouldAddToTrail = true;
            } else if (lastTrailPoint) {
                // Check distance from last added trail point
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

            // Always update current position marker
            if (!currentPosition) {
                map.flyTo({
                    center: [lng, lat],
                    zoom: 15,
                    essential: true
                });
            }

            addGPSPoint(lng, lat);
        }
    } catch (err) {
        console.error('Error processing sensor data:', err);
    }
};

sensorWs.onerror = (error) => {
    console.error('Sensor WebSocket error:', error);
};

sensorWs.onclose = () => {
    console.log('Sensor WebSocket closed');
};


let isFollowing = true;
let userInteractionTimeout = null;

map.on('mousedown', () => {
    isFollowing = false;
    clearRecenterButton();
});

map.on('touchstart', () => {
    isFollowing = false;
    clearRecenterButton();
});

// Also detect zoom/pan
map.on('dragstart', () => {
    isFollowing = false;
    clearRecenterButton();
});

// Show re-center button when not following
function clearRecenterButton() {
    const recenterBtn = document.getElementById('recenter-btn');
    if (recenterBtn) {
        recenterBtn.style.display = 'block';
    }
}

document.getElementById('recenter-btn').addEventListener('click', () => {
    isFollowing = true;
    document.getElementById('recenter-btn').style.display = 'none';

    // Fly to current position
    if (currentPosition) {
        map.flyTo({
            center: currentPosition,
            zoom: 15,
            duration: 1000
        });
    }
});



function addGPSPoint(lng, lat) {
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


    if (isFollowing) {
        map.easeTo({
            center: [lng, lat],
            duration: 700, // Smooth animation
            essential: true
        });
    }
}


// WIZARD SPEAK
// WIZARD SPEAK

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
            phrasesTextarea.value = currentPhrases.join('\n');
            renderPhraseButtons();

            // Close details if we have stored phrases
            if (currentPhrases.length > 0) {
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
sayingsFileInput.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file && file.type === 'text/plain') {
        const reader = new FileReader();
        reader.onload = (event) => {
            phrasesTextarea.value = event.target.result;
        };
        reader.readAsText(file);
    }
});

function renderPhraseButtons() {
    // Clear all buttons
    phraseButtonsContainer.innerHTML = '';

    // Create new buttons
    currentPhrases.forEach(phrase => {
        const button = document.createElement('button');
        button.className = 'action-button';
        button.textContent = phrase;
        button.onclick = () => handlePhraseClick(button);
        phraseButtonsContainer.appendChild(button);
    });
}

function handlePhraseClick(button) {
    const text = button.textContent;
    console.log('Phrase clicked:', text);

    // Add visual feedback (only if it's an actual button element)
    if (button.classList) {
        button.classList.add('clicked');
        setTimeout(() => {
            button.classList.remove('clicked');
        }, 500);
    }
}

applyButton.addEventListener('click', () => {
    // Get text from textarea
    const text = phrasesTextarea.value;

    // Split by lines and filter out empty lines
    const phrases = text.split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0);

    // Update current phrases
    currentPhrases = phrases;

    // Save to localStorage
    savePhrasesToStorage(currentPhrases);

    // Render buttons
    renderPhraseButtons();

    // Close details
    phrasesDetails.open = false;
});

resetButton.addEventListener('click', () => {
    // Clear textarea
    phrasesTextarea.value = '';

    // Clear file input
    sayingsFileInput.value = '';

    // Clear phrases
    currentPhrases = [];

    // Clear localStorage
    localStorage.removeItem(PHRASES_KEY);

    // Clear all buttons
    phraseButtonsContainer.innerHTML = '';
});

loadPhrasesFromStorage();

// CHAT INPUT
const chatInput = document.getElementById('chat-input');
const chatMessagesContainer = document.getElementById('chat-messages');

// Handle chat input
chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        const text = chatInput.value.trim();
        
        if (text.length > 0) {
            // Call the same handler
            handlePhraseClick({ textContent: text });
            
            // Create button
            addChatButton(text);
            
            // Clear input
            chatInput.value = '';
        }
    }
});

// Add chat button (prepend so newest is at top)
function addChatButton(text) {
    const button = document.createElement('button');
    button.className = 'action-button';
    button.textContent = text;
    button.onclick = () => handlePhraseClick(button);
    
    // Insert at the beginning (newest first)
    chatMessagesContainer.insertBefore(button, chatMessagesContainer.firstChild);
}