package com.wozway.app

import com.wozway.camera.CameraSession
import com.wozway.camera.PreviewFrame
import android.util.Log
import com.wozway.camera.CameraImu
import com.wozway.camera.CameraOrientation
import com.wozway.camera.FrameShape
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
) {
    data class State(val stream: String, val error: String? = null, val startedAt: Long? = null, val firstFrameCameraMs: Long? = null, val micRoute: String? = null,
        /** The camera's own lens calibration and sensor-to-preview crop, as reported for this stream. */
        val calibration: PreviewCalibration? = null,
        /** First-look shape of a payload we do not parse yet, such as the camera's IMU frames. */
        val frameShape: FrameShape? = null,
        /** The camera's own horizon, derived from its inertial frames. Null until it settles. */
        val cameraOrientation: CameraLevel? = null)

    /** Roll and pitch of the camera itself, in degrees, with the evidence behind them. */
    data class CameraLevel(val rollDegrees: Double, val pitchDegrees: Double, val samples: Long, val layout: String?)
    private class Attempt {
        lateinit var job: Job
        var publisher: Publisher? = null
        var preview: PreviewStream? = null
        var stopping = false
        var failure: Throwable? = null
        var cleanupFailed = false
    }
    private val lock = Any()
    private var active: Attempt? = null
    private val mutableState = MutableStateFlow(State("idle"))
    val state = mutableState.asStateFlow()

    private val orientation = CameraOrientation()
    @Volatile private var lastOrientationPublish = 0L

    /**
     * Camera inertial frames. Undecodable payloads fall through to the shape probe rather than
     * being discarded, so an unrecognised packing still reports what it looks like.
     */
    private fun inertial(frame: PreviewFrame) {
        val samples = CameraImu.decode(frame.data, frame.cameraTimestampMs)
        if (samples.isEmpty()) { shapeProbe(frame); return }
        for (sample in samples) orientation.accept(sample)
        val now = System.currentTimeMillis()
        if (now - lastOrientationPublish < ORIENTATION_PUBLISH_MS) return
        lastOrientationPublish = now
        val rollPitch = orientation.rollPitchDegrees() ?: return
        mutableState.value = mutableState.value.copy(
            cameraOrientation = CameraLevel(rollPitch.first, rollPitch.second, orientation.samples, CameraImu.identifiedLayout))
    }

    private val shapeCounts = java.util.concurrent.ConcurrentHashMap<PreviewFrameType, java.util.concurrent.atomic.AtomicInteger>()
    private val shapeSizes = java.util.concurrent.ConcurrentHashMap<PreviewFrameType, MutableList<Int>>()

    /**
     * Identify a payload we do not parse yet, from the first few frames of a stream. Bounded to
     * [SHAPE_SAMPLES] frames and [SHAPE_BYTES] bytes so an unknown format costs nothing to observe.
     */
    private fun shapeProbe(frame: PreviewFrame) {
        val seen = shapeCounts.computeIfAbsent(frame.type) { java.util.concurrent.atomic.AtomicInteger() }.incrementAndGet()
        if (seen > SHAPE_SAMPLES) return
        val sizes = shapeSizes.computeIfAbsent(frame.type) { java.util.Collections.synchronizedList(mutableListOf()) }
        sizes.add(frame.data.size)
        if (seen == SHAPE_SAMPLES) {
            val hex = frame.data.take(SHAPE_BYTES).joinToString("") { "%02x".format(it) }
            mutableState.value = mutableState.value.copy(
                frameShape = FrameShape(frame.type, seen, sizes.toList(), hex))
            Log.i(TAG, "Frame shape ${frame.type}: $seen frames, sizes ${sizes.toList()}, first $SHAPE_BYTES bytes $hex")
        }
    }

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
                    mutableState.value = attempt.failure?.let { State("error", it.message ?: it.javaClass.simpleName) } ?: State("idle")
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

    /** Power-off must not proceed merely because a failed teardown job finished. */
    suspend fun stopAndRequireReleased() {
        stopAndJoin()
        synchronized(lock) { check(active == null) { "Media cleanup unresolved; SD finalization or camera shutdown refused" } }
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
                                        mutableState.value = State("live", startedAt = p.firstFrameWallMs, firstFrameCameraMs = p.firstFrameCameraMs, micRoute = p.micRoute)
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
                    override fun onFrame(frame: PreviewFrame) {
                        if (frame.type == PreviewFrameType.GYRO) { inertial(frame); return }
                        if (frame.type != PreviewFrameType.VIDEO) { shapeProbe(frame); return }
                        val refusal = recordingFailureReason()
                        if (refusal == null) pub.onVideoFrame(frame)
                        else fail(attempt, IllegalStateException("$refusal; publication stopped"))
                    }
                    override fun onCalibration(calibration: PreviewCalibration) {
                        mutableState.value = mutableState.value.copy(calibration = calibration)
                    }
                    override fun onEnded(error: Throwable?) { fail(attempt, error ?: IllegalStateException("camera preview ended")) }
                }).also { attempt.preview = it }
                currentCoroutineContext().ensureActive()
                pub.start(credential, PublishConfig(), preview::requestKeyframe)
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
                masterGuard.cancel(); masterGuard.join()
                observer?.cancel(); observer?.join()
                // Always try both releases, even if the first fails.
                suspend fun release(action: suspend () -> Unit) {
                    try { action() } catch (e: Exception) {
                        attempt.cleanupFailed = true
                        attempt.failure = IllegalStateException("Media cleanup failed; restart service before retrying", e)
                    }
                }
                release { attempt.publisher?.stop(); attempt.publisher = null }
                release { attempt.preview?.close(); attempt.preview = null }
            }
        }
    }
    private companion object {
        const val TAG = "Streaming"
        /** Frames observed before reporting a shape, and bytes recorded from the last of them. */
        const val SHAPE_SAMPLES = 8
        const val SHAPE_BYTES = 48
        /** The horizon moves slowly; publishing it faster would only add traffic. */
        const val ORIENTATION_PUBLISH_MS = 1000L
    }
}
