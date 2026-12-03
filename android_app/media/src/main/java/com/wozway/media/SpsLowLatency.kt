package com.wozway.media

import java.io.ByteArrayOutputStream

/**
 * Rewrites an H.264 SPS so a decoder may output each frame as soon as it is decoded.
 *
 * The X5 preview SPS declares `max_num_reorder_frames = 2` in its VUI bitstream restriction, so a
 * conformant decoder holds two decoded frames before output (~67 ms at 30 fps) even though the stream
 * looks like IPPP. [lowLatency] sets `max_num_reorder_frames = 0` and
 * `max_dec_frame_buffering = max(max_num_ref_frames, 1)`, adding the VUI or its bitstream restriction
 * when absent, and keeps every other bit of the SPS as it was. That is only correct while the stream
 * really outputs in decoding order; [OutputOrderCheck] verifies this per picture from slice headers.
 *
 * Pure functions (plus the small stateful [OutputOrderCheck]), unit-tested off-device.
 * Syntax and inferred values follow ITU-T H.264 7.3.2.1.1,
 * Annex E.1.1 (VUI, HRD) and E.2.1 (bitstream restriction semantics), and Table A-1 (MaxDpbMbs).
 */
object SpsLowLatency {
    /**
     * VUI bitstream restriction. Defaults are the values H.264 E.2.1 infers when the fields are absent
     * (log2_max_mv_length: 15 in current editions; older ones allowed 16, which the X5 still writes).
     */
    data class Restriction(
        val motionVectorsOverPicBoundaries: Boolean = true,
        val maxBytesPerPicDenom: Int = 2,
        val maxBitsPerMbDenom: Int = 1,
        val log2MaxMvLengthHorizontal: Int = 15,
        val log2MaxMvLengthVertical: Int = 15,
        val maxNumReorderFrames: Int,
        val maxDecFrameBuffering: Int,
    )

    /** A parsed SPS: the fields the rewrite and [OutputOrderCheck] use, plus every syntax element in [trace]. */
    class Sps internal constructor(
        val nalHeader: Int,
        val profileIdc: Int,
        val constraintFlags: Int,
        val levelIdc: Int,
        val spsId: Int,
        val separateColourPlane: Boolean,
        val log2MaxFrameNum: Int,
        val pocType: Int,
        val log2MaxPocLsb: Int,
        val maxNumRefFrames: Int,
        val widthMbs: Int,
        val frameHeightMbs: Int,
        val frameMbsOnly: Boolean,
        val vuiPresent: Boolean,
        val restriction: Restriction?,
        /** Every syntax element in bitstream order, spec name to value (like ffmpeg's trace_headers). */
        val trace: List<Pair<String, Long>>,
        internal val rbsp: ByteArray,
        /** Bit offsets in [rbsp] of vui_parameters_present_flag and bitstream_restriction_flag (-1 without VUI). */
        internal val vuiFlagBit: Int,
        internal val restrictionFlagBit: Int,
    ) {
        /** DPB capacity in frames for this level and picture size (A.3.1 item h), capped at 16. */
        val maxDpbFrames: Int get() = maxDpbFrames(profileIdc, constraintFlags, levelIdc, widthMbs * frameHeightMbs)

        /** Frames a conformant decoder may hold for reordering: the VUI value, else what E.2.1 infers. */
        val reorderFrames: Int get() = restriction?.maxNumReorderFrames ?: inferredWithoutRestriction()

        private fun inferredWithoutRestriction(): Int =
            if (profileIdc in intArrayOf(44, 86, 100, 110, 122, 244) && constraintFlags and 0x10 != 0) 0 else maxDpbFrames

        override fun toString() = "SPS id=$spsId profile=$profileIdc level=$levelIdc mbs=${widthMbs}x$frameHeightMbs " +
            "refs=$maxNumRefFrames poc=$pocType vui=$vuiPresent reorder=${restriction?.maxNumReorderFrames ?: "-"} " +
            "dfb=${restriction?.maxDecFrameBuffering ?: "-"} maxDpb=$maxDpbFrames"
    }

