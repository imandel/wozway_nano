package com.wozway.camera

enum class PreviewFrameType { VIDEO, AUDIO, GYRO, OTHER }

/**
 * One encoded chunk from the camera preview. VIDEO payloads are H.264 Annex B containing
 * both packed fisheyes. CameraLevel decodes GYRO only for its qualified profile; AUDIO is not decoded here.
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
 * describe the SDK crop (observed per-lens on X5). Crop origin, rotations and distortion
 * semantics are not yet qualified by this renderer. Preview dimensions are SDK reports,
 * not proof of the decoded or WebRTC-delivered dimensions. Preserve rather than guess.
 */
data class PreviewCalibration(
    val offsetV1: String?, val offsetV2: String?, val offsetV3: String?, val offsetV6: String?,
    val state: Int, val detectedType: Int,
    val srcWidth: Int, val srcHeight: Int, val dstWidth: Int, val dstHeight: Int,
    val cropOffsetX: Int, val cropOffsetY: Int,
    val stabOffset: String? = null,
    val previewWidth: Int = 0, val previewHeight: Int = 0, val previewFps: Int = 0,
)

/** First look at an undocumented payload: enough to identify a layout, never the whole stream. */
data class FrameShape(val type: PreviewFrameType, val samples: Int, val sizes: List<Int>, val firstBytesHex: String)

interface PreviewSink {
    /** Called on an SDK thread; must not block. Copy or hand off, never process inline. */
    fun onFrame(frame: PreviewFrame)
    fun onParams(width: Int, height: Int, fps: Int) {}
    /** Null means the model/profile has no qualified sensor-to-preview mapping. */
    fun onGyroProfile(profile: String?) {}
    fun onCalibration(calibration: PreviewCalibration) {}
    /** Stream ended without [PreviewStream.close]; error null means the camera went idle on its own. */
    fun onEnded(error: Throwable?) {}
}

interface PreviewStream {
    fun requestKeyframe()
    /** Idempotent barrier. Unconfirmed native cleanup throws and must block a competing preview. */
    suspend fun close()
}

class PreviewException(message: String, cause: Throwable? = null) : RuntimeException(message, cause)
