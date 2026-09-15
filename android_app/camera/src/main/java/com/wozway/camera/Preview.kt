package com.wozway.camera

enum class PreviewFrameType { VIDEO, AUDIO, GYRO, OTHER }

/**
 * One encoded chunk from the camera preview. VIDEO payloads are H.264 Annex B containing
 * both packed fisheyes; AUDIO/GYRO formats must be identified on hardware before use.
 * [cameraTimestampMs] is the camera clock; [arrivalNanos] is phone SystemClock.elapsedRealtimeNanos().
 */
class PreviewFrame(
    val type: PreviewFrameType,
    val data: ByteArray,
    val cameraTimestampMs: Long,
    val arrivalNanos: Long,
)

interface PreviewSink {
    /** Called on an SDK thread; must not block. Copy or hand off, never process inline. */
    fun onFrame(frame: PreviewFrame)
    fun onParams(width: Int, height: Int, fps: Int) {}
    /** Stream ended without [PreviewStream.close]; error null means the camera went idle on its own. */
    fun onEnded(error: Throwable?) {}
}

interface PreviewStream {
    fun requestKeyframe()
    /** Idempotent. Returns once the SDK reports idle or the wait times out; never throws for a stream that already ended. */
    suspend fun close()
}

class PreviewException(message: String, cause: Throwable? = null) : RuntimeException(message, cause)