    /**
     * The SPS NAL (payload without start code) with no reordering declared, or [nal] itself when it
     * already declares none. With [minimiseDpb] (default) max_dec_frame_buffering also drops to the
     * reference frames (at least 1), as Moonlight does; without it, only max_num_reorder_frames changes.
     * Throws [IllegalArgumentException] for an SPS it cannot parse exactly; callers should then keep the original.
     */
    fun lowLatency(nal: ByteArray, minimiseDpb: Boolean = true): ByteArray {
        val sps = parse(nal)
        val existing = sps.restriction
        // max_dec_frame_buffering must stay >= max_num_ref_frames (E.2.1); 1 unless the stream had 0 already.
        val dfb = if (minimiseDpb) maxOf(sps.maxNumRefFrames, minOf(1, existing?.maxDecFrameBuffering ?: 1))
            else existing?.maxDecFrameBuffering ?: maxOf(sps.maxDpbFrames, sps.maxNumRefFrames)
        val target = (existing ?: Restriction(maxNumReorderFrames = 0, maxDecFrameBuffering = 0))
            .copy(maxNumReorderFrames = 0, maxDecFrameBuffering = dfb)
        return if (existing == target) nal else withRestriction(sps, target)
    }

    /** Rebuilds [sps] with [restriction]: all bits before it copied verbatim, then the restriction, then trailing bits. */
    internal fun withRestriction(sps: Sps, restriction: Restriction): ByteArray {
        val reorder = restriction.maxNumReorderFrames
        val dfb = restriction.maxDecFrameBuffering
        require(dfb in sps.maxNumRefFrames..16) { "max_dec_frame_buffering $dfb outside ${sps.maxNumRefFrames}..16" }
        require(reorder in 0..dfb) { "max_num_reorder_frames $reorder outside 0..$dfb" }
        val w = BitWriter()
        if (sps.vuiPresent) {
            w.copy(sps.rbsp, 0, sps.restrictionFlagBit)
        } else {
            w.copy(sps.rbsp, 0, sps.vuiFlagBit)
            w.u(1, 1) // vui_parameters_present_flag
            // aspect_ratio_info, overscan_info, video_signal_type, chroma_loc_info, timing_info,
            // nal_hrd_parameters, vcl_hrd_parameters and pic_struct present flags: absent, as before.
            repeat(8) { w.u(1, 0) }
        }
        w.u(1, 1) // bitstream_restriction_flag
        w.u(1, if (restriction.motionVectorsOverPicBoundaries) 1 else 0)
        w.ue(restriction.maxBytesPerPicDenom.toLong())
        w.ue(restriction.maxBitsPerMbDenom.toLong())
        w.ue(restriction.log2MaxMvLengthHorizontal.toLong())
        w.ue(restriction.log2MaxMvLengthVertical.toLong())
        w.ue(reorder.toLong())
        w.ue(dfb.toLong())
        w.trailingBits()
        return byteArrayOf(sps.nalHeader.toByte()) + escape(w.toByteArray())
    }

