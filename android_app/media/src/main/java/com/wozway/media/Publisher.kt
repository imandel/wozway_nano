package com.wozway.media

import com.wozway.camera.PreviewFrame
import kotlinx.coroutines.flow.StateFlow

/** Where to publish. Obtained from the control server, never hardcoded in the app. */
data class PublishCredentials(val url: String, val token: String)

/** Our own configuration type; mapped into the transport SDK at the edge. */
data class PublishConfig(
    /** Encoder output cap; both fisheyes stay in one packed frame. */
    val maxWidth: Int = 1920,
    val maxHeight: Int = 960,
    val maxFps: Int = 30,
    val maxBitrateBps: Int = 12_000_000,
    /**
     * Cellular uplinks are the deployment case and they fluctuate. Holding resolution converts a
     * bandwidth dip into a frame-rate collapse, which reads as a frozen picture; letting resolution
     * fall keeps the wizard's sense of motion. Set true only for a stationary, well-connected rig.
     */
    val preferResolution: Boolean = false,
) {
    init {
        require(maxWidth >= 2 && maxHeight >= 2 && maxWidth % 2 == 0 && maxHeight % 2 == 0)
        val macroblocks = ((maxWidth.toLong() + 15) / 16) * ((maxHeight.toLong() + 15) / 16)
        // Level 4.2 rather than 3.1: the old ceiling was a conservative default, not a device limit,
        // and it capped the packed dual-fisheye at 1280x640 no matter what the camera could send.
        require(maxFps in 1..30 && macroblocks <= 8704 && macroblocks * maxFps <= 522_240) { "Exceeds H.264 level 4.2" }
        require(maxBitrateBps in 1..14_000_000)
    }
}

enum class PublishPhase { IDLE, CONNECTING, PUBLISHING, RECONNECTING, STOPPING, FAILED }

data class PublishState(
    val phase: PublishPhase,
    val error: String? = null,
    /** Camera timestamp (ms) of the first frame handed to the encoder; the session sync anchor. */
    val firstFrameCameraMs: Long? = null,
    /** Wall-clock (ms) when that first frame was handed over. */
    val firstFrameWallMs: Long? = null,
    /** Which microphone route is live: "phone", "bluetooth", "wired", or null when audio is off. */
    val micRoute: String? = null,
    /** AudioRecord started, not proof of audible speech (privacy/mute can still silence capture). */
    val audioCapturing: Boolean = false,
    /** A remote audio subscription exists, not proof of speaker audibility. */
    val remoteAudioSubscribed: Boolean = false,
    /** Exact publication identity for preview calibration provenance. */
    val videoTrackId: String? = null,
)

/**
 * One publishing session. Video frames are pushed with [onVideoFrame] from the camera preview
 * sink; the implementation owns decode, encode and transport. Start/stop are serialized by the
 * caller, which must call stop in finally even when start fails. Stop is final for the session.
 */
interface Publisher {
    val state: StateFlow<PublishState>
    suspend fun start(credentials: PublishCredentials, config: PublishConfig, requestKeyframe: () -> Unit)
    /** Non-blocking; frames arriving while not publishing are dropped. */
    fun onVideoFrame(frame: PreviewFrame)
    suspend fun stop()
}
