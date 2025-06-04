'use strict';

// WebRTC Audio Manager
class WebRTCAudioApp {
    constructor() {
        this.reader = null;
        this.audioElements = new Map();
        this.isConnected = false;
        this.isPaused = false;
        this.isDucked = false;
        this.originalVolume = 1.0;
        this.retryAttempts = 0;
        this.maxRetryAttempts = 10;
        this.retryDelay = 2000; // Start with 2 seconds
        this.maxRetryDelay = 30000; // Max 30 seconds

        // WHEP endpoint URL
        this.whepUrl = 'http://farlab.infosci.cornell.edu:8889/wizard/whep';

        this.initializeUI();
        this.startConnection();

        // Expose functions for Android to call
        window.pauseAudio = () => this.pauseAudio();
        window.resumeAudio = () => this.resumeAudio();
        window.duckAudio = () => this.duckAudio();
        window.restartConnection = () => this.restartConnection();
    }

    initializeUI() {
        document.getElementById('endpoint').textContent = this.whepUrl;
        this.updateStatus('connecting', 'Connecting to audio stream...');
        this.updateConnectionState('Connecting');
    }

    startConnection() {
        console.log('Starting WebRTC connection to:', this.whepUrl);

        if (this.reader) {
            this.reader.close();
        }

        try {
            this.reader = new MediaMTXWebRTCReader({
                url: this.whepUrl,
                onError: (error) => this.handleError(error),
                onTrack: (event) => this.handleTrack(event)
            });

            this.updateStatus('connecting', 'Establishing WebRTC connection...');

        } catch (error) {
            console.error('Failed to create WebRTC reader:', error);
            this.handleError(error.toString());
        }
    }

    handleError(error) {
        console.error('WebRTC Error:', error);

        this.isConnected = false;
        this.updateStatus('error', `Connection error: ${error}`);
        this.updateConnectionState('Error');

        // Implement exponential backoff for retries
        if (this.retryAttempts < this.maxRetryAttempts) {
            this.retryAttempts++;
            const delay = Math.min(this.retryDelay * Math.pow(1.5, this.retryAttempts), this.maxRetryDelay);

            console.log(`Retrying connection in ${delay}ms (attempt ${this.retryAttempts}/${this.maxRetryAttempts})`);
            this.updateStatus('connecting', `Retrying in ${Math.round(delay/1000)}s... (${this.retryAttempts}/${this.maxRetryAttempts})`);

            setTimeout(() => {
                if (!this.isConnected) {
                    this.startConnection();
                }
            }, delay);
        } else {
            this.updateStatus('error', 'Max retry attempts reached. Connection failed.');
            console.error('Max retry attempts reached');
        }
    }

    handleTrack(event) {
        console.log('Received track:', event.track);

        const track = event.track;
        const stream = event.streams[0];

        if (track.kind === 'audio') {
            this.handleAudioTrack(track, stream);
        } else {
            console.log('Received non-audio track (ignored):', track.kind);
        }
    }

    handleAudioTrack(track, stream) {
        console.log('Setting up audio track:', track);

        // Create audio element
        const audio = document.createElement('audio');
        audio.autoplay = true;
        audio.controls = true;
        audio.volume = this.originalVolume;

        // Set up the stream
        audio.srcObject = stream;

        // Add event listeners
        audio.addEventListener('loadstart', () => {
            console.log('Audio loading started');
        });

        audio.addEventListener('canplay', () => {
            console.log('Audio can start playing');
            this.isConnected = true;
            this.retryAttempts = 0; // Reset retry counter on success
            this.updateStatus('connected', 'Audio stream connected and playing');
            this.updateConnectionState('Connected');
            this.updateAudioTrackCount();
        });

        audio.addEventListener('playing', () => {
            console.log('Audio is playing');
        });

        audio.addEventListener('error', (e) => {
            console.error('Audio element error:', e);
            this.handleError('Audio playback error');
        });

        audio.addEventListener('ended', () => {
            console.log('Audio track ended');
            this.removeAudioElement(track.id);
        });

        // Store and display the audio element
        this.audioElements.set(track.id, audio);
        document.getElementById('audio-container').appendChild(audio);

        // Handle track ending
        track.addEventListener('ended', () => {
            console.log('Audio track ended');
            this.removeAudioElement(track.id);
        });

        this.updateAudioTrackCount();

        // Apply current audio state
        if (this.isPaused) {
            audio.pause();
        } else if (this.isDucked) {
            audio.volume = this.originalVolume * 0.3;
        }
    }

    removeAudioElement(trackId) {
        const audio = this.audioElements.get(trackId);
        if (audio) {
            audio.remove();
            this.audioElements.delete(trackId);
            this.updateAudioTrackCount();

            if (this.audioElements.size === 0) {
                this.updateStatus('disconnected', 'No audio tracks active');
                this.updateConnectionState('Disconnected');
            }
        }
    }

    pauseAudio() {
        console.log('Pausing audio');
        this.isPaused = true;
        this.isDucked = false;

        this.audioElements.forEach(audio => {
            audio.pause();
        });

        this.updateStatus('disconnected', 'Audio paused (focus lost)');
    }

    resumeAudio() {
        console.log('Resuming audio');
        this.isPaused = false;
        this.isDucked = false;

        this.audioElements.forEach(audio => {
            audio.volume = this.originalVolume;
            audio.play().catch(e => console.error('Error resuming audio:', e));
        });

        if (this.audioElements.size > 0) {
            this.updateStatus('connected', 'Audio stream resumed');
        }
    }

    duckAudio() {
        console.log('Ducking audio');
        this.isPaused = false;
        this.isDucked = true;

        this.audioElements.forEach(audio => {
            audio.volume = this.originalVolume * 0.3; // Reduce to 30%
        });

        this.updateStatus('connected', 'Audio ducked (reduced volume)');
    }

    restartConnection() {
        console.log('Restarting connection');
        this.retryAttempts = 0;
        this.isConnected = false;

        // Clear existing audio elements
        this.audioElements.forEach(audio => audio.remove());
        this.audioElements.clear();

        // Close existing reader
        if (this.reader) {
            this.reader.close();
            this.reader = null;
        }

        // Start new connection
        setTimeout(() => this.startConnection(), 1000);
    }

    updateStatus(type, message) {
        const statusEl = document.getElementById('status');
        statusEl.className = `status ${type}`;
        statusEl.textContent = message;

        // Also log to console for Android debugging
        console.log(`Status: ${type} - ${message}`);
    }

    updateConnectionState(state) {
        document.getElementById('connection-state').textContent = state;
    }

    updateAudioTrackCount() {
        document.getElementById('audio-tracks').textContent = this.audioElements.size;
    }
}

// Initialize when page loads
document.addEventListener('DOMContentLoaded', () => {
    console.log('WebRTC Audio App initializing...');
    window.webrtcApp = new WebRTCAudioApp();
});

// Handle page visibility changes
document.addEventListener('visibilitychange', () => {
    if (window.webrtcApp) {
        if (document.hidden) {
            console.log('Page hidden - maintaining audio connection');
        } else {
            console.log('Page visible again');
        }
    }
});

// Handle page unload
window.addEventListener('beforeunload', () => {
    if (window.webrtcApp && window.webrtcApp.reader) {
        console.log('Closing WebRTC connection');
        window.webrtcApp.reader.close();
    }
});