    /** Parses an SPS NAL (payload without start code). Rejects anything but exactly one SPS followed by trailing bits. */
    fun parse(nal: ByteArray): Sps {
        require(nal.isNotEmpty() && H264.nalType(nal) == H264.NAL_SPS) { "not an SPS NAL" }
        val rbsp = H264.unescape(nal.copyOfRange(1, nal.size))
        val r = BitReader(rbsp, trace = true)
        val profile = r.u("profile_idc", 8).toInt()
        val constraints = r.u("constraint_set_flags", 8).toInt()
        val level = r.u("level_idc", 8).toInt()
        val spsId = r.ue("seq_parameter_set_id", max = 31)
        var separateColourPlane = false
        if (profile in HIGH_PROFILES) {
            val chroma = r.ue("chroma_format_idc", max = 3)
            if (chroma == 3) separateColourPlane = r.flag("separate_colour_plane_flag")
            r.ue("bit_depth_luma_minus8", max = 6)
            r.ue("bit_depth_chroma_minus8", max = 6)
            r.flag("qpprime_y_zero_transform_bypass_flag")
            if (r.flag("seq_scaling_matrix_present_flag")) {
                for (i in 0 until if (chroma != 3) 8 else 12) {
                    if (r.flag("seq_scaling_list_present_flag[$i]")) scalingList(r, i, if (i < 6) 16 else 64)
                }
            }
        }
        val log2MaxFrameNum = r.ue("log2_max_frame_num_minus4", max = 12) + 4
        val pocType = r.ue("pic_order_cnt_type", max = 2)
        var log2MaxPocLsb = 0
        if (pocType == 0) {
            log2MaxPocLsb = r.ue("log2_max_pic_order_cnt_lsb_minus4", max = 12) + 4
        } else if (pocType == 1) {
            r.flag("delta_pic_order_always_zero_flag")
            r.se("offset_for_non_ref_pic")
            r.se("offset_for_top_to_bottom_field")
            val cycle = r.ue("num_ref_frames_in_pic_order_cnt_cycle", max = 255)
            for (i in 0 until cycle) r.se("offset_for_ref_frame[$i]")
        }
        val refs = r.ue("max_num_ref_frames", max = 16)
        r.flag("gaps_in_frame_num_value_allowed_flag")
        val widthMbs = r.ue("pic_width_in_mbs_minus1", max = 1023) + 1
        val heightMapUnits = r.ue("pic_height_in_map_units_minus1", max = 1023) + 1
        val frameMbsOnly = r.flag("frame_mbs_only_flag")
        if (!frameMbsOnly) r.flag("mb_adaptive_frame_field_flag")
        r.flag("direct_8x8_inference_flag")
        if (r.flag("frame_cropping_flag")) {
            r.ue("frame_crop_left_offset"); r.ue("frame_crop_right_offset")
            r.ue("frame_crop_top_offset"); r.ue("frame_crop_bottom_offset")
        }
        val vuiFlagBit = r.pos
        val vuiPresent = r.flag("vui_parameters_present_flag")
        var restrictionFlagBit = -1
        var restriction: Restriction? = null
        if (vuiPresent) {
            if (r.flag("aspect_ratio_info_present_flag")) {
                if (r.u("aspect_ratio_idc", 8) == 255L) { r.u("sar_width", 16); r.u("sar_height", 16) }
            }
            if (r.flag("overscan_info_present_flag")) r.flag("overscan_appropriate_flag")
            if (r.flag("video_signal_type_present_flag")) {
                r.u("video_format", 3); r.flag("video_full_range_flag")
                if (r.flag("colour_description_present_flag")) {
                    r.u("colour_primaries", 8); r.u("transfer_characteristics", 8); r.u("matrix_coefficients", 8)
                }
            }
            if (r.flag("chroma_loc_info_present_flag")) {
                r.ue("chroma_sample_loc_type_top_field", max = 5); r.ue("chroma_sample_loc_type_bottom_field", max = 5)
            }
            if (r.flag("timing_info_present_flag")) {
                r.u("num_units_in_tick", 32); r.u("time_scale", 32); r.flag("fixed_frame_rate_flag")
            }
            val nalHrd = r.flag("nal_hrd_parameters_present_flag")
            if (nalHrd) hrd(r, "nal")
            val vclHrd = r.flag("vcl_hrd_parameters_present_flag")
            if (vclHrd) hrd(r, "vcl")
            if (nalHrd || vclHrd) r.flag("low_delay_hrd_flag")
            r.flag("pic_struct_present_flag")
            restrictionFlagBit = r.pos
            if (r.flag("bitstream_restriction_flag")) {
                restriction = Restriction(
                    motionVectorsOverPicBoundaries = r.flag("motion_vectors_over_pic_boundaries_flag"),
                    maxBytesPerPicDenom = r.ue("max_bytes_per_pic_denom", max = 16),
                    maxBitsPerMbDenom = r.ue("max_bits_per_mb_denom", max = 16),
                    log2MaxMvLengthHorizontal = r.ue("log2_max_mv_length_horizontal", max = 16),
                    log2MaxMvLengthVertical = r.ue("log2_max_mv_length_vertical", max = 16),
                    maxNumReorderFrames = r.ue("max_num_reorder_frames", max = 16),
                    maxDecFrameBuffering = r.ue("max_dec_frame_buffering", max = 16),
                )
            }
        }
        require(r.pos == stopBit(rbsp)) { "SPS has ${stopBit(rbsp) - r.pos} unexpected bits before its trailing bits" }
        return Sps(
            nalHeader = nal[0].toInt() and 0xff, profileIdc = profile, constraintFlags = constraints, levelIdc = level,
            spsId = spsId, separateColourPlane = separateColourPlane, log2MaxFrameNum = log2MaxFrameNum,
            pocType = pocType, log2MaxPocLsb = log2MaxPocLsb, maxNumRefFrames = refs, widthMbs = widthMbs,
            frameHeightMbs = (if (frameMbsOnly) 1 else 2) * heightMapUnits, frameMbsOnly = frameMbsOnly,
            vuiPresent = vuiPresent, restriction = restriction, trace = r.trace!!, rbsp = rbsp,
            vuiFlagBit = vuiFlagBit, restrictionFlagBit = restrictionFlagBit,
        )
    }

