// =============================================================================
// PlaybackController — central timeline engine
//
// Single source of truth: this.currentTime (server_timestamp epoch ms).
// Two clock drivers, never running simultaneously:
//   1. Video timeupdate — when playing inside a video span
//   2. RAF ticker — when playing in a gap (no video)
//
// Key invariant: _videoDriving is only set to true AFTER the video element
// has been confirmed at the correct position (seeked event fired).
// =============================================================================

export class PlaybackController {
    constructor() {
        this.currentTime = 0;
        this.isPlaying = false;
        this.playbackRate = 1;

        this.session = null;
        this.videoTimespans = null;
        this.startTime = 0;
        this.endTime = 0;

        this._listeners = [];
        this._rafId = null;
        this._lastTickTime = null;
        this._currentVideoSpan = null;
        this._videoElement = null;

        // Guards against async races
        this._syncId = 0;           // incremented on every _syncAndStart call; stale calls bail out
        this._videoDriving = false;  // true only when video timeupdate should drive the clock
    }

    setVideoElement(el) {
        this._videoElement = el;

        el.addEventListener('timeupdate', () => {
            // Only drive the clock if we explicitly handed control to the video
            if (!this._videoDriving) return;

            const span = this._currentVideoSpan;
            if (!span) return;

            const serverTs = span.startServerTs + el.currentTime * 1000;
            if (serverTs >= this.startTime && serverTs <= this.endTime) {
                this.currentTime = serverTs;
                this._notify();
            }
        });

        el.addEventListener('ended', () => {
            this._videoDriving = false;
            this._currentVideoSpan = null;
            if (this.isPlaying) {
                this._lastTickTime = performance.now();
                this._startTicking();
            }
        });
    }

    loadSession(session, videoTimespans) {
        this.pause();
        this._syncId++;
        this.session = session;
        this.videoTimespans = videoTimespans;
        this.startTime = session.startTimestamp;
        this.endTime = session.endTimestamp;
        this.currentTime = this.startTime;
        this._currentVideoSpan = null;
        this._videoDriving = false;
        this._clearVideo();
        this._notify();
    }

    play() {
        if (this.isPlaying) return;
        this.isPlaying = true;
        this._notify();
        this._syncAndStart();
    }

    pause() {
        this.isPlaying = false;
        this._videoDriving = false;
        this._stopTicking();
        if (this._videoElement && !this._videoElement.paused) {
            this._videoElement.pause();
        }
        this._notify();
    }

    seek(serverTs) {
        serverTs = Math.max(this.startTime, Math.min(this.endTime, serverTs));
        this.currentTime = serverTs;

        // Stop any clock driver — we'll restart after positioning
        this._videoDriving = false;
        this._stopTicking();

        this._notify();

        // Position the video (or clear it) and restart clock if playing
        this._syncAndStart();
    }

    setRate(rate) {
        this.playbackRate = rate;
        if (this._videoElement) {
            this._videoElement.playbackRate = rate;
        }
    }

    onTimeUpdate(callback) {
        this._listeners.push(callback);
        return () => {
            this._listeners = this._listeners.filter(cb => cb !== callback);
        };
    }

    get progress() {
        if (this.endTime === this.startTime) return 0;
        return (this.currentTime - this.startTime) / (this.endTime - this.startTime);
    }

    get elapsed() {
        return this.currentTime - this.startTime;
    }

    get duration() {
        return this.endTime - this.startTime;
    }

    findVideoSpan(serverTs) {
        if (!this.videoTimespans) return null;
        for (const span of this.videoTimespans) {
            if (span._failed) continue;
            if (serverTs >= span.startServerTs && serverTs < span.endServerTs) {
                return span;
            }
        }
        return null;
    }

    // =========================================================================
    // Internal
    // =========================================================================

    _notify() {
        for (const cb of this._listeners) {
            try { cb(this.currentTime, this); } catch (e) { console.error(e); }
        }
    }

