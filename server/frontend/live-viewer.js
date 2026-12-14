import { Room, RoomEvent, Track, ConnectionState, createLocalAudioTrack, setLogLevel } from 'livekit-client';
import { createPackedViewer, bindProjectionControls, projectionControls } from './packed-viewer.js';
import { previewDeviceState } from './preview-calibration.js';
import { createHoldToTalk, bindHoldToTalk } from './hold-to-talk.js';
import { declinePlayoutDelay } from './playout-delay.js';
import { createAnalysisOverlay } from './analysis-overlay.js';

// Do not let SDK transport diagnostics write credential-bearing URLs to the console.
setLogLevel('silent');
/**
 * Turn two receiver stat samples into something an operator can act on.
 * Returns null when nothing is wrong, so a healthy rig stays quiet.
 */
/** How long a present phone may publish no video before the viewer rejoins, and how often it may. */
export const VIDEO_MISSING_MS = 12_000;
export const REJOIN_INTERVAL_MS = 30_000;

export function receiveFault(previous, current) {
    if (!previous || !current) return null;
    if (previous.hidden || current.hidden) return null;   // paused rendering is not a stream fault
    const seconds = (current.at - previous.at) / 1000;
    if (!(seconds > 0.5)) return null;
    const fps = (current.framesReceived - previous.framesReceived) / seconds;
    const frozen = (current.totalFreezesDuration ?? 0) - (previous.totalFreezesDuration ?? 0);
    const packets = (current.packetsReceived ?? 0) - (previous.packetsReceived ?? 0);
    const lost = (current.packetsLost ?? 0) - (previous.packetsLost ?? 0);
    const loss = packets + lost > 0 ? (100 * lost) / (packets + lost) : 0;
    if (frozen > seconds + 0.5) return null;              // impossible: the baseline predates this window
    if (frozen >= 0.5) return `Video froze ${frozen.toFixed(1)}s of the last ${Math.round(seconds)}s · SD independent`;
    if (packets === 0) return `No video arriving for ${Math.round(seconds)}s · SD independent`;
    if (fps < 5) return `Video at ${fps.toFixed(1)} fps · SD independent`;
    if (loss >= 3) return `Losing ${loss.toFixed(1)}% of video packets · SD independent`;
    if (fps < 15) return `Video slow: ${fps.toFixed(0)} fps · SD independent`;
    return null;
}

export function previewMessage({ key, connected, phonePresent, age, hidden = false }) {
    if (!key) return 'No video · key required';
    if (!connected) return 'Viewer offline · SD independent';
    if (!phonePresent) return 'No phone upload';
    if (hidden) return 'Rendering paused · this tab is hidden';
    if (age === null) return 'Awaiting video';
    if (age >= 2) return `Video stale · ${Math.floor(age)}s · SD independent`;
    return '';
}
export const monitorOnly = (search = globalThis.location?.search ?? '') => new URLSearchParams(search).get('monitor') === '1';
export const startMuted = (search = globalThis.location?.search ?? '') => new URLSearchParams(search).get('mute') === '1';