    /**
     * [data] (Annex B) with each SPS NAL replaced by [transform] of it; start codes and all other NALs stay
     * byte-identical. Returns [data] itself, uncopied, when no SPS changes (every P-frame).
     */
    fun replaceSps(data: ByteArray, transform: (ByteArray) -> ByteArray): ByteArray {
        var out: ByteArrayOutputStream? = null
        var copied = 0
        for ((start, end) in nalRanges(data)) {
            if (data[start].toInt() and 0x1f != H264.NAL_SPS) continue
            val nal = data.copyOfRange(start, end)
            val replacement = transform(nal)
            if (replacement.contentEquals(nal)) continue
            val o = out ?: ByteArrayOutputStream(data.size + 16).also { out = it }
            o.write(data, copied, start - copied); o.write(replacement); copied = end
        }
        val o = out ?: return data
        o.write(data, copied, data.size - copied)
        return o.toByteArray()
    }

    /**
     * Checks that a stream outputs in decoding order, which `max_num_reorder_frames = 0` asserts: every
     * picture's POC must exceed all earlier ones since the last IDR. Feed SPS and VCL NALs in decoding
     * order (payloads without start codes); reads a few bytes of each first slice header only.
     * Limits: POC type 1, field pictures and MMCO 5 are not modelled ([unchecked], or a false alarm for MMCO 5).
     */
    class OutputOrderCheck {
        private var sps: Sps? = null
        private var prevRefMsb = 0L
        private var prevRefLsb = 0L
        private var highestPoc: Long? = null
        var pictures = 0L; private set
        /** Pictures that a decoder outputting immediately would emit too early. */
        var outOfOrder = 0L; private set
        var bPictures = 0L; private set
        var unchecked = 0L; private set

        /** Never throws: an SPS it cannot parse leaves the following pictures [unchecked]. */
        fun onSps(nal: ByteArray) {
            sps = try { parse(nal) } catch (e: IllegalArgumentException) { null }
        }

        /** Returns false when this picture would need reordering; true for other NALs and unjudgeable pictures. */
        fun onVcl(nal: ByteArray): Boolean {
            val type = H264.nalType(nal)
            if (type != H264.NAL_SLICE && type != H264.NAL_IDR) return true
            val s = sps ?: return true.also { unchecked++ }
            return try { picture(s, nal, type) } catch (e: IllegalArgumentException) { unchecked++; true }
        }

