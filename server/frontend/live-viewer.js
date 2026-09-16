import { Room, RoomEvent, Track, ConnectionState, createLocalAudioTrack, setLogLevel } from 'livekit-client';
import { createPackedViewer, bindProjectionControls, projectionControls } from './packed-viewer.js';
import { createHoldToTalk, bindHoldToTalk } from './hold-to-talk.js';

// Do not let SDK transport diagnostics write credential-bearing URLs to the console.
setLogLevel('silent');
export function createLiveViewer({ root, video, stream = 'live/stream', RoomClass = Room, acquireMicrophone = createLocalAudioTrack, renderer = createPackedViewer }) {
    const el = id => root.querySelector(`#${id}`);
    el('projection-controls').innerHTML = projectionControls();
    let room = null, generation = 0, abort = null, key = '', disposed = false, selectedVideo = null;
    let lastFrame = null, frameCount = 0, audioBytes = 0, audioRoute = 'not reported';
    let mediaReady = false, phonePresent = false;
    const canTalk = () => !!room && room.state === ConnectionState.Connected && mediaReady && phonePresent &&
        room.remoteParticipants?.has('phone') === true && !document.hidden && !disposed;
    let projection = null, unbindProjection = () => {}, retirement = Promise.resolve(), connectionPending = null;
    const audios = new Map(), events = new AbortController();
    let releaseTalk = () => {};
    const status = text => { el('viewer-state').textContent = text; };
    const error = text => { el('viewer-error').textContent = text; if (text) releaseTalk(); };
    function setupProjection() {
        if (projection) return;
        try {
            projection = renderer(video, el('projection'), { onFrame: () => {
                if (!selectedVideo || room?.state !== ConnectionState.Connected) return;
                lastFrame = performance.now(); if (frameCount++ === 0) status('Viewer connected · frames arriving');
            }, onError: error });
            unbindProjection = bindProjectionControls(el('projection-controls'), projection);
        } catch { error('WebGL unavailable. Viewer cannot project video; camera recording is unaffected.'); }
    }
    setupProjection();
    const talk = createHoldToTalk({
        acquire: () => acquireMicrophone({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }),
        allowed: canTalk,
        publish: track => { const owner = room; owners.set(track, owner); return owner.localParticipant.publishTrack(track, { source: Track.Source.Microphone, name: 'wizard-voice' }); },
        unpublish: track => { const owner = owners.get(track); owners.delete(track); return owner?.localParticipant.unpublishTrack(track, true); },
        onState: state => {
            el('talk').dataset.state = state;
            el('talk').textContent = state === 'talking' ? 'Transmitting · release to stop' : state === 'requesting' ? 'Microphone permission…' : 'Hold to talk';
            el('talk').setAttribute('aria-pressed', String(state === 'talking'));
            if (state === 'error') error('Microphone permission or publication failed. Nothing is being transmitted; retry while held.');
            audios.forEach(audio => { audio.muted = state === 'talking'; });
        },
    });
    const owners = new WeakMap();
    releaseTalk = talk.release;
    const unbindTalk = bindHoldToTalk(el('talk'), talk);
    function updateTalkAvailability() {
        const available = canTalk();
        el('talk').disabled = !available;
        el('talk').title = available ? 'Hold to send microphone audio to the connected phone' : 'Talk requires the phone participant in a connected media room';
        if (!available) talk.release();
    }
    document.addEventListener('visibilitychange', updateTalkAvailability, { signal: events.signal });
    function clearMedia() {
        mediaReady = false; phonePresent = false;
        talk.release(); el('talk').disabled = true;
        if (selectedVideo) { selectedVideo.detach(video); selectedVideo = null; }
        video.pause(); video.srcObject = null; video.removeAttribute('src'); video.load();
        audios.forEach((audio, track) => { track.detach(audio); audio.pause(); audio.srcObject = null; audio.remove(); }); audios.clear();
        lastFrame = null; frameCount = 0; audioBytes = 0;
    }
    async function leave() {
        ++generation; abort?.abort(); abort = null;
        const old = room, pending = connectionPending; room = null; connectionPending = null; clearMedia();
        status('Viewer left · camera session unchanged');
        if (old) {
            old.removeAllListeners();
            retirement = Promise.allSettled([retirement, old.disconnect(true), pending]).then(() => {});
        }
        await retirement;
    }
    async function join(nextKey = key) {
        key = nextKey;
        const leaving = leave(), current = generation;
        await leaving;
        if (current !== generation || disposed) return;
        error('');
        if (!key) { status('Enter rig key to join'); return; }
        setupProjection(); status('Requesting viewer access…');
        const request = new AbortController(); abort = request;
        let joining = null;
        const active = () => current === generation && !disposed;
        try {
            const response = await fetch(`/api/viewer-credentials?stream=${encodeURIComponent(stream)}`, { headers: { Authorization: `Bearer ${key}` }, signal: request.signal, cache: 'no-store', credentials: 'same-origin' });
            if (!response.ok) throw new Error('credentials');
            const credentials = await response.json();
            if (!active()) return;
            if (typeof credentials.url !== 'string' || !/^wss?:\/\//.test(credentials.url) || typeof credentials.token !== 'string' || credentials.room !== stream || typeof credentials.identity !== 'string') throw new Error('contract');
            joining = new RoomClass({ adaptiveStream: false, dynacast: false, stopLocalTrackOnUnpublish: true }); room = joining;
            joining.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
                if (!active() || room !== joining || participant.identity !== 'phone') return;
                updateTalkAvailability();
                if (track.kind === Track.Kind.Video) {
                    if (selectedVideo) selectedVideo.detach(video);
                    selectedVideo = track; track.attach(video); video.muted = true;
                    video.play().catch(() => { if (active()) error('Video autoplay blocked. Press Listen / unlock playback.'); });
                } else if (track.kind === Track.Kind.Audio && !audios.has(track)) {
                    const audio = document.createElement('audio'); audio.autoplay = true; audio.controls = false;
                    audio.muted = el('talk').dataset.state === 'talking';
                    track.attach(audio); audios.set(track, audio); el('audio-sinks').append(audio);
                    audio.play().catch(() => { if (active()) { el('listen').textContent = 'Listen / unlock audio'; error('Audio autoplay blocked. Press Listen / unlock audio; reception alone does not prove audibility.'); } });
                }
            });
            joining.on(RoomEvent.TrackUnsubscribed, track => {
                if (!active()) return;
                if (track === selectedVideo) { track.detach(video); selectedVideo = null; video.srcObject = null; video.load(); lastFrame = null; }
                const audio = audios.get(track); if (audio) { track.detach(audio); audio.srcObject = null; audio.remove(); audios.delete(track); }
                updateTalkAvailability();
            });
            joining.on(RoomEvent.TrackSubscriptionFailed, () => { if (active()) error('A media track could not be subscribed. Talk released; rejoin or check the publisher.'); });
            joining.on(RoomEvent.ParticipantConnected, participant => { if (active() && participant.identity === 'phone') { phonePresent = true; updateTalkAvailability(); } });
            joining.on(RoomEvent.ParticipantDisconnected, participant => { if (active() && participant.identity === 'phone') { phonePresent = false; updateTalkAvailability(); status('Phone media left · SD state remains independent'); } });
            for (const event of [RoomEvent.TrackPublished, RoomEvent.TrackUnpublished, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted]) {
                joining.on(event, () => { if (active()) updateTalkAvailability(); });
            }
            joining.on(RoomEvent.Reconnecting, () => { if (!active()) return; mediaReady = false; updateTalkAvailability(); status('Reconnecting · talk released · SD unaffected'); });
            joining.on(RoomEvent.Reconnected, () => { if (!active()) return; mediaReady = true; phonePresent = joining.remoteParticipants?.has('phone') === true; status('Viewer connected'); updateTalkAvailability(); });
            joining.on(RoomEvent.Disconnected, () => { if (!active()) return; clearMedia(); status('Viewer disconnected · camera session unchanged'); });
            joining.on(RoomEvent.AudioPlaybackStatusChanged, () => { if (active()) el('listen').textContent = joining.canPlaybackAudio ? 'Audio unlocked · listen again' : 'Listen / unlock audio'; });
            joining.on(RoomEvent.MediaDevicesError, () => { if (active()) { talk.release(); error('Media device failed. Talk released; check microphone permissions.'); } });
            status('Joining LiveKit…');
            connectionPending = joining.connect(credentials.url, credentials.token, { autoSubscribe: true });
            await connectionPending;
            if (!active()) { await joining.disconnect(true); return; }
            if (joining.name !== credentials.room || joining.localParticipant.identity !== credentials.identity) throw new Error('room mismatch');
            mediaReady = true; phonePresent = joining.remoteParticipants?.has('phone') === true;
            status('Viewer connected · awaiting fresh frames'); updateTalkAvailability();
        } catch {
            if (joining) await joining.disconnect(true).catch(() => {});
            if (active()) { clearMedia(); room = null; status('Viewer unavailable'); error('Viewer connection failed. Check rig key, LiveKit configuration and network; camera / SD session is unchanged.'); }
        }
    }
    video.addEventListener('error', () => { if (room) { talk.release(); error('Video decoder failed. Talk released; rejoin or check browser codec support. Camera session is unchanged.'); } },  { signal: events.signal });
    el('join-viewer').addEventListener('click', () => void join(), { signal: events.signal });
    el('leave-viewer').addEventListener('click', () => void leave(), { signal: events.signal });
    el('listen').addEventListener('click', async () => {
        const current = generation, listening = room;
        try {
            // Invoke both from the user gesture before the first await.
            await Promise.all([listening?.startAudio(), video.srcObject ? video.play() : Promise.resolve(), ...[...audios.values()].map(a => a.play())]);
            if (current === generation) { error(''); el('listen').textContent = 'Playback unlocked · verify by ear'; }
        } catch { if (current === generation) error('Playback blocked. Check browser audio permissions and selected output, then press Listen again.'); }
    }, { signal: events.signal });
    // Diagnostics only; rendering itself never uses a timer.
    let statsPending = false;
    const stats = setInterval(async () => {
        const current = generation, activeRoom = room;
        const age = lastFrame === null ? null : (performance.now() - lastFrame) / 1000;
        el('viewer-stats').textContent = `${age === null ? 'No decoded frames' : age < 2 ? 'Fresh frames' : 'STALE picture'} · ${frameCount} frames${age === null ? '' : ` · last ${age.toFixed(1)}s ago`} · ${video.videoWidth}×${video.videoHeight} · ${audios.size} audio track(s) · ${audioBytes} audio bytes received`;
        el('audio-route').textContent = `Phone selected communication route: ${audioRoute} (physical capture unverified). Browser output: system default. Reception ≠ audible acceptance.`;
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
        updateDevice(message) { const d = message.type === 'state_snapshot' ? message.deviceState : message; if (d?.type === 'device_state') audioRoute = String(d.micRoute || d.audioRoute || d.audioInput || d.audioSource || 'not reported').slice(0, 160); },
        pauseTalk: () => talk.release(),
        dispose() { disposed = true; void leave(); clearInterval(stats); events.abort(); unbindTalk(); unbindProjection(); projection?.dispose(); },
    };
}
