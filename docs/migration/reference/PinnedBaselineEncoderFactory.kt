package org.webrtc

import android.media.*
import android.view.Surface

/** Diagnostic adapter for io.github.webrtc-sdk:android:144.7559.15 only.
 * Uses that library's encoder, changing only MediaCodec profile/level configuration.
 * Internal APIs are version-pinned; this is not a proposed production fork.
 */
class PinnedBaselineEncoderFactory(private val egl:EglBase.Context,private val observe:(String)->Unit):VideoEncoderFactory {
    override fun getSupportedCodecs()=arrayOf(VideoCodecInfo("H264",mapOf(
        "level-asymmetry-allowed" to "1","packetization-mode" to "1","profile-level-id" to "42001f"),emptyList()))
    override fun createEncoder(input:VideoCodecInfo):VideoEncoder? {
        if(input.name!="H264") return null
        val info=MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.first {
            it.isEncoder && it.isHardwareAccelerated && it.supportedTypes.contains("video/avc")
        }
        val caps=info.getCapabilitiesForType("video/avc")
        check(caps.profileLevels.any { it.profile==MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline })
        val factory=object:MediaCodecWrapperFactory {
            override fun createByCodecName(name:String):MediaCodecWrapper {
                val actual=MediaCodecWrapperFactoryImpl().createByCodecName(name)
                return object:MediaCodecWrapper by actual {
                    override fun configure(format:MediaFormat,surface:Surface?,crypto:MediaCrypto?,flags:Int) {
                        format.setInteger(MediaFormat.KEY_PROFILE,MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
                        format.setInteger(MediaFormat.KEY_LEVEL,MediaCodecInfo.CodecProfileLevel.AVCLevel31)
                        format.setInteger(MediaFormat.KEY_MAX_B_FRAMES,0)
                        observe("$name $format")
                        actual.configure(format,surface,crypto,flags)
                    }
                }
            }
        }
        return HardwareVideoEncoder(factory,info.name,VideoCodecMimeType.H264,
            MediaCodecUtils.selectColorFormat(MediaCodecUtils.TEXTURE_COLOR_FORMATS,caps),
            MediaCodecUtils.selectColorFormat(MediaCodecUtils.ENCODER_COLOR_FORMATS,caps),
            input.params,3600,0,BaseBitrateAdjuster(),egl as EglBase14.Context)
    }
}
