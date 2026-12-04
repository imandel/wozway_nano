package com.wozway.app

import com.wozway.camera.CameraSession
import com.wozway.camera.PreviewFrame
import com.wozway.camera.GyroShapeProbe
import com.wozway.camera.FrameShape
import com.wozway.camera.CameraLevelEstimator
import com.wozway.camera.X5_GYRO_PROFILE
import com.wozway.camera.X5GyroDecoder
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicBoolean
import com.wozway.camera.PreviewCalibration
import com.wozway.camera.PreviewFrameType
import com.wozway.camera.PreviewSink
import com.wozway.camera.PreviewStream
import com.wozway.media.PublishConfig
import com.wozway.media.PublishCredentials
import com.wozway.media.PublishPhase
import com.wozway.media.Publisher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** One attempt owns startup, publication and cleanup. Stop never races a separate teardown job. */
class Streaming(
    private val scope: CoroutineScope,
    private val connectedSession: () -> CameraSession?,
    private val credentials: suspend () -> PublishCredentials,
    private val publisherFactory: () -> Publisher,
    private val requireMicrophone: () -> Unit,
    private val startupTimeoutMs: Long = 45_000,
    /** Null when SD capture is confirmed right now, otherwise the operator-facing reason. */
    private val recordingFailure: () -> String?,
    private val monotonicNanos: () -> Long = System::nanoTime,
    /** Read at each live start: the operator's live-view resolution setting. */
    private val publishConfig: () -> com.wozway.media.PublishConfig = { com.wozway.media.PublishConfig() },
) {
    data class State(val stream: String, val error: String? = null, val startedAt: Long? = null, val firstFrameCameraMs: Long? = null, val micRoute: String? = null,
        /** The camera's own lens calibration and sensor-to-preview crop, as reported for this stream. */
        val calibration: PreviewCalibration? = null,
        val videoTrackId: String? = null,
        val cameraUp: CameraLevelEstimator.Report? = null,
        /** Bounded raw-shape diagnostics, separate from the qualified camera-level estimator. */
        val frameShape: FrameShape? = null)
    private class Attempt {
        val gyroProbe = GyroShapeProbe()
        val gyroFrames = Channel<PreviewFrame>(4)
        val gyroOverflow = AtomicBoolean(false)
        @Volatile var gyroProfile: String? = null
        lateinit var job: Job
        var publisher: Publisher? = null
        var preview: PreviewStream? = null
        var stopping = false
        var failure: Throwable? = null
        var cleanupFailed = false
    }
    private val lock = Any()
    private val cleanupRetry = Mutex()
    private var active: Attempt? = null
    private val mutableState = MutableStateFlow(State("idle"))
    val state = mutableState.asStateFlow()

    /** The single check: its result is both the decision and the explanation. */
    private fun recordingFailureReason(): String? =
        try { recordingFailure() } catch (e: Exception) { "SD state unverified: ${e.javaClass.simpleName}" }

    fun start(): Boolean = synchronized(lock) {
        if (active != null || !scope.isActive) return false
        val session = connectedSession()
        if (session == null) { mutableState.value = State("error", "camera not connected"); return false }
        try { requireMicrophone() } catch (e: Exception) {
            mutableState.value = State("error", e.message ?: "microphone unavailable")
            return false
        }
        recordingFailureReason()?.let { mutableState.value = State("error", it); return false }
        val attempt = Attempt()
        active = attempt
        mutableState.value = State("starting")
        attempt.job = scope.launch(start = CoroutineStart.LAZY) { runAttempt(attempt, session) }
        attempt.job.invokeOnCompletion {
            synchronized(lock) {
                if (active === attempt) {
                    // Keep failed cleanup owned: another start must not create competing resources.
                    if (!attempt.cleanupFailed) active = null
                    val shape = mutableState.value.frameShape
                    mutableState.value = attempt.failure?.let { State("error", it.message ?: it.javaClass.simpleName, frameShape = shape) } ?: State("idle", frameShape = shape)
                }
            }
        }
        attempt.job.start()
        true
    }

    /** Returns the cleanup barrier, including when another stop has already begun. */
    fun stop(): Job? = synchronized(lock) {
        val attempt = active ?: return null
        if (!attempt.job.isCompleted) {
            attempt.stopping = true
            mutableState.value = mutableState.value.copy(stream = "stopping")
            attempt.job.cancel()
        }
        attempt.job
    }

    suspend fun stopAndJoin() { stop()?.join() }

    /** Read-only barrier for profile/ingest: never implicitly stop a running preview. */
    fun requireReleased() = synchronized(lock) {
        check(active == null) { "Stop preview and resolve any media cleanup failure first" }
    }

    /** A failed preview close can be superseded by verified destruction of its entire SDK session. */
    fun needsCameraRelease(): Boolean = synchronized(lock) {
        active?.let { it.job.isCompleted && it.cleanupFailed && it.publisher == null && it.preview != null } == true
    }

    /**
     * Retry only an OLD preview after its attempt joined and publication released. Never retry an
     * uncertain codec/publisher stop or clear a failed close by declaration. InstaUsbSession.close
     * can succeed after full SDK destruction has been verified; otherwise it still throws.
     */
    suspend fun recoverReleasedPreview(): Boolean = cleanupRetry.withLock {
        val attempt = synchronized(lock) {
            active?.takeIf { it.job.isCompleted && it.cleanupFailed && it.publisher == null }
        } ?: return@withLock synchronized(lock) { active == null }
        try { attempt.preview?.close() } catch (_: Exception) { return@withLock false }
        synchronized(lock) {
            if (active === attempt) {
                attempt.preview = null
                active = null
                mutableState.value = State("error", "Preview interrupted; camera recording state needs checking",
                    frameShape = mutableState.value.frameShape)
            }
        }
        true
    }

    /** Power-off must not proceed merely because a failed teardown job finished. */
    suspend fun stopAndRequireReleased() {
        stopAndJoin()
        recoverReleasedPreview()
        synchronized(lock) {
            check(active == null) { "Media cleanup unresolved; SD finalization or camera shutdown refused" }
            mutableState.value = State("idle", frameShape = mutableState.value.frameShape)
        }
    }

    private fun fail(attempt: Attempt, error: Throwable) = synchronized(lock) {
        if (active === attempt && !attempt.stopping) {
            attempt.failure = error
            attempt.stopping = true
            mutableState.value = mutableState.value.copy(stream = "stopping")
            attempt.job.cancel()
        }
    }

    private suspend fun runAttempt(attempt: Attempt, session: CameraSession) {
        var observer: Job? = null
        // Small bounded worker: never decode/filter inside the SDK callback or under capture lock.
        val levelWorker = scope.launch {
            var estimator = CameraLevelEstimator()
            var profile: String? = null
            var lastReport = Long.MIN_VALUE
            while (isActive) {
                val frame = withTimeoutOrNull(200) { attempt.gyroFrames.receive() }
                val now = monotonicNanos() / 1_000_000
                if (profile != attempt.gyroProfile) { profile = attempt.gyroProfile; estimator = CameraLevelEstimator() }
                if (attempt.gyroOverflow.getAndSet(false)) estimator.reset("invalid")
                if (frame != null && profile == X5_GYRO_PROFILE) {
                    val arrival = frame.arrivalNanos / 1_000_000
                    if (now-arrival !in 0..500) estimator.reset("stale")
                    else estimator.accept(frame.data, arrival)
                }
                if (lastReport == Long.MIN_VALUE || now-lastReport >= 1000) {
                    lastReport = now
                    val report = if (profile == X5_GYRO_PROFILE) estimator.report(now)
                        else CameraLevelEstimator.Report(status = "unsupported")
                    synchronized(lock) {
                        if (active === attempt && !attempt.stopping)
                            mutableState.value = mutableState.value.copy(cameraUp = report)
                    }
                }
            }
        }
        val masterGuard = scope.launch {
            while (isActive) {
                recordingFailureReason()?.let { fail(attempt, IllegalStateException("$it; publication stopped")); return@launch }
                delay(250) // Memory-only guard; SDK health polling stays on the camera owner.
            }
        }
        try {
            withTimeout(startupTimeoutMs) {
                val credential = credentials()
                currentCoroutineContext().ensureActive()
                val pub = publisherFactory().also { attempt.publisher = it }
                // Observe in the attempt, not the short-lived startup timeout scope.
                observer = scope.launch {
                    pub.state.collect { p ->
                        if (p.phase == PublishPhase.FAILED) fail(attempt, IllegalStateException(p.error ?: "publisher failed"))
                        synchronized(lock) {
                            if (active === attempt && !attempt.stopping) {
                                when (p.phase) {
                                    PublishPhase.PUBLISHING -> if (p.firstFrameCameraMs != null) {
                                        mutableState.value = mutableState.value.copy(stream = "live", error = null, startedAt = p.firstFrameWallMs, firstFrameCameraMs = p.firstFrameCameraMs, micRoute = p.micRoute, videoTrackId = p.videoTrackId)
                                    }
                                    // Retain the session's live anchor through SDK reconnection.
                                    PublishPhase.RECONNECTING -> mutableState.value = mutableState.value.copy(stream = "starting")
                                    else -> {}
                                }
                            }
                        }
                    }
                }
                val preview = session.openPreview(object : PreviewSink {
                    override fun onFrame(frame: PreviewFrame): Unit = synchronized(lock) {
                        if (active !== attempt || attempt.stopping) return
                        if (frame.type == PreviewFrameType.GYRO) {
                            attempt.gyroProbe.accept(frame.data)?.let { shape ->
                                mutableState.value = mutableState.value.copy(frameShape = shape)
                            }
                            if (frame.data.size > X5GyroDecoder.MAX_PACKET_BYTES || !attempt.gyroFrames.trySend(frame).isSuccess)
                                attempt.gyroOverflow.set(true)
                            return
                        }
                        if (frame.type != PreviewFrameType.VIDEO) return
                        val refusal = recordingFailureReason()
                        if (refusal == null) pub.onVideoFrame(frame)
                        else fail(attempt, IllegalStateException("$refusal; publication stopped"))
                    }
                    override fun onGyroProfile(profile: String?) = synchronized(lock) {
                        if (active === attempt && !attempt.stopping) attempt.gyroProfile = profile
                    }
                    override fun onCalibration(calibration: PreviewCalibration) = synchronized(lock) {
                        if (active === attempt && !attempt.stopping)
                            mutableState.value = mutableState.value.copy(calibration = calibration)
                    }
                    override fun onEnded(error: Throwable?) { fail(attempt, error ?: IllegalStateException("camera preview ended")) }
                }).also { attempt.preview = it }
                currentCoroutineContext().ensureActive()
                pub.start(credential, publishConfig(), preview::requestKeyframe)
                // A successful signalling connection is not a working picture.
                pub.state.first { it.phase == PublishPhase.PUBLISHING && it.firstFrameCameraMs != null }
            }
            awaitCancellation()
        } catch (e: Exception) {
            synchronized(lock) {
                if (!attempt.stopping && (e !is CancellationException || scope.isActive)) attempt.failure = e
            }
        } finally {
            synchronized(lock) { attempt.stopping = true }
            withContext(NonCancellable) {
                levelWorker.cancel(); levelWorker.join(); attempt.gyroFrames.cancel()
                masterGuard.cancel(); masterGuard.join()
                observer?.cancel(); observer?.join()
                // Always try both releases, even if the first fails.
                suspend fun release(action: suspend () -> Unit) {
                    try { action() } catch (e: Exception) {
                        attempt.cleanupFailed = true
                        val original = attempt.failure
                        attempt.failure = IllegalStateException("Media cleanup unconfirmed; camera recovery required", e).apply {
                            if (original != null && original !== e) addSuppressed(original)
                        }
                    }
                }
                release { attempt.publisher?.stop(); attempt.publisher = null }
                release { attempt.preview?.close(); attempt.preview = null }
            }
        }
    }
}
