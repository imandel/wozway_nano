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
    /**
     * Where WebRTC's bandwidth estimate starts (null: its own ~300 kbps default). From the default it took
     * ~30 s to reach full resolution and ~90 s to full bitrate (measured 2026-12-03); a start near the target
     * removes that, and a weak uplink still backs the estimate off within seconds.
     */
    val startBitrateBps: Int? = 5_000_000,
) {
    companion object {
        /** The operator's live-view resolution setting: Standard keeps 1920x960; Full passes the camera's largest preview
         *  (2656x1328 in live-only sessions; while recording the camera sends 1664x832 either way) with more bitrate headroom. */
        fun forLiveResolution(full: Boolean) = if (full) PublishConfig(maxWidth = 2656, maxHeight = 1328, maxBitrateBps = 18_000_000) else PublishConfig()
    }
    init {
        require(maxWidth >= 2 && maxHeight >= 2 && maxWidth % 2 == 0 && maxHeight % 2 == 0)
        val macroblocks = ((maxWidth.toLong() + 15) / 16) * ((maxHeight.toLong() + 15) / 16)
        // Level 5.1 bounds: the live stream negotiates High 5.2 (profile-level-id 640c34) and the Exynos encoder
        // takes up to 7680x4320, so the camera's full 2656x1328 at 30 fps fits. The default stays 1920x960.
        require(maxFps in 1..30 && macroblocks <= 36_864 && macroblocks * maxFps <= 983_040) { "Exceeds H.264 level 5.1" }
        require(maxBitrateBps in 1..25_000_000)
        require(startBitrateBps == null || startBitrateBps in 100_000..maxBitrateBps)
    }
}

/**
 * Debug-only publish overrides for A/B tests, from words in a file only adb can write (`files/debug-publish`):
 * `start=off` or `start=<Mbps>`, `size=<W>x<H>` (e.g. `size=2656x1328`), `max=<Mbps>`. Unknown or invalid words are ignored.
 */
object PublishOverrides {
    fun apply(config: PublishConfig, text: String?): PublishConfig {
        var c = config
        for (word in text.orEmpty().trim().split(Regex("\\s+")).filter { it.isNotEmpty() }) {
            val (key, value) = word.split("=", limit = 2).let { it[0] to it.getOrNull(1) }
            c = runCatching {
                when (key) {
                    "start" -> if (value == "off") c.copy(startBitrateBps = null) else c.copy(startBitrateBps = (value!!.toDouble() * 1e6).toInt())
                    "max" -> c.copy(maxBitrateBps = (value!!.toDouble() * 1e6).toInt())
                    "size" -> value!!.split("x").map(String::toInt).let { (w, h) -> c.copy(maxWidth = w, maxHeight = h) }
                    else -> c
                }
            }.getOrDefault(c)
        }
        return c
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
