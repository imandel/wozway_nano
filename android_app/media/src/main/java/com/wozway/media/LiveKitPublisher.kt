package com.wozway.media

import android.content.Context
import android.util.Log
import com.twilio.audioswitch.AudioDevice
import com.wozway.camera.PreviewFrame
import io.livekit.android.AudioOptions
import io.livekit.android.LiveKit
import io.livekit.android.LiveKitOverrides
import io.livekit.android.RoomOptions
import io.livekit.android.audio.AudioSwitchHandler
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.room.Room
import io.livekit.android.room.participant.VideoTrackPublishOptions
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.room.track.LocalVideoTrackOptions
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoCaptureParameter
import io.livekit.android.room.track.VideoCodec
import io.livekit.android.room.track.VideoEncoding
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import livekit.org.webrtc.audio.JavaAudioDeviceModule
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.PinnedBaselineEncoderFactory
import livekit.org.webrtc.RtpParameters

/**
 * LiveKit implementation of [Publisher]. Video: [CameraVideoCapturer] -> pinned Baseline H.264
 * encoder -> one track. Audio: phone microphone, routed by LiveKit's AudioSwitch handler with
 * Bluetooth hands-free preferred (car kit), speakerphone otherwise; wired/USB audio is refused.
 * A local next-attempt preference can require phone or Bluetooth. Remote audio
 * (wizard push-to-talk) plays on the same route. Study monitoring disables software/hardware
 * AEC and noise suppression to retain acoustic TTS pickup. Reconnection is the SDK's.
 */
class LiveKitPublisher(private val context: Context, private val scope: CoroutineScope, private val routePreference: String = "auto") : Publisher {
    private val mutableState = MutableStateFlow(PublishState(PublishPhase.IDLE))
    override val state: StateFlow<PublishState> = mutableState.asStateFlow()

    private var room: Room? = null
    private var egl: EglBase? = null
    @Volatile private var capturer: CameraVideoCapturer? = null
    private var videoTrack: LocalVideoTrack? = null
    private var audioHandler: AudioSwitchHandler? = null
    private var events: Job? = null
    private var statsJob: Job? = null