    _startTicking() {
        this._stopTicking();
        this._lastTickTime = performance.now();
        const tick = (now) => {
            if (!this.isPlaying) return;

            const dt = (now - this._lastTickTime) * this.playbackRate;
            this._lastTickTime = now;
            this.currentTime += dt;

            if (this.currentTime >= this.endTime) {
                this.currentTime = this.endTime;
                this.pause();
                return;
            }

            // Check if we've entered a video span
            const span = this.findVideoSpan(this.currentTime);
            if (span) {
                this._syncAndStart();
                return;
            }

            this._notify();
            this._rafId = requestAnimationFrame(tick);
        };
        this._rafId = requestAnimationFrame(tick);
    }

    _stopTicking() {
        if (this._rafId) {
            cancelAnimationFrame(this._rafId);
            this._rafId = null;
        }
    }

    _clearVideo() {
        const video = this._videoElement;
        if (!video) return;
        video.pause();
        video.removeAttribute('src');
        video.load();
        this._currentVideoSpan = null;
    }

    /**
     * Wait for a video event with a timeout. Returns true if the event fired,
     * false if timed out.
     */
    _waitForVideoEvent(eventName, timeoutMs = 3000) {
        const video = this._videoElement;
        return new Promise((resolve) => {
            const timer = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
            const onEvent = () => { cleanup(); resolve(true); };
            const cleanup = () => {
                clearTimeout(timer);
                video.removeEventListener(eventName, onEvent);
            };
            video.addEventListener(eventName, onEvent, { once: true });
        });
    }

    /**
     * The single entry point for "position the video and (re)start the clock".
     * Fully async — uses _syncId to discard stale calls after any await.
     */
    async _syncAndStart() {
        const mySyncId = ++this._syncId;
        const video = this._videoElement;
        const targetTime = this.currentTime;
        const span = this.findVideoSpan(targetTime);

        // ----- No video at this time -----
        if (!span) {
            if (video && this._currentVideoSpan) {
                video.pause();
                video.removeAttribute('src');
                video.load();
            }
            this._currentVideoSpan = null;
            this._videoDriving = false;

            if (this.isPlaying) {
                this._startTicking();
            }
            return;
        }

        const offsetSec = (targetTime - span.startServerTs) / 1000;

        // ----- Same span: seek within it -----
        if (this._currentVideoSpan === span && video.src) {
            this._videoDriving = false;

            // Only issue a seek if the video isn't already close
            const drift = Math.abs(video.currentTime - offsetSec);
            if (drift > 0.05) {
                video.currentTime = offsetSec;
                await this._waitForVideoEvent('seeked');
                if (mySyncId !== this._syncId) return;
            }

            if (this.isPlaying) {
                this._videoDriving = true;
                if (video.paused) video.play().catch(() => {});
            }
            return;
        }

        // ----- Different span: load new video source -----
        this._videoDriving = false;
        this._stopTicking();
        if (!video.paused) video.pause();

        this._currentVideoSpan = span;
        video.src = span.url;
        video.playbackRate = this.playbackRate;

        // Wait for video to be loadable
        try {
            await new Promise((resolve, reject) => {
                const onCanPlay = () => { cleanup(); resolve(); };
                const onError = () => { cleanup(); reject(new Error('Video load failed')); };
                const cleanup = () => {
                    video.removeEventListener('canplay', onCanPlay);
                    video.removeEventListener('error', onError);
                };
                video.addEventListener('canplay', onCanPlay);
                video.addEventListener('error', onError);
                video.load();
            });
        } catch (e) {
            console.warn('Video load failed:', span.url);
            span._failed = true;
            this._currentVideoSpan = null;
            if (mySyncId !== this._syncId) return;
            if (this.isPlaying) this._startTicking();
            return;
        }

        if (mySyncId !== this._syncId) return;

        // Seek to the right position and wait for it to complete
        video.currentTime = offsetSec;
        await this._waitForVideoEvent('seeked');
        if (mySyncId !== this._syncId) return;

        if (this.isPlaying) {
            this._videoDriving = true;
            video.play().catch(() => {});
        }
    }
}
