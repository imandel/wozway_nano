package com.wozway.media

/** Annex B helpers and a minimal SPS parser. Pure functions, unit-tested off-device. */
object H264 {
    const val NAL_SLICE = 1
    const val NAL_IDR = 5
    const val NAL_SPS = 7
    const val NAL_PPS = 8

    fun nalType(nal: ByteArray): Int = nal[0].toInt() and 0x1f

    fun annex(nal: ByteArray): ByteArray = byteArrayOf(0, 0, 0, 1) + nal

    /** Splits an Annex B buffer into NAL payloads (start codes removed). */
    fun splitNals(data: ByteArray): List<ByteArray> {
        val starts = ArrayList<Pair<Int, Int>>()
        var i = 0
        while (i + 3 <= data.size) {
            if (data[i] == 0.toByte() && data[i + 1] == 0.toByte() && data[i + 2] == 1.toByte()) { starts.add(i to 3); i += 3 }
            else if (i + 4 <= data.size && data[i] == 0.toByte() && data[i + 1] == 0.toByte() && data[i + 2] == 0.toByte() && data[i + 3] == 1.toByte()) { starts.add(i to 4); i += 4 }
            else i++
        }
        return starts.mapIndexedNotNull { n, (start, len) ->
            val end = if (n + 1 < starts.size) starts[n + 1].first else data.size
            if (end > start + len) data.copyOfRange(start + len, end) else null
        }
    }

    data class Sps(val profileIdc: Int, val constraintFlags: Int, val levelIdc: Int, val width: Int, val height: Int)

    /** Parses profile/level and cropped picture size from an SPS NAL (payload without start code). */
    fun parseSps(nal: ByteArray): Sps {
        require(nalType(nal) == NAL_SPS) { "not an SPS" }
        val r = BitReader(unescape(nal.copyOfRange(1, nal.size)))
        val profile = r.bits(8); val constraints = r.bits(8); val level = r.bits(8)
        r.ue() // seq_parameter_set_id
        var chromaFormatIdc = 1
        var separateColourPlane = false
        if (profile in intArrayOf(100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135)) {
            chromaFormatIdc = r.ue()
            require(chromaFormatIdc in 0..3) { "Invalid chroma format" }
            if (chromaFormatIdc == 3) separateColourPlane = r.bits(1) == 1
            r.ue(); r.ue(); r.bits(1)
            if (r.bits(1) == 1) for (i in 0 until (if (chromaFormatIdc != 3) 8 else 12)) if (r.bits(1) == 1) skipScalingList(r, if (i < 6) 16 else 64)
        }
        r.ue() // log2_max_frame_num_minus4
        val pocType = r.ue()
        if (pocType == 0) r.ue() else if (pocType == 1) { r.bits(1); r.se(); r.se(); for (i in 0 until r.ue()) r.se() }
        r.ue(); r.bits(1)
        val widthMbs = r.ue() + 1
        val heightMapUnits = r.ue() + 1
        val frameMbsOnly = r.bits(1)
        if (frameMbsOnly == 0) r.bits(1)
        r.bits(1)
        var cropL = 0; var cropR = 0; var cropT = 0; var cropB = 0
        if (r.bits(1) == 1) { cropL = r.ue(); cropR = r.ue(); cropT = r.ue(); cropB = r.ue() }
        val (subW, subH) = when (if (separateColourPlane) 0 else chromaFormatIdc) { 0 -> 1 to 1; 1 -> 2 to 2; 2 -> 2 to 1; else -> 1 to 1 }
        val cropUnitY = subH * (2 - frameMbsOnly)
        val width = widthMbs * 16 - (cropL + cropR) * subW
        val height = (2 - frameMbsOnly) * heightMapUnits * 16 - (cropT + cropB) * cropUnitY
        require(width > 0 && height > 0) { "Invalid SPS dimensions" }
        return Sps(profile, constraints, level, width, height)
    }

    private fun skipScalingList(r: BitReader, size: Int) {
        var last = 8; var next = 8
        for (j in 0 until size) { if (next != 0) { next = (last + r.se() + 256) % 256 }; last = if (next == 0) last else next }
    }

    /** Removes emulation-prevention bytes (00 00 03 -> 00 00). */
    fun unescape(data: ByteArray): ByteArray {
        val out = ArrayList<Byte>(data.size)
        var zeros = 0
        for (b in data) {
            if (zeros >= 2 && b == 3.toByte()) { zeros = 0; continue }
            out.add(b); zeros = if (b == 0.toByte()) zeros + 1 else 0
        }
        return out.toByteArray()
    }

    class BitReader(private val data: ByteArray) {
        private var pos = 0
        fun bits(n: Int): Int { var v = 0; repeat(n) { v = (v shl 1) or bit() }; return v }
        private fun bit(): Int {
            require(pos ushr 3 < data.size) { "Truncated SPS" }
            val b = (data[pos ushr 3].toInt() shr (7 - (pos and 7))) and 1; pos++; return b
        }
        fun ue(): Int { var zeros = 0; while (bit() == 0) { zeros++; require(zeros < 32) }; return ((1 shl zeros) - 1) + bits(zeros) }
        fun se(): Int { val k = ue(); return if (k % 2 == 1) (k + 1) / 2 else -(k / 2) }
    }
}