export function createLiveViewer({ root, auxiliaryRoot = root, video, stream = 'live/stream', RoomClass = Room, acquireMicrophone = createLocalAudioTrack, renderer = createPackedViewer, monitor = monitorOnly(), muted = startMuted(), lowLatencyPlayout = false }) {
    // The rig asks every subscriber for zero playout delay (analyzers); a person watching wants smooth video.
    if (!lowLatencyPlayout) declinePlayoutDelay();
    // Disposal can run after the page is gone; never throw while tearing down.
    const tabHidden = () => typeof document !== 'undefined' && document.hidden === true;
    const el = id => root.querySelector(`#${id}`) || auxiliaryRoot.querySelector(`#${id}`);
    el('projection-controls').innerHTML = projectionControls();
    let room = null, generation = 0, abort = null, key = '', disposed = false, selectedVideo = null;
    let lastFrame = null, frameCount = 0, audioBytes = 0, audioRoute = 'not reported';
    let health = null, lastStat = null; const receiveFaults = [];
    let videoWatch = null, videoMissingSince = null, lastRejoinAt = 0, retryTimer = null, wantView = false;
    let mediaReady = false, phonePresent = false, viewPhase = 'idle';
    // Full duplex: the browser cancels echo on capture, so talking never silences the car.
    let userMuted = !!muted, playbackBlocked = false, videoBlocked = false, unlockPending = false, playbackError = '';
    // A locked microphone survives a hidden tab; a momentary hold does not.
    const canTalk = (ignoreHidden = false) => !!room && room.state === ConnectionState.Connected && mediaReady && phonePresent &&
        room.remoteParticipants?.has('phone') === true && (ignoreHidden || !tabHidden()) && !disposed;
    let projection = null, unbindProjection = () => {}, retirement = Promise.resolve(), connectionPending = null;
    // Analyzer results (type "analysis" on the control socket) drawn over the projection; see docs/frame-stamp.md.
    let overlay = null;
    const audios = new Map(), events = new AbortController();
    let previewState = null, previewReceivedAt = -Infinity, selectedVideoId = null, appliedOptics = '', appliedUp = '';
    function syncPreviewCalibration() {
        const fresh = performance.now() - previewReceivedAt <= 15000;
        const calibration = fresh && selectedVideoId && previewState?.videoTrackId === selectedVideoId ? previewState.calibration : null;
        const signature = JSON.stringify([selectedVideoId, calibration]);
        if (signature !== appliedOptics) {
            appliedOptics = signature;
            projection?.applyPreviewCalibration?.(calibration);
        }
        const up = performance.now()-previewReceivedAt <= 2500 && selectedVideoId && previewState?.videoTrackId === selectedVideoId ? previewState.cameraUp : null;
        const upSignature = JSON.stringify([selectedVideoId,previewState?.streamStartTime,up]);
        if (upSignature !== appliedUp) { appliedUp = upSignature; projection?.applyCameraUp?.(up); }
    }
    function selectVideoIdentity(id) {
        if (id !== selectedVideoId) projection?.invalidateOrientation?.();
        selectedVideoId = id; syncPreviewCalibration();
    }
    let releaseTalk = () => {};
    function applyAudioMute() { audios.forEach(audio => { audio.muted = userMuted; }); }
    function paintTalk(state, locked) {
        el('talk').dataset.state = state;
        el('talk').dataset.locked = String(locked);
        el('talk').textContent = locked ? 'Mic on' : state === 'talking' ? 'Talking' : state === 'requesting' ? 'Mic pending…' : 'Hold to talk';
        el('talk').setAttribute('aria-pressed', String(state === 'talking'));
        const lock = el('talk-lock');
        if (lock) {
            lock.textContent = locked ? 'Unlock mic' : 'Lock mic';
            lock.setAttribute('aria-pressed', String(locked));
            lock.title = locked ? 'Stop the open microphone' : 'Keep the microphone on for normal conversation';
        }
    }
    function paintAudio() {
        const button = el('listen'), blocked = playbackBlocked && !userMuted;
        button.disabled = !room || room.state !== ConnectionState.Connected || !mediaReady || unlockPending;
        button.textContent = unlockPending ? 'Enabling…' : blocked ? 'Enable sound' : userMuted ? 'Unmute' : 'Mute';
        button.setAttribute('aria-label', blocked ? 'Enable incoming audio' : 'Mute incoming audio');
        if (blocked) button.removeAttribute('aria-pressed');
        else button.setAttribute('aria-pressed', String(userMuted));
        button.title = 'Incoming phone audio only';
    }
    function paintPresence() {
        const age = lastFrame === null ? null : (performance.now() - lastFrame) / 1000;
        const connected = !!room && room.state === ConnectionState.Connected && mediaReady;
        const hidden = tabHidden();
        const text = previewMessage({ key, connected, phonePresent, age, hidden });
        el('viewer-state').dataset.freshness = !hidden && connected && age !== null && age >= 2 ? 'stale' : '';
        if (connected && phonePresent && age !== null)
            el('viewer-state').textContent = hidden ? 'Rendering paused' : age >= 2 ? 'Video stale' : 'Live';
        if (el('message') && el('message').textContent !== text) el('message').textContent = text;
        const toggle = el('viewer-toggle');
        toggle.disabled = viewPhase === 'leaving' || (!key && viewPhase === 'idle');
        toggle.textContent = viewPhase === 'joining' ? 'Cancel join' : viewPhase === 'leaving' ? 'Leaving…' : viewPhase === 'idle' ? 'Join view' : 'Leave view';
        toggle.dataset.state = viewPhase;
        el('viewer-summary').textContent = `${video.videoWidth}×${video.videoHeight} · ${age === null ? '—' : `${age.toFixed(1)}s`}`;
        paintAudio();
    }
    /**
     * A publication that restarts under us must not leave the operator staring at nothing. If the
     * phone is present but no video track is attached for long enough, rejoin once, bounded.
     */
    function scheduleRetry() {
        if (disposed || !wantView || !key || retryTimer) return;
        retryTimer = setTimeout(() => {
            retryTimer = null;
            if (!disposed && wantView && key) { lastRejoinAt = Date.now(); void join(key); }
        }, Math.max(REJOIN_INTERVAL_MS, REJOIN_INTERVAL_MS - (Date.now() - lastRejoinAt)));
    }
    function watchForMissingVideo() {
        if (videoWatch) clearInterval(videoWatch);
        videoWatch = setInterval(() => {
            if (disposed || monitor || room?.state !== ConnectionState.Connected || !phonePresent) { videoMissingSince = null; return; }
            if (tabHidden() || playbackBlocked || selectedVideo && lastFrame !== null && performance.now() - lastFrame < VIDEO_MISSING_MS) { videoMissingSince = null; return; }
            videoMissingSince ??= Date.now();
            const missingFor = Date.now() - videoMissingSince;
            if (missingFor < VIDEO_MISSING_MS || Date.now() - lastRejoinAt < REJOIN_INTERVAL_MS) return;
            lastRejoinAt = Date.now(); videoMissingSince = null;
            paintReceive(null, `No video for ${Math.round(missingFor / 1000)}s · rejoining`);
            join(key).catch(() => {});
        }, 2000);
    }

    /** Rendering can pause with the tab hidden; reception cannot, so this keeps running either way. */
    function watchReceive(track) {
        if (health) clearInterval(health);
        lastStat = null;
        health = setInterval(async () => {
            const receiver = track?.receiver ?? track?.mediaStreamTrack?.receiver;
            if (!receiver?.getStats || selectedVideo !== track) return;
            let inbound = null;
            try { (await receiver.getStats()).forEach(r => { if (r.type === 'inbound-rtp' && r.kind === 'video') inbound = r; }); }
            catch { return; }
            if (!inbound || selectedVideo !== track) return;
            const current = { at: Date.now(), hidden: tabHidden(), framesReceived: inbound.framesReceived ?? 0,
                totalFreezesDuration: inbound.totalFreezesDuration ?? 0,
                packetsReceived: inbound.packetsReceived ?? 0, packetsLost: inbound.packetsLost ?? 0,
                jitter: inbound.jitter ?? 0, nackCount: inbound.nackCount ?? 0 };
            const previous = lastStat;
            const fault = receiveFault(previous, current);
            lastStat = current;
            if (fault) {
                const jitterMs = Math.round(1000 * (current.jitter ?? 0));
                const nacks = (current.nackCount ?? 0) - (previous?.nackCount ?? current.nackCount ?? 0);
                receiveFaults.unshift({ at: current.at, fault, detail: `jitter ${jitterMs}ms · ${nacks} retransmits` });
                receiveFaults.length = Math.min(receiveFaults.length, 40);
                paintFaultLog();
                // Report it so the fault outlives this tab and can be lined up with the session.
                fetch('/api/viewer-faults', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
                    body: JSON.stringify({ fault, detail: `jitter ${jitterMs}ms · ${nacks} retransmits`, stream }) }).catch(() => {});
            }
            paintReceive(fault);
        }, 3000);
    }

    /** The record an operator can scroll back through; memory only, cleared when the viewer leaves. */
    function paintFaultLog() {
        const log = el('viewer-fault-log');
        if (!log) return;
        log.textContent = receiveFaults.length
            ? receiveFaults.map(f => `${new Date(f.at).toLocaleTimeString()}  ${f.fault.replace(' · SD independent', '')}  (${f.detail})`).join('\n')
            : 'No reception faults this session.';
    }

    function paintReceive(fault, absent = null) {
        const node = el('viewer-receive');
        if (!node) return;
        node.dataset.fault = fault || absent ? 'yes' : '';
        node.textContent = absent ? `${absent} · SD independent` : fault ? fault
            : receiveFaults.length ? `receiving normally · last fault ${new Date(receiveFaults[0].at).toLocaleTimeString()}: ${receiveFaults[0].fault.split(' · ')[0]}`
            : 'receiving normally';
    }

    const status = text => { el('viewer-state').textContent = text; paintPresence(); };
    const error = text => { el('viewer-error').textContent = text; if (text) releaseTalk(); };
    const blockedPlayback = (videoFailure = false) => {
        if (videoFailure) videoBlocked = true;
        playbackBlocked = true; playbackError = 'Playback blocked. Enable sound to retry.';
        error(playbackError); paintAudio();
    };
    function setupProjection() {
        if (projection) return;
        try {
            overlay ??= createAnalysisOverlay({ canvas: el('projection') });
            projection = renderer(video, el('projection'), { overlay, onFrame: () => {
                if (!selectedVideo || room?.state !== ConnectionState.Connected) return;
                lastFrame = performance.now(); if (frameCount++ === 0) status('Live video');
                if (el('message')?.textContent) paintPresence();
            }, onError: error });
            const unbindModes = bindProjectionControls(el('projection-controls'), projection);
            unbindProjection = unbindModes;
        } catch { error('WebGL unavailable. Viewer cannot project video; camera recording is unaffected.'); }
    }
    setupProjection();
    const talk = createHoldToTalk({
        // Echo cancellation runs on capture against what this page renders, as in any conferencing app.
        acquire: () => acquireMicrophone({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }),
        allowed: () => canTalk(talk?.locked === true),
        publish: track => { const owner = room; owners.set(track, owner); return owner.localParticipant.publishTrack(track, { source: Track.Source.Microphone, name: 'wizard-voice' }); },
        unpublish: track => { const owner = owners.get(track); owners.delete(track); return owner?.localParticipant.unpublishTrack(track, true); },
        onState: (state, locked) => {
            paintTalk(state, locked);
            if (state === 'error') error('Microphone permission or publication failed. Nothing is being transmitted; retry while held.');
            // Ducking incoming audio protects a momentary hold from feedback; an open microphone
            // is for conversation, so the phone stays audible and echo cancellation does the work.
            paintAudio();
        },
    });
    const owners = new WeakMap();
    releaseTalk = () => talk.halt();
    const unbindTalk = bindHoldToTalk(el('talk'), talk, window, document, el('talk-lock'));
    function updateTalkAvailability() {
        const available = canTalk(talk.locked);
        el('talk').disabled = !available;
        el('talk').title = available ? 'Hold to send microphone audio to the connected phone' : 'Talk requires the phone participant in a connected media room';
        if (el('talk-lock')) el('talk-lock').disabled = !available && !talk.locked;
        // Losing the phone or the room stops an open microphone; it never silently resumes.
        if (!available) talk.halt();
    }
    document.addEventListener('visibilitychange', updateTalkAvailability, { signal: events.signal });
    function clearMedia() {
        mediaReady = false; phonePresent = false;
        talk.halt(); el('talk').disabled = true;
        if (health) { clearInterval(health); health = null; }
        if (videoWatch) { clearInterval(videoWatch); videoWatch = null; }
        videoMissingSince = null;
        lastStat = null; receiveFaults.length = 0; paintReceive(null, null); paintFaultLog();
        const receiveNode = el('viewer-receive');
        if (receiveNode) { receiveNode.textContent = ''; receiveNode.dataset.fault = ''; }
        if (selectedVideo) { selectedVideo.detach(video); selectedVideo = null; }
        selectVideoIdentity(null); overlay?.clear();
        video.pause(); video.srcObject = null; video.removeAttribute('src'); video.load();
        audios.forEach((audio, track) => { track.detach(audio); audio.pause(); audio.srcObject = null; audio.remove(); }); audios.clear();
        lastFrame = null; frameCount = 0; audioBytes = 0;
        playbackBlocked = false; videoBlocked = false; unlockPending = false; playbackError = '';
    }
    async function leave(manual = true) {
        if (manual) wantView = false;
        clearTimeout(retryTimer); retryTimer = null;
        const current = ++generation; abort?.abort(); abort = null; viewPhase = 'leaving';
        const old = room, pending = connectionPending; room = null; connectionPending = null; clearMedia();
        status('Viewer offline');
        if (old) {
            old.removeAllListeners();
            retirement = Promise.allSettled([retirement, old.disconnect(true), pending]).then(() => {});
        }
        await retirement;
        if (current === generation && viewPhase === 'leaving') { viewPhase = 'idle'; status('Viewer offline'); }
    }
    async function join(nextKey = key) {
        key = nextKey;
        const leaving = leave(false), current = generation;
        wantView = !!key;
        viewPhase = 'joining'; status('Connecting…');
        await leaving;
        if (current !== generation || disposed) return;
        error('');
        if (!key) { viewPhase = 'idle'; status('Not connected'); return; }
        setupProjection(); status('Connecting…');
        const request = new AbortController(); abort = request;
        let joining = null, retryable = true;
        const active = () => current === generation && !disposed;
        try {
            const response = await fetch(`/api/viewer-credentials?stream=${encodeURIComponent(stream)}`, { headers: { Authorization: `Bearer ${key}` }, signal: request.signal, cache: 'no-store', credentials: 'same-origin' });
            if (!response.ok) { retryable = response.status !== 401 && response.status !== 403; throw new Error('credentials'); }
            const credentials = await response.json();
            if (!active()) return;
            if (typeof credentials.url !== 'string' || !/^wss?:\/\//.test(credentials.url) || typeof credentials.token !== 'string' || credentials.room !== stream || typeof credentials.identity !== 'string') throw new Error('contract');
            joining = new RoomClass({ adaptiveStream: false, dynacast: false, stopLocalTrackOnUnpublish: true }); room = joining;
            joining.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
                if (!active() || room !== joining || participant.identity !== 'phone') return;
                updateTalkAvailability();
                if (track.kind === Track.Kind.Video && monitor) {
                    // Drop it straight back; the publication's existence is what we watch instead.
                    publication.setSubscribed(false);
                    paintReceive(null, 'monitor mode · video not pulled to this laptop');
                    return;
                }
                if (track.kind === Track.Kind.Video) {
                    if (selectedVideo) selectedVideo.detach(video);
                    selectedVideo = track; track.attach(video); video.muted = true;
                    selectVideoIdentity(publication?.trackSid ?? track.sid ?? null);
                    watchReceive(track);
                    video.play().catch(() => { if (active() && selectedVideo === track) blockedPlayback(true); });
                } else if (track.kind === Track.Kind.Audio && !audios.has(track)) {
                    const audio = document.createElement('audio'); audio.autoplay = true; audio.controls = false;
                    audio.muted = userMuted;
                    track.attach(audio); audios.set(track, audio); applyAudioMute(); el('audio-sinks').append(audio);
                    audio.play().catch(() => { if (active() && audios.get(track) === audio) blockedPlayback(); });
                }
            });
            joining.on(RoomEvent.TrackUnsubscribed, track => {
                if (!active()) return;
                if (track === selectedVideo) {
                    track.detach(video); selectedVideo = null; selectVideoIdentity(null); video.srcObject = null; video.load(); lastFrame = null;
                    if (health) { clearInterval(health); health = null; }
                    lastStat = null; paintReceive(null, 'no video track');
                }
                const audio = audios.get(track); if (audio) { track.detach(audio); audio.srcObject = null; audio.remove(); audios.delete(track); }
                updateTalkAvailability();
            });
            joining.on(RoomEvent.TrackSubscriptionFailed, () => { if (active()) error('A media track could not be subscribed. Talk released; rejoin or check the publisher.'); });
            joining.on(RoomEvent.ParticipantConnected, participant => { if (active() && participant.identity === 'phone') { phonePresent = true; updateTalkAvailability(); } });
            joining.on(RoomEvent.ParticipantDisconnected, participant => { if (active() && participant.identity === 'phone') { phonePresent = false; updateTalkAvailability(); status('Phone upload offline'); } });
            if (monitor) joining.on(RoomEvent.TrackPublished, (publication, participant) => {
                if (active() && participant.identity === 'phone' && publication.kind === Track.Kind.Audio) publication.setSubscribed(true);
            });
            joining.on(RoomEvent.TrackUnpublished, (publication, participant) => {
                if (!active() || !monitor || participant.identity !== 'phone' || publication.kind !== Track.Kind.Video) return;
                const fault = 'Phone stopped publishing video · SD independent';
                receiveFaults.unshift({ at: Date.now(), fault, detail: 'monitor mode · publication gone' }); receiveFaults.length = Math.min(receiveFaults.length,40); paintFaultLog(); paintReceive(fault);
                fetch('/api/viewer-faults', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
                    body: JSON.stringify({ fault, detail: 'monitor mode · publication gone', stream }) }).catch(() => {});
            });
            for (const event of [RoomEvent.TrackPublished, RoomEvent.TrackUnpublished, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted]) {
                joining.on(event, () => { if (active()) updateTalkAvailability(); });
            }
            joining.on(RoomEvent.Reconnecting, () => { if (!active()) return; viewPhase = 'reconnecting'; mediaReady = false; updateTalkAvailability(); status('Reconnecting'); });
            joining.on(RoomEvent.Reconnected, () => { if (!active()) return; viewPhase = 'connected'; mediaReady = true; phonePresent = joining.remoteParticipants?.has('phone') === true; playbackBlocked = videoBlocked || joining.canPlaybackAudio === false; applyAudioMute(); status('Viewer connected'); updateTalkAvailability(); });
            joining.on(RoomEvent.Disconnected, () => { if (!active()) return; clearMedia(); viewPhase = 'idle'; abort = null; status('Viewer offline'); scheduleRetry(); });
            joining.on(RoomEvent.AudioPlaybackStatusChanged, () => { if (active()) { playbackBlocked = videoBlocked || joining.canPlaybackAudio === false; paintAudio(); } });
            joining.on(RoomEvent.MediaDevicesError, () => { if (active()) { talk.halt(); error('Media device failed. Talk released; check microphone permissions.'); } });
            status('Joining live view…');
            watchForMissingVideo();
            connectionPending = joining.connect(credentials.url, credentials.token, { autoSubscribe: !monitor })
                .then(() => {
                    if (!active()) return;
                    if (monitor) for (const publication of joining.remoteParticipants?.get('phone')?.trackPublications?.values() ?? [])
                        if (publication.kind === Track.Kind.Audio) publication.setSubscribed(true);
                    if (monitor) paintReceive(null, 'monitor mode · audio only');
                    if (joining.remoteParticipants?.has('phone')) { phonePresent = true; updateTalkAvailability(); paintPresence(); } });
            await connectionPending;
            if (!active()) { await joining.disconnect(true); return; }
            if (joining.name !== credentials.room || joining.localParticipant.identity !== credentials.identity) throw new Error('room mismatch');
            viewPhase = 'connected'; mediaReady = true; phonePresent = joining.remoteParticipants?.has('phone') === true;
            playbackBlocked = videoBlocked || joining.canPlaybackAudio === false;
            status('Viewer connected'); updateTalkAvailability();
        } catch {
            if (joining) await joining.disconnect(true).catch(() => {});
            if (active()) { clearMedia(); room = null; abort = null; viewPhase = 'idle'; status('Viewer unavailable'); error('Could not join live view. Check the key and connection. Camera session independent.'); if (retryable) scheduleRetry(); }
        }
    }
    video.addEventListener('error', () => { if (room) { talk.halt(); error('Video decoder failed. Talk released; rejoin or check browser codec support. Camera session is unchanged.'); } },  { signal: events.signal });
    el('viewer-toggle').addEventListener('click', () => {
        if (viewPhase === 'leaving' || disposed) return;
        if (viewPhase === 'idle') void join(); else void leave();
    }, { signal: events.signal });
    el('listen').addEventListener('click', async () => {
        if (!room || !mediaReady || room.state !== ConnectionState.Connected || unlockPending) return;
        if (!userMuted && !playbackBlocked) { userMuted = true; applyAudioMute(); paintAudio(); return; }
        const current = generation, listening = room;
        userMuted = false; unlockPending = true; applyAudioMute(); paintAudio();
        try {
            // Unlock from this gesture, preserving PTT ducking and the user's separate mute preference.
            await Promise.all([listening.startAudio(), video.srcObject ? video.play() : Promise.resolve(), ...[...audios.values()].map(a => a.play())]);
            if (current === generation && room === listening) {
                videoBlocked = false;
                playbackBlocked = listening.canPlaybackAudio === false;
                if (!playbackBlocked && el('viewer-error').textContent === playbackError) error('');
                playbackError = '';
            }
        } catch { if (current === generation && room === listening) blockedPlayback(); }
        finally { if (current === generation && room === listening) { unlockPending = false; applyAudioMute(); paintAudio(); } }
    }, { signal: events.signal });
    // Diagnostics only; rendering itself never uses a timer.
    let statsPending = false;
    const stats = setInterval(async () => {
        const current = generation, activeRoom = room;
        syncPreviewCalibration();
        paintPresence();
        const age = lastFrame === null ? null : (performance.now() - lastFrame) / 1000;
        el('viewer-stats').textContent = `${video.videoWidth}×${video.videoHeight} · ${frameCount} frames · ${tabHidden() ? 'rendering paused (tab hidden)' : age === null ? 'no video' : `${age >= 2 ? 'STALE ' : ''}${age.toFixed(1)}s`} · audio ${audios.size} trk / ${audioBytes} B${overlay && frameCount ? ` · ${overlay.diagnostics()}` : ''}`;
        el('audio-route').textContent = `Mic selected: ${audioRoute} · output: system`;
        if (!activeRoom || statsPending) return;
        statsPending = true;
        try {
            let bytes = 0;
            await Promise.all([...audios.keys()].map(async t => { const report = await t.getRTCStatsReport(); report?.forEach(s => { if (s.type === 'inbound-rtp' && (s.kind === 'audio' || s.mediaType === 'audio')) bytes += s.bytesReceived || 0; }); }));
            if (current === generation) audioBytes = bytes;
        } catch { /* Frame/audio counts remain independent from diagnostic sampling. */ }
        finally { statsPending = false; }
    }, 1000);
    return {
        setKey: value => join(value),
        // The quick remote closes its video check without touching the phone's SD session.
        leave: () => leave(),
        updateDevice(message) {
            if (message.type === 'analysis') { overlay?.receive(message); return; }
            const d = message.type === 'state_snapshot' ? message.deviceState : message;
            if (d?.type === 'device_state') audioRoute = String(d.micRoute || 'not reported').slice(0, 160);
            if (!['device_state','state_snapshot','device_connected','device_disconnected','control_disconnected'].includes(message.type)) return;
            const next = previewDeviceState(previewState, message);
            if (next?.videoTrackId !== previewState?.videoTrackId || next?.streamStartTime !== previewState?.streamStartTime || !next) projection?.invalidateOrientation?.();
            previewState = next;
            previewReceivedAt = performance.now() - (message.type === 'state_snapshot' ? message.timestamp - message.stateReceivedAt : 0);
            syncPreviewCalibration();
        },
        pauseTalk: () => talk.halt(),
        dispose() { disposed = true; void leave(); clearInterval(stats); events.abort(); unbindTalk(); unbindProjection(); projection?.dispose(); overlay?.dispose(); },
    };
}