        private fun picture(s: Sps, nal: ByteArray, type: Int): Boolean {
            val r = BitReader(H264.unescape(nal.copyOfRange(1, minOf(nal.size, 64))), trace = false)
            if (r.ue("first_mb_in_slice") != 0L) return true // later slices of a picture already counted
            pictures++
            if (r.ue("slice_type", max = 9) % 5 == 1) bPictures++
            r.ue("pic_parameter_set_id", max = 255)
            if (s.separateColourPlane) r.u("colour_plane_id", 2)
            r.u("frame_num", s.log2MaxFrameNum)
            if (!s.frameMbsOnly && r.flag("field_pic_flag")) { unchecked++; return true }
            if (type == H264.NAL_IDR) {
                r.ue("idr_pic_id", max = 65535)
                prevRefMsb = 0; prevRefLsb = 0; highestPoc = null
            }
            when (s.pocType) {
                2 -> return true // POC follows frame_num: output order is decoding order by construction
                1 -> { unchecked++; return true }
            }
            val lsb = r.u("pic_order_cnt_lsb", s.log2MaxPocLsb)
            val maxLsb = 1L shl s.log2MaxPocLsb
            val msb = when { // 8.2.1.1
                lsb < prevRefLsb && prevRefLsb - lsb >= maxLsb / 2 -> prevRefMsb + maxLsb
                lsb > prevRefLsb && lsb - prevRefLsb > maxLsb / 2 -> prevRefMsb - maxLsb
                else -> prevRefMsb
            }
            if (nal[0].toInt() and 0x60 != 0) { prevRefMsb = msb; prevRefLsb = lsb } // nal_ref_idc != 0
            val poc = msb + lsb
            val inOrder = highestPoc.let { it == null || poc > it }
            if (!inOrder) outOfOrder++
            highestPoc = maxOf(highestPoc ?: poc, poc)
            return inOrder
        }
    }

    /** Inserts emulation-prevention bytes so no 00 00 0x (x <= 3) appears (7.4.1). */
    fun escape(rbsp: ByteArray): ByteArray {
        val out = ByteArrayOutputStream(rbsp.size + rbsp.size / 64 + 2)
        var zeros = 0
        for (b in rbsp) {
            if (zeros >= 2 && (b.toInt() and 0xff) <= 3) { out.write(3); zeros = 0 }
            out.write(b.toInt())
            zeros = if (b == 0.toByte()) zeros + 1 else 0
        }
        if (zeros > 0) out.write(3) // a NAL must not end in 00 (only possible with cabac_zero_words)
        return out.toByteArray()
    }

    /** Table A-1 MaxDpbMbs over the frame size in macroblocks, capped at 16 frames (A.3.1 item h). */
    fun maxDpbFrames(profileIdc: Int, constraintFlags: Int, levelIdc: Int, frameMbs: Int): Int {
        val level1b = levelIdc == 9 || (levelIdc == 11 && constraintFlags and 0x10 != 0 && profileIdc in intArrayOf(66, 77, 88))
        val maxDpbMbs = when {
            level1b -> 396
            else -> when (levelIdc) {
                10 -> 396; 11 -> 900; 12, 13, 20 -> 2376; 21 -> 4752; 22, 30 -> 8100; 31 -> 18000; 32 -> 20480
                40, 41 -> 32768; 42 -> 34816; 50 -> 110400; 51, 52 -> 184320; 60, 61, 62 -> 696320
                else -> return 16
            }
        }
        return minOf(maxDpbMbs / frameMbs, 16)
    }

    private val HIGH_PROFILES = intArrayOf(100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135)

    private fun scalingList(r: BitReader, index: Int, size: Int) {
        var last = 8; var next = 8
        for (j in 0 until size) {
            if (next != 0) {
                val delta = r.se("delta_scale[$index][$j]")
                require(delta in -128..127) { "delta_scale out of range" }
                next = (last + delta.toInt() + 256) % 256
            }
            last = if (next == 0) last else next
        }
    }

    private fun hrd(r: BitReader, p: String) {
        val count = r.ue("$p.cpb_cnt_minus1", max = 31) + 1
        r.u("$p.bit_rate_scale", 4); r.u("$p.cpb_size_scale", 4)
        for (i in 0 until count) {
            r.ue("$p.bit_rate_value_minus1[$i]"); r.ue("$p.cpb_size_value_minus1[$i]"); r.flag("$p.cbr_flag[$i]")
        }
        r.u("$p.initial_cpb_removal_delay_length_minus1", 5); r.u("$p.cpb_removal_delay_length_minus1", 5)
        r.u("$p.dpb_output_delay_length_minus1", 5); r.u("$p.time_offset_length", 5)
    }

