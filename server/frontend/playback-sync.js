// =============================================================================
// PlaybackController — central timeline engine
//
// Single source of truth: this.currentTime (server_timestamp epoch ms).
// Two clock drivers, never running simultaneously:
//   1. Video timeupdate — when playing inside a video span
//   2. RAF ticker — when playing in a gap (no video)
//
// Video spans map to seekable MP4 files served statically.
// span.startServerTs + video.currentTime*1000 = server timestamp.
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

        this._syncId = 0;
        this._videoDriving = false;
        this._pendingWaits = new Set();
    }

    setVideoElement(el) {
        this._videoElement = el;

        el.addEventListener('timeupdate', () => {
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
        this._cancelPendingWaits();
        this.session = session;
        this.videoTimespans = videoTimespans;
        this.startTime = session.startTimestamp;
        this.endTime = session.endTimestamp;
        this.currentTime = this.startTime;
        this._currentVideoSpan = null;
        this._videoDriving = false;
        this._clearVideo();
        this._notify();

        // Preload the first video segment so it's ready when the user hits play
        const firstSpan = this.findVideoSpan(this.startTime);
        if (firstSpan) {
            this._preloadSpan(firstSpan);
        }
    }

    unload() {
        this.pause(); this._syncId++; this._cancelPendingWaits(); this._clearVideo();
        this.session = null; this.videoTimespans = null; this.currentTime = 0;
        this.startTime = 0; this.endTime = 0; this._notify();
    }

    _cancelPendingWaits() { for (const cancel of [...this._pendingWaits]) cancel(); }

    play() {
        if (this.isPlaying || !this.session) return;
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
        this._videoDriving = false;
        this._stopTicking();
        this._notify();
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

    _preloadSpan(span) {
        const video = this._videoElement;
        if (!video || !span?.url) return;
        this._currentVideoSpan = span;
        video.preload = 'auto';
        video.src = span.url;
        video.load();
    }

    _clearVideo() {
        const video = this._videoElement;
        if (!video) return;
        video.pause();
        video.removeAttribute('src');
        video.load();
        this._currentVideoSpan = null;
    }

    _waitForEvent(eventName, timeoutMs = 5000) {
        const video = this._videoElement;
        return new Promise((resolve) => {
            const finish = success => { cleanup(); resolve(success); };
            const timer = setTimeout(() => finish(false), timeoutMs);
            const onEvent = () => finish(true), cancel = () => finish(false);
            const cleanup = () => {
                clearTimeout(timer); this._pendingWaits.delete(cancel);
                video.removeEventListener(eventName, onEvent); video.removeEventListener('error', cancel);
            };
            this._pendingWaits.add(cancel);
            video.addEventListener(eventName, onEvent, { once: true }); video.addEventListener('error', cancel, { once: true });
        });
    }

    async _syncAndStart() {
        const mySyncId = ++this._syncId;
        this._cancelPendingWaits();
        const video = this._videoElement;
        const targetTime = this.currentTime;
        const span = this.findVideoSpan(targetTime);

        // ----- No video at this time -----
        if (!span) {
            if (this._currentVideoSpan) {
                video.pause();
                video.removeAttribute('src');
                video.load();
            }
            this._currentVideoSpan = null;
            this._videoDriving = false;
            if (this.isPlaying) this._startTicking();
            return;
        }

        const offsetSec = (targetTime - span.startServerTs) / 1000;

        // ----- Same MP4 file already loaded — just seek -----
        if (this._currentVideoSpan === span && video.src) {
            this._videoDriving = false;

            const drift = Math.abs(video.currentTime - offsetSec);
            if (drift > 0.1) {
                video.currentTime = offsetSec;
                await this._waitForEvent('seeked');
                if (mySyncId !== this._syncId) return;
            }

            if (this.isPlaying) {
                this._videoDriving = true;
                if (video.paused) video.play().catch(() => {});
            }
            return;
        }

        // ----- Different MP4 file — load it -----
        this._videoDriving = false;
        this._stopTicking();
        if (!video.paused) video.pause();

        this._currentVideoSpan = span;
        video.src = span.url;
        video.playbackRate = this.playbackRate;

        // Use loadeddata (first frame decoded) rather than canplay (enough buffered)
        // so playback begins as soon as possible — the fMP4 files are streaming-friendly.
        try {
            const ready = this._waitForEvent('loadeddata');
            video.load();
            if (!await ready) throw new Error('Video load cancelled or unavailable');
        } catch {
            if (mySyncId !== this._syncId) return;
            span._failed = true;
            this._currentVideoSpan = null;
            if (mySyncId !== this._syncId) return;
            if (this.isPlaying) this._startTicking();
            return;
        }

        if (mySyncId !== this._syncId) return;

        // Seek to the right position within the MP4
        video.currentTime = offsetSec;
        await this._waitForEvent('seeked');
        if (mySyncId !== this._syncId) return;

        if (this.isPlaying) {
            this._videoDriving = true;
            video.play().catch(() => {});
        }
    }
}
