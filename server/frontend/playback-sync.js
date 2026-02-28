// =============================================================================
// PlaybackController — central timeline engine
// =============================================================================

export class PlaybackController {
    constructor() {
        this.currentTime = 0;       // server_timestamp (epoch ms)
        this.isPlaying = false;
        this.playbackRate = 1;

        this.session = null;
        this.videoTimespans = null;  // from MediaMTX /list API
        this.startTime = 0;
        this.endTime = 0;

        this._listeners = [];
        this._rafId = null;
        this._lastTickTime = null;
        this._currentVideoSpan = null;
        this._videoElement = null;
        this._videoLoading = false;
    }

    setVideoElement(el) {
        this._videoElement = el;

        el.addEventListener('timeupdate', () => {
            if (!this.isPlaying || !this._currentVideoSpan) return;

            const span = this._currentVideoSpan;
            const videoTimeMs = el.currentTime * 1000;
            const serverTs = span.startServerTs + videoTimeMs;

            if (serverTs >= this.startTime && serverTs <= this.endTime) {
                this.currentTime = serverTs;
                this._notify();
            }
        });

        el.addEventListener('ended', () => {
            // Video segment ended — continue with timer through gap
            this._currentVideoSpan = null;
            if (this.isPlaying) {
                this._lastTickTime = performance.now();
                this._startTicking();
            }
        });
    }

    loadSession(session, videoTimespans) {
        this.session = session;
        this.videoTimespans = videoTimespans;
        this.startTime = session.startTimestamp;
        this.endTime = session.endTimestamp;
        this.currentTime = this.startTime;
        this._currentVideoSpan = null;
        this._videoLoading = false;
        this.pause();
        this._notify();
    }

    play() {
        if (this.isPlaying) return;
        this.isPlaying = true;
        this._lastTickTime = performance.now();
        this._syncVideo();

        const span = this.findVideoSpan(this.currentTime);
        if (!span) {
            this._startTicking();
        }
        this._notify();
    }

    pause() {
        this.isPlaying = false;
        this._stopTicking();
        if (this._videoElement) {
            this._videoElement.pause();
        }
        this._notify();
    }

    seek(serverTs) {
        serverTs = Math.max(this.startTime, Math.min(this.endTime, serverTs));
        this.currentTime = serverTs;
        this._syncVideo();
        this._notify();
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

    // Get progress as 0-1
    get progress() {
        if (this.endTime === this.startTime) return 0;
        return (this.currentTime - this.startTime) / (this.endTime - this.startTime);
    }

    // Get elapsed time in ms from session start
    get elapsed() {
        return this.currentTime - this.startTime;
    }

    get duration() {
        return this.endTime - this.startTime;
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
                this._syncVideo();
                return; // video timeupdate takes over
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

    async _syncVideo() {
        const video = this._videoElement;
        if (!video) return;

        const span = this.findVideoSpan(this.currentTime);

        if (!span) {
            // No video at this time
            video.pause();
            video.removeAttribute('src');
            video.load();
            this._currentVideoSpan = null;

            if (this.isPlaying) {
                this._lastTickTime = performance.now();
                this._startTicking();
            }
            return;
        }

        const offsetSec = (this.currentTime - span.startServerTs) / 1000;

        // Need to load a different span?
        if (this._currentVideoSpan !== span) {
            this._currentVideoSpan = span;
            this._videoLoading = true;

            video.src = span.url;
            video.playbackRate = this.playbackRate;

            try {
                await new Promise((resolve, reject) => {
                    const onCanPlay = () => {
                        video.removeEventListener('canplay', onCanPlay);
                        video.removeEventListener('error', onError);
                        resolve();
                    };
                    const onError = () => {
                        video.removeEventListener('canplay', onCanPlay);
                        video.removeEventListener('error', onError);
                        reject(new Error('Video failed to load'));
                    };
                    video.addEventListener('canplay', onCanPlay);
                    video.addEventListener('error', onError);
                    video.load();
                });
            } catch (e) {
                console.warn('Video load failed:', span.url);
                this._videoLoading = false;
                this._currentVideoSpan = null;
                span._failed = true;

                if (this.isPlaying) {
                    this._lastTickTime = performance.now();
                    this._startTicking();
                }
                return;
            }

            this._videoLoading = false;
            video.currentTime = offsetSec;

            if (this.isPlaying) {
                this._stopTicking();
                video.play().catch(() => {});
            }
        } else {
            // Same span, just seek
            const drift = Math.abs(video.currentTime - offsetSec);
            if (drift > 0.5) {
                video.currentTime = offsetSec;
            }
            if (this.isPlaying && video.paused) {
                this._stopTicking();
                video.play().catch(() => {});
            }
        }
    }
}