    override suspend fun start(credentials: PublishCredentials, requested: PublishConfig, requestKeyframe: () -> Unit) {
        check(room == null) { "Publisher already started" }
        // Debug-only A/B overrides (a file only adb can write in debug builds); absent in normal use.
        val override = runCatching { java.io.File(context.filesDir, "debug-publish").takeIf { it.isFile }?.readText() }.getOrNull()
        val config = PublishOverrides.apply(requested, override)
        if (override != null) Log.i("LiveKitPublisher", "debug publish overrides '${override.trim()}': $config")
        mutableState.value = PublishState(PublishPhase.CONNECTING)
        try {
            val eglBase = EglBase.create().also { egl = it }
            val handler = AudioSwitchHandler(context).apply {
                loggingEnabled = false
                require(routePreference in listOf("auto", "phone", "bluetooth"))
                preferredDeviceList = if (routePreference == "phone") listOf(AudioDevice.Speakerphone::class.java, AudioDevice.Earpiece::class.java, AudioDevice.BluetoothHeadset::class.java, AudioDevice.WiredHeadset::class.java)
                    else listOf(AudioDevice.BluetoothHeadset::class.java, AudioDevice.Speakerphone::class.java, AudioDevice.Earpiece::class.java, AudioDevice.WiredHeadset::class.java)
                registerAudioDeviceChangeListener { _, selected ->
                    update { copy(micRoute = routeName(selected)) }
                    if (selected == null && state.value.phase in listOf(PublishPhase.PUBLISHING, PublishPhase.RECONNECTING)) fail("Communication audio route lost")
                    if (!AudioRoutePolicy.accepts(routePreference, routeName(selected)))
                        fail("Selected phone/Bluetooth audio route unavailable; wired/USB audio is not supported with mandatory SD capture")
                }
                registerOnAudioFocusChangeListener { focus ->
                    if (focus == android.media.AudioManager.AUDIOFOCUS_LOSS || focus == android.media.AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
                        fail("Communication audio focus lost; resume live after resolving audio")
                }
            }.also { audioHandler = it }
            val r = LiveKit.create(
                context,
                // Defaults must be set before the SDK creates/prewarms its owned microphone.
                RoomOptions(adaptiveStream = false, dynacast = false, audioTrackCaptureDefaults = StudyMicrophone.options),
                LiveKitOverrides(
                    videoEncoderFactory = PinnedBaselineEncoderFactory(eglBase.eglBaseContext) { Log.i(TAG, "encoder configured: $it") },
                    audioOptions = AudioOptions(audioHandler = handler, javaAudioDeviceModuleCustomizer = { builder ->
                        // LiveKit enables hardware effects on Android 10+ before this customizer.
                        // Keep them consistent with the software/prewarm capture options above.
                        builder.setUseHardwareAcousticEchoCanceler(StudyMicrophone.options.echoCancellation)
                        builder.setUseHardwareNoiseSuppressor(StudyMicrophone.options.noiseSuppression)
                        builder.setAudioTrackErrorCallback(object : JavaAudioDeviceModule.AudioTrackErrorCallback {
                            override fun onWebRtcAudioTrackInitError(message: String?) = fail("Audio playback initialization failed")
                            override fun onWebRtcAudioTrackStartError(code: JavaAudioDeviceModule.AudioTrackStartErrorCode?, message: String?) = fail("Audio playback start failed")
                            override fun onWebRtcAudioTrackError(message: String?) = fail("Audio playback failed")
                        })
                        builder.setAudioRecordStateCallback(object : JavaAudioDeviceModule.AudioRecordStateCallback {
                            override fun onWebRtcAudioRecordStart() { update { copy(audioCapturing = true) } }
                            override fun onWebRtcAudioRecordStop() {
                                // Do not let the SDK rebuild the audio device under a live publication:
                                // that path crashed natively. Fail here; SessionWorkflow republishes.
                                update { copy(audioCapturing = false) }
                                if (state.value.phase in listOf(PublishPhase.PUBLISHING, PublishPhase.RECONNECTING)) fail("Microphone capture stopped")
                            }
                        })
                        builder.setAudioRecordErrorCallback(object : JavaAudioDeviceModule.AudioRecordErrorCallback {
                            override fun onWebRtcAudioRecordInitError(message: String?) = fail("Microphone initialization failed")
                            override fun onWebRtcAudioRecordStartError(code: JavaAudioDeviceModule.AudioRecordStartErrorCode?, message: String?) = fail("Microphone start failed")
                            override fun onWebRtcAudioRecordError(message: String?) = fail("Microphone capture failed")
                        })
                    }),
                    eglBase = eglBase,
                ),
            ).also { room = it }
            events = scope.launch {
                val remoteAudio = mutableSetOf<Track>()
                r.events.collect { event ->
                    when (event) {
                        is RoomEvent.Reconnecting -> update { if (phase == PublishPhase.PUBLISHING) copy(phase = PublishPhase.RECONNECTING) else this }
                        is RoomEvent.Reconnected -> update { if (phase == PublishPhase.RECONNECTING) copy(phase = PublishPhase.PUBLISHING, videoTrackId = videoTrack?.sid) else this }
                        is RoomEvent.Disconnected -> if (mutableState.value.phase != PublishPhase.STOPPING) update { copy(phase = PublishPhase.FAILED, error = "disconnected: ${event.reason}") }
                        is RoomEvent.TrackSubscribed -> if (event.track.kind == Track.Kind.AUDIO) {
                            remoteAudio.add(event.track)
                            update { copy(remoteAudioSubscribed = true) }
                        }
                        is RoomEvent.TrackUnsubscribed -> if (event.track.kind == Track.Kind.AUDIO) {
                            remoteAudio.remove(event.track)
                            update { copy(remoteAudioSubscribed = remoteAudio.isNotEmpty()) }
                        }
                        else -> {}
                    }
                }
            }
            r.connect(credentials.url, credentials.token)
            // Before any media flows: WebRTC's initial capacity probes (multiples of the start estimate) fire when the first
            // packets go out. Set after publishing, the estimate only crept up from the start value (measured 2026-12-03).
            val startSet = config.startBitrateBps?.let { setStartBitrate(r, it) } ?: true

            val cap = CameraVideoCapturer(requestKeyframe, { cameraMs, wallMs -> update { copy(firstFrameCameraMs = cameraMs, firstFrameWallMs = wallMs) } }, config.maxWidth, config.maxHeight,
                onFailure = { fail("Camera decoder failed: ${it.javaClass.simpleName}") },
                // Debug-only experiment: a decoder named in a file that only adb (run-as, debug builds) can create.
                decoderOverride = { runCatching { java.io.File(context.filesDir, "debug-decoder").takeIf { it.isFile }?.readText()?.trim()?.takeIf { it.isNotEmpty() } }.getOrNull() },
                // Debug-only A/B switches for the low-latency SPS and Exynos vendor keys (DecoderLatencyOptions).
                latencyOptions = { runCatching { java.io.File(context.filesDir, "debug-decoder-latency").takeIf { it.isFile }?.readText() }.getOrNull() },
                // Debug-only: a file containing "off" turns the in-picture frame stamp off.
                stampFrames = { runCatching { java.io.File(context.filesDir, "debug-stamp").takeIf { it.isFile }?.readText()?.trim() != "off" }.getOrDefault(true) })
            capturer = cap
            val video = r.localParticipant.createVideoTrack(
                "camera", cap,
                LocalVideoTrackOptions(isScreencast = false, captureParams = VideoCaptureParameter(config.maxWidth, config.maxHeight, config.maxFps)),
            ).also { videoTrack = it }
            video.start()
            video.startCapture()
            check(r.localParticipant.publishVideoTrack(
                video,
                VideoTrackPublishOptions(
                    name = "camera",
                    videoEncoding = VideoEncoding(config.maxBitrateBps, config.maxFps),
                    simulcast = false,
                    videoCodec = VideoCodec.H264.codecName,
                    source = Track.Source.CAMERA,
                    degradationPreference = if (config.preferResolution) RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION else RtpParameters.DegradationPreference.BALANCED,
                ),
            )) { "Video publication rejected" }
            // Use the SDK's complete microphone lifecycle (prewarm, start, publish), not only
            // createAudioTrack + publishAudioTrack. The room owns and cleans up this track.
            check(r.localParticipant.setMicrophoneEnabled(true)) { "Microphone publication rejected" }
            withTimeout(10_000) { state.first { (it.audioCapturing && it.micRoute != null) || it.phase == PublishPhase.FAILED } }
            check(state.value.phase != PublishPhase.FAILED) { state.value.error ?: "Media failed" }
            if (!startSet) config.startBitrateBps?.let { setStartBitrate(r, it) } // The publisher connection may only exist now.
            update { if (phase == PublishPhase.FAILED) this else copy(phase = PublishPhase.PUBLISHING, videoTrackId = video.sid) }
            statsJob = scope.launch { logSenderStats(r) }
        } catch (error: Exception) {
            if (error !is CancellationException) fail("Publish startup failed: ${error.javaClass.simpleName}")
            // The caller's finally block always invokes stop(), including startup cancellation.
            throw error
        }
    }

    override fun onVideoFrame(frame: PreviewFrame) { capturer?.offer(frame) }

    /**
     * Starts WebRTC's bandwidth estimate at [bps] (PeerConnection.setBitrate, current only: no floor, no cap change).
     * The SDK keeps the engine internal; its accessor is a public JVM method, reached by reflection. Best effort.
     */
    private fun setStartBitrate(r: Room, bps: Int): Boolean =
        runCatching {
            val engine = r.javaClass.getMethod("getEngine\$livekit_android_sdk_release").invoke(r) as io.livekit.android.room.RTCEngine
            check(engine.getPublisherPeerConnection().setBitrate(null, bps, null)) { "setBitrate refused" }
        }.onSuccess { Log.i("LiveKitPublisher", "start bitrate ${bps / 1000} kbps") }
            .onFailure { Log.w("LiveKitPublisher", "start bitrate not set: ${it.javaClass.simpleName}: ${it.message}") }.isSuccess

    /** Latency instrumentation: the sending side every 10 s (encode time, send delay, throttling, RTT), as deltas. */
    private suspend fun logSenderStats(r: Room) {
        var last: Map<String, Double>? = null
        while (currentCoroutineContext().isActive) {
            delay(10_000)
            val now = kotlinx.coroutines.suspendCancellableCoroutine<Map<String, Any?>> { done ->
                r.getPublisherRTCStats { report ->
                    val out = mutableMapOf<String, Any?>()
                    for (s in report.statsMap.values) {
                        val m = s.members
                        if (s.type == "outbound-rtp" && m["kind"] == "video") listOf("framesEncoded", "totalEncodeTime", "totalPacketSendDelay", "packetsSent", "bytesSent",
                            "qualityLimitationReason", "frameWidth", "frameHeight", "framesPerSecond", "targetBitrate", "encoderImplementation").forEach { out[it] = m[it] }
                        if (s.type == "remote-inbound-rtp" && m["kind"] == "video") out["rtt"] = m["roundTripTime"]
                        if (s.type == "candidate-pair" && m["nominated"] == true) { out["pairRtt"] = m["currentRoundTripTime"]; out["available"] = m["availableOutgoingBitrate"] }
                    }
                    if (done.isActive) done.resumeWith(Result.success(out))
                }
            }
            fun num(k: String) = (now[k] as? Number)?.toDouble()
            val cur = listOf("framesEncoded", "totalEncodeTime", "totalPacketSendDelay", "packetsSent", "bytesSent").mapNotNull { k -> num(k)?.let { k to it } }.toMap()
            last?.let { p ->
                fun d(k: String) = (cur[k] ?: 0.0) - (p[k] ?: 0.0)
                val frames = d("framesEncoded"); val packets = d("packetsSent")
                Log.i("LiveKitPublisher", "sender 10s: encode %.1f ms/frame, packet send delay %.1f ms, %.1f Mbps (target %s, available %s), %.0f fps %sx%s, limit=%s, rtt=%s ms, enc=%s".format(
                    if (frames > 0) 1000 * d("totalEncodeTime") / frames else Double.NaN, if (packets > 0) 1000 * d("totalPacketSendDelay") / packets else Double.NaN,
                    d("bytesSent") * 8 / 10e6, num("targetBitrate")?.let { "%.1f".format(it / 1e6) }, num("available")?.let { "%.1f".format(it / 1e6) }, num("framesPerSecond") ?: Double.NaN, now["frameWidth"], now["frameHeight"], now["qualityLimitationReason"],
                    ((now["rtt"] ?: now["pairRtt"]) as? Number)?.let { "%.0f".format(it.toDouble() * 1000) }, now["encoderImplementation"]))
            }
            last = cur
        }
    }

    override suspend fun stop() {
        if (room == null && egl == null) return
        update { copy(phase = PublishPhase.STOPPING) }
        withContext(NonCancellable) { teardown() }
        mutableState.value = PublishState(PublishPhase.IDLE)
    }

    private fun routeName(device: AudioDevice?): String? = when (device) {
        is AudioDevice.BluetoothHeadset -> "bluetooth"
        is AudioDevice.WiredHeadset -> "wired"
        null -> null
        else -> "phone"
    }

    private suspend fun teardown() {
        events?.cancelAndJoin(); events = null
        statsJob?.cancelAndJoin(); statsJob = null
        var failure: Throwable? = null
        fun release(action: () -> Unit) {
            try { action() } catch (e: Exception) { if (failure == null) failure = e else failure!!.addSuppressed(e) }
        }
        // Remove our custom video before room cleanup; it may exist without a publication
        // if startup was cancelled. LocalVideoTrack.dispose is not safe to call twice.
        release { videoTrack?.stopCapture() }
        release { videoTrack?.let { room?.localParticipant?.unpublishTrack(it, stopOnUnpublish = false) } }
        release { videoTrack?.let { if (!it.rtcTrack.isDisposed) it.dispose() } }
        release { room?.release() } // Room owns the default mic and subscribed wizard audio.
        release { egl?.release() }
        failure?.let { throw it }
        videoTrack = null; capturer = null; room = null; egl = null; audioHandler = null
    }

    private fun fail(message: String) {
        update { if (phase == PublishPhase.STOPPING || phase == PublishPhase.IDLE) this else copy(phase = PublishPhase.FAILED, error = message) }
    }

    private fun update(change: PublishState.() -> PublishState) { mutableState.update { it.change() } }

    companion object {
        private const val TAG = "LiveKitPublisher"
    }
}
