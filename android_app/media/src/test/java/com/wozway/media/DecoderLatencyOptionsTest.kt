package com.wozway.media

import org.junit.Assert.assertEquals
import org.junit.Test

class DecoderLatencyOptionsTest {
    @Test fun defaultRewritesTheSpsWithoutVendorKeys() {
        assertEquals(DecoderLatencyOptions(), DecoderLatencyOptions.parse(null))
        assertEquals(DecoderLatencyOptions(), DecoderLatencyOptions.parse(" \n"))
    }

    @Test fun debugWordsCombine() {
        val o = DecoderLatencyOptions.parse("off, Display-Delay\nrtc-low-latency")
        assertEquals(false, o.rewriteSps)
        assertEquals(mapOf("vendor.sec-dec-output.display-delay.value" to 0, "vendor.rtc-ext-dec-low-latency.enable" to 1), o.vendorKeys)
        assertEquals(DecoderLatencyOptions(minimiseDpb = false), DecoderLatencyOptions.parse("keep-dpb"))
        assertEquals(mapOf("vendor.sec-dec-output.decode-order.value" to 1), DecoderLatencyOptions.parse("decode-order").vendorKeys)
    }

    @Test fun unknownWordsAreReportedNotApplied() {
        assertEquals(DecoderLatencyOptions(unknownWords = listOf("thumbnail")), DecoderLatencyOptions.parse("thumbnail"))
    }
}
