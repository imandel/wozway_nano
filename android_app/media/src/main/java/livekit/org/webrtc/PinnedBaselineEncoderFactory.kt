package livekit.org.webrtc

import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaCrypto
import android.media.MediaFormat
import android.view.Surface

/**
 * Hardware H.264 encoder pinned to Constrained Baseline / level 3.1 / no B-frames so that the
 * emitted SPS matches the advertised profile-level-id 42001f. The Pixel's default encoder
 * emitted High profile while advertising Baseline (see migration findings).
 *
 * Uses package-private internals of io.github.webrtc-sdk:android-prefixed 144.7559.x (the
 * build LiveKit ships). Re-verify when that dependency changes; this is the only place that
 * touches WebRTC internals.
 */
class PinnedBaselineEncoderFactory(private val egl: EglBase.Context, private val observe: (String) -> Unit = {}) : VideoEncoderFactory {
    override fun getSupportedCodecs() = arrayOf(VideoCodecInfo("H264", mapOf(
        "level-asymmetry-allowed" to "1", "packetization-mode" to "1", "profile-level-id" to "42001f"), emptyList()))

    override fun createEncoder(input: VideoCodecInfo): VideoEncoder? {
        if (input.name != "H264") return null
        val info = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.firstOrNull {
            it.isEncoder && it.isHardwareAccelerated && it.supportedTypes.contains("video/avc")
        } ?: return null
        val caps = info.getCapabilitiesForType("video/avc")
        if (caps.profileLevels.none { it.profile == MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline }) return null
        val factory = object : MediaCodecWrapperFactory {
            override fun createByCodecName(name: String): MediaCodecWrapper {
                val actual = MediaCodecWrapperFactoryImpl().createByCodecName(name)
                return object : MediaCodecWrapper by actual {
                    override fun configure(format: MediaFormat, surface: Surface?, crypto: MediaCrypto?, flags: Int) {
                        format.setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
                        format.setInteger(MediaFormat.KEY_LEVEL, MediaCodecInfo.CodecProfileLevel.AVCLevel31)
                        format.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
                        observe("$name $format")
                        actual.configure(format, surface, crypto, flags)
                    }
                }
            }
        }
        return HardwareVideoEncoder(factory, info.name, VideoCodecMimeType.H264,
            MediaCodecUtils.selectColorFormat(MediaCodecUtils.TEXTURE_COLOR_FORMATS, caps),
            MediaCodecUtils.selectColorFormat(MediaCodecUtils.ENCODER_COLOR_FORMATS, caps),
            input.params, 3600, 0, BaseBitrateAdjuster(), egl as EglBase14.Context)
    }
}
