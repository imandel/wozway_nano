package com.wozway.media

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class H264Test {
    private fun hex(s: String) = s.split(" ").map { it.toInt(16).toByte() }.toByteArray()

    @Test fun splitsFourAndThreeByteStartCodes() {
        val data = hex("00 00 00 01 67 aa 00 00 01 68 bb cc 00 00 00 01 65 dd")
        val nals = H264.splitNals(data)
        assertEquals(listOf(7, 8, 5), nals.map { H264.nalType(it) })
        assertArrayEquals(hex("68 bb cc"), nals[1])
    }

    @Test fun parsesTheX5PreviewSps() {
        // Captured 2026-09-15 from the idle X5 preview: High profile, level 5.0, 2656x1328.
        val sps = hex("27 64 00 32 ac 1b 1a 80 29 80 a7 b0 16 e0 20 20 28 00 00 1f 48 00 07 53 07 43 00 0f 42 00 00 04 05 f7 d7 79 71 a1 80 07 a1 00 00 03 02 02 fb eb bc b8 7c 22 10 6e")
        val parsed = H264.parseSps(sps)
        assertEquals(100, parsed.profileIdc)
        assertEquals(50, parsed.levelIdc)
        assertEquals(2656, parsed.width)
        assertEquals(1328, parsed.height)
    }

    @Test(expected = IllegalArgumentException::class) fun truncatedSpsIsRejected() {
        H264.parseSps(hex("67 64 00 32"))
    }

    @Test fun emptyNalsAreSkipped() {
        assertEquals(emptyList<ByteArray>(), H264.splitNals(hex("00 00 01 00 00 00 01")))
    }

    @Test fun unescapeRemovesEmulationPrevention() {
        assertArrayEquals(hex("00 00 01 00 00 02"), H264.unescape(hex("00 00 03 01 00 00 03 02")))
    }
}
