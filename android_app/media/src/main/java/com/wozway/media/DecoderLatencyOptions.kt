package com.wozway.media

/**
 * How the camera decoder avoids reordering delay. Default: hand it the camera's SPS rewritten to declare
 * no reordering ([SpsLowLatency]); the X5 declares two frames (~67 ms). Debug builds can override this with
 * words in `files/debug-decoder-latency` (adb run-as), for on-phone A/B tests:
 * `off` keeps the camera's SPS, `keep-dpb` changes only max_num_reorder_frames, and `display-delay`,
 * `rtc-low-latency`, `decode-order` add Exynos vendor keys (set only when the decoder declares them).
 */
data class DecoderLatencyOptions(
    val rewriteSps: Boolean = true,
    val minimiseDpb: Boolean = true,
    val vendorKeys: Map<String, Int> = emptyMap(),
    val unknownWords: List<String> = emptyList(),
) {
    companion object {
        /** Samsung Exynos Codec2 keys (hardware/samsung_slsi codec2: ExynosC2Constants.h). */
        val VENDOR_KEYS = mapOf(
            "display-delay" to ("vendor.sec-dec-output.display-delay.value" to 0),
            "rtc-low-latency" to ("vendor.rtc-ext-dec-low-latency.enable" to 1),
            "decode-order" to ("vendor.sec-dec-output.decode-order.value" to 1),
        )

        fun parse(text: String?): DecoderLatencyOptions {
            val words = text.orEmpty().lowercase().split(Regex("[\\s,]+")).filter { it.isNotEmpty() }
            return DecoderLatencyOptions(
                rewriteSps = "off" !in words,
                minimiseDpb = "keep-dpb" !in words,
                vendorKeys = words.mapNotNull { VENDOR_KEYS[it] }.toMap(),
                unknownWords = words.filter { it !in VENDOR_KEYS && it != "off" && it != "keep-dpb" },
            )
        }
    }
}
