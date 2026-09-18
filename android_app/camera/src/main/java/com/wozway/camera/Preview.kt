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

/**
 * What the camera says about its own optics for the stream it is sending.
 *
 * [offset] strings are the factory per-lens calibration (centre, radius, rotation) in the camera's
 * own format; [state] and [detectedType] describe which the camera considers valid. The crop fields
 * map full-sensor coordinates onto the preview actually transmitted, without which the calibration
 * is expressed in a coordinate system the browser never sees.
 */
data class PreviewCalibration(
    val offsetV1: String?, val offsetV2: String?, val offsetV3: String?, val offsetV6: String?,
    val state: Int, val detectedType: Int,
    val srcWidth: Int, val srcHeight: Int, val dstWidth: Int, val dstHeight: Int,
    val cropOffsetX: Int, val cropOffsetY: Int,
)

/** First look at an undocumented payload: enough to identify a layout, never the whole stream. */
data class FrameShape(val type: PreviewFrameType, val samples: Int, val sizes: List<Int>, val firstBytesHex: String)

interface PreviewSink {
    /** Called on an SDK thread; must not block. Copy or hand off, never process inline. */
    fun onFrame(frame: PreviewFrame)
    fun onParams(width: Int, height: Int, fps: Int) {}
    fun onCalibration(calibration: PreviewCalibration) {}
    /** Reported once per stream for payloads we do not yet parse; bounded and identifier-free. */
    fun onFrameShape(shape: FrameShape) {}
    /** Stream ended without [PreviewStream.close]; error null means the camera went idle on its own. */
    fun onEnded(error: Throwable?) {}
}

interface PreviewStream {
    fun requestKeyframe()
    /** Idempotent. Returns once the SDK reports idle or the wait times out; never throws for a stream that already ended. */
    suspend fun close()
}

class PreviewException(message: String, cause: Throwable? = null) : RuntimeException(message, cause)
