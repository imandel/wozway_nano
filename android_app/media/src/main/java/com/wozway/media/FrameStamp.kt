package com.wozway.media

import kotlin.math.max
import kotlin.math.roundToInt

/**
 * The in-picture frame ID (docs/frame-stamp.md, v1): an 8 x 6 grid of b x b grey blocks in the top-left corner of the
 * packed frame, outside both lens circles. Row 0 is a sync pattern (white, black, ...); rows 1-5 carry 40 bits, MSB
 * first: the 32-bit stamp (phone wall-clock ms mod 2^32 when the camera frame arrived) and its CRC-8/SMBUS.
 * Pure, so the layout is testable; the GL writer is [FrameStamper].
 */
object FrameStamp {
    const val COLUMNS = 8
    const val ROWS = 6

    /** Block size in pixels for a frame of this height (spec: max(4, round(H / 60))). */
    fun blockSize(height: Int): Int = max(4, (height / 60.0).roundToInt())

    /** CRC-8/SMBUS (poly 0x07, init 0, no reflection, no final XOR). */
    fun crc8(bytes: ByteArray): Int {
        var c = 0
        for (b in bytes) {
            c = c xor (b.toInt() and 0xff)
            repeat(8) { c = if (c and 0x80 != 0) ((c shl 1) xor 0x07) and 0xff else (c shl 1) and 0xff }
        }
        return c
    }

    private fun bigEndian(stamp: Long) = ByteArray(4) { i -> ((stamp ushr (24 - 8 * i)) and 0xff).toByte() }

    /** The 48 blocks, row-major (true = white): sync row, then stamp bits and CRC bits, MSB first. */
    fun blocks(stamp: Long): BooleanArray {
        val value = stamp and 0xffffffffL
        val crc = crc8(bigEndian(value)).toLong()
        val payload = (value shl 8) or crc // 40 bits
        return BooleanArray(COLUMNS * ROWS) { i ->
            if (i < COLUMNS) i % 2 == 0 else ((payload ushr (39 - (i - COLUMNS))) and 1L) == 1L
        }
    }

    /** The stamp for a wall-clock time in ms. */
    fun valueOf(wallMs: Long): Long = wallMs and 0xffffffffL

    /**
     * Reference reader for a grey image (row-major, 0-255), as the spec describes; null on any doubt.
     * Used by tests to check the writer's layout; the production readers live in Python and JS.
     */
    fun read(grey: (x: Int, y: Int) -> Int, height: Int): Long? {
        val b = blockSize(height)
        if (height < 240) return null
        fun cell(col: Int, row: Int): Double {
            val x0 = col * b + b / 4; val y0 = row * b + b / 4; val n = max(1, b / 2)
            var sum = 0.0
            for (y in y0 until y0 + n) for (x in x0 until x0 + n) sum += grey(x, y)
            return sum / (n * n)
        }
        val whites = (0 until COLUMNS step 2).map { cell(it, 0) }
        val blacks = (1 until COLUMNS step 2).map { cell(it, 0) }
        val threshold = (whites.average() + blacks.average()) / 2
        if (whites.average() - blacks.average() < 40 || whites.any { it <= threshold } || blacks.any { it >= threshold }) return null
        var payload = 0L
        for (i in 0 until 40) payload = (payload shl 1) or (if (cell(i % COLUMNS, 1 + i / COLUMNS) > threshold) 1L else 0L)
        val value = payload ushr 8
        return value.takeIf { crc8(bigEndian(it)).toLong() == (payload and 0xff) }
    }
}