    /** Bit offset of rbsp_stop_one_bit: the last set bit, ignoring trailing zero bytes. */
    private fun stopBit(rbsp: ByteArray): Int {
        var i = rbsp.size - 1
        while (i >= 0 && rbsp[i] == 0.toByte()) i--
        require(i >= 0) { "SPS has no rbsp_stop_one_bit" }
        return i * 8 + 7 - Integer.numberOfTrailingZeros(rbsp[i].toInt() and 0xff)
    }

    /** Payload ranges [start, end) of the NALs in an Annex B buffer (3- or 4-byte start codes). */
    private fun nalRanges(data: ByteArray): List<Pair<Int, Int>> {
        val starts = ArrayList<Int>()
        val codeStarts = ArrayList<Int>()
        var i = 0
        while (i + 3 <= data.size) {
            if (data[i] == 0.toByte() && data[i + 1] == 0.toByte() && data[i + 2] == 1.toByte()) {
                codeStarts.add(if (i > 0 && data[i - 1] == 0.toByte()) i - 1 else i); starts.add(i + 3); i += 3
            } else i++
        }
        return starts.indices.mapNotNull { n ->
            val end = if (n + 1 < starts.size) codeStarts[n + 1] else data.size
            if (end > starts[n]) starts[n] to end else null
        }
    }

    /** MSB-first bit reader over an RBSP, optionally recording each syntax element. */
    internal class BitReader(private val data: ByteArray, trace: Boolean) {
        var pos = 0; private set
        val trace: MutableList<Pair<String, Long>>? = if (trace) ArrayList() else null

        private fun bit(): Int {
            require(pos < data.size * 8) { "truncated H.264 header" }
            return (data[pos ushr 3].toInt() shr (7 - (pos and 7)) and 1).also { pos++ }
        }

        private fun bits(n: Int): Long { var v = 0L; repeat(n) { v = (v shl 1) or bit().toLong() }; return v }

        private fun ueRaw(): Long {
            var zeros = 0
            while (bit() == 0) { zeros++; require(zeros < 32) { "exp-Golomb code too long" } }
            return (1L shl zeros) - 1 + bits(zeros)
        }

        private fun record(name: String, v: Long) = v.also { trace?.add(name to it) }

        fun u(name: String, n: Int): Long = record(name, bits(n))
        fun flag(name: String): Boolean = u(name, 1) == 1L
        fun ue(name: String): Long = record(name, ueRaw())
        fun ue(name: String, max: Int): Int = ue(name).also { require(it <= max) { "$name $it > $max" } }.toInt()
        fun se(name: String): Long { val k = ueRaw(); return record(name, if (k % 2 == 1L) (k + 1) / 2 else -(k / 2)) }
    }

    /** MSB-first bit writer producing an RBSP. */
    internal class BitWriter {
        private val out = ByteArrayOutputStream()
        private var current = 0
        private var count = 0

        fun bit(b: Int) {
            current = (current shl 1) or (b and 1); count++
            if (count == 8) { out.write(current); current = 0; count = 0 }
        }

        fun u(n: Int, value: Long) { for (i in n - 1 downTo 0) bit((value ushr i).toInt() and 1) }

        fun ue(value: Long) {
            require(value in 0..0xFFFFFFFEL) { "ue($value) out of range" }
            val v = value + 1
            val length = 64 - java.lang.Long.numberOfLeadingZeros(v)
            u(length - 1, 0); u(length, v)
        }

        fun se(value: Long) = ue(if (value > 0) 2 * value - 1 else -2 * value)

        /** Copies bits [from, to) of [src] verbatim. */
        fun copy(src: ByteArray, from: Int, to: Int) {
            for (p in from until to) bit(src[p ushr 3].toInt() shr (7 - (p and 7)))
        }

        fun trailingBits() { bit(1); while (count != 0) bit(0) }

        fun toByteArray(): ByteArray { check(count == 0) { "RBSP not byte-aligned" }; return out.toByteArray() }
    }
}
