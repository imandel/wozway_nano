// Configuration
const streamDomain = import.meta.env.VITE_MEDIAMTX_DOMAIN;

const params = new URLSearchParams(window.location.search);
const streamPath = params.get('stream') || 'live/stream_web';
const incomingStreamPath = `/${streamPath}/`;
const micStreamName = 'wizard';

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
