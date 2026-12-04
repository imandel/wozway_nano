package com.wozway.media

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import kotlin.random.Random

class FrameStampTest {
    @Test fun crcMatchesTheSpecVectorsAndTheStandardCheckValue() {
        assertEquals(0xF4, FrameStamp.crc8("123456789".toByteArray()))
        fun crcOf(v: Long) = FrameStamp.crc8(ByteArray(4) { i -> ((v ushr (24 - 8 * i)) and 0xff).toByte() })
        assertEquals(0x00, crcOf(0x00000000L)); assertEquals(0x1C, crcOf(0x12345678L)); assertEquals(0xDE, crcOf(0xFFFFFFFFL))
    }

    @Test fun blockSizeFollowsTheFrameHeight() {
        assertEquals(listOf(16, 22, 14, 11, 4), listOf(960, 1328, 832, 640, 200).map(FrameStamp::blockSize))
    }

    @Test fun layoutIsSyncRowThenStampThenCrcMsbFirst() {
        val b = FrameStamp.blocks(0x12345678L)
        assertArrayEquals(booleanArrayOf(true, false, true, false, true, false, true, false), b.copyOfRange(0, 8))
        val bits = b.copyOfRange(8, 48).joinToString("") { if (it) "1" else "0" }
        assertEquals("00010010001101000101011001111000" + "00011100", bits) // 0x12345678, CRC 0x1C
    }

    /** Draws the stamp as the GL writer does (top-left, b x b blocks), blurs it a little, reads it back. */
    private fun render(stamp: Long, width: Int, height: Int, noise: Int = 0, rnd: Random = Random(1)): (Int, Int) -> Int {
        val b = FrameStamp.blockSize(height); val blocks = FrameStamp.blocks(stamp)
        val img = IntArray(width * height) { 90 }
        for (i in blocks.indices) {
            val col = i % 8; val row = i / 8
            for (y in row * b until (row + 1) * b) for (x in col * b until (col + 1) * b) img[y * width + x] = if (blocks[i]) 235 else 16
        }
        return { x, y -> (img[y * width + x] + if (noise > 0) rnd.nextInt(-noise, noise + 1) else 0).coerceIn(0, 255) }
    }

    @Test fun roundTripsAtEverySizeTheStreamUses() {
        for ((w, h) in listOf(1920 to 960, 2656 to 1328, 1664 to 832, 1280 to 640, 832 to 416, 624 to 312))
            for (stamp in listOf(0L, 0x12345678L, 0xFFFFFFFFL, FrameStamp.valueOf(1796345239011L)))
                assertEquals("$w x $h", stamp, FrameStamp.read(render(stamp, w, h, noise = 30), h))
    }

    @Test fun noStampOrACorruptedOneReadsAsNull() {
        assertNull(FrameStamp.read({ _, _ -> 90 }, 960))
        val good = render(0x12345678L, 1920, 960)
        val b = FrameStamp.blockSize(960)
        // Flip one data block (row 3, column 2): the CRC must catch it.
        val flipped: (Int, Int) -> Int = { x, y -> if (x in 2 * b until 3 * b && y in 3 * b until 4 * b) 255 - good(x, y) else good(x, y) }
        assertNull(FrameStamp.read(flipped, 960))
        assertNull(FrameStamp.read(render(1L, 200, 100), 100)) // too small to carry a stamp
    }
}
