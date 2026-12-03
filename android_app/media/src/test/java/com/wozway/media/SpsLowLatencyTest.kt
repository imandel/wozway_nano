package com.wozway.media

import com.wozway.media.SpsLowLatency.BitReader
import com.wozway.media.SpsLowLatency.BitWriter
import com.wozway.media.SpsLowLatency.Restriction
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

class SpsLowLatencyTest {
    private fun hex(s: String) = s.replace(" ", "").chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }

    // Real SPS (NAL payloads without start code).
    /** X5 live preview, logged by CameraVideoCapturer 2026-12-03 (same bytes as captured 2026-09-15). */
    private val x5 = hex("27640032ac1b1a802980a7b016e020202800001f480007530743000f4200000405f7d77971a18007a10000030202fbebbcb87c22106e")
    /** macOS VideoToolbox, High, no VUI at all. */
    private val videoToolbox = hex("2764001eac5680a02990")
    /** The VideoToolbox SPS after ffmpeg h264_metadata added SAR and video_format: VUI without bitstream restriction. */
    private val vuiWithoutRestriction = hex("2764001eac5680a029b0e68040")
    /** x264 High, IPPP, NAL HRD + pic_struct, POC type 2. */
    private val x264Hrd = hex("67640032acb405014d8088000003000800000301e3140007a12000f425349007c60ca8")
    /** x264 High, 3 B-frames (reorder 2, dfb 4, 4 refs). */
    private val x264BFrames = hex("6764001eacd940a029b0110000030001000003003c0f162d96")
    /** x264 High, interlaced (frame_mbs_only_flag 0, MBAFF). */
    private val x264Interlaced = hex("6764001eacd940a0536022000003000200000300783e28532c")
    /** x264 Constrained Baseline 640x360 (cropping), already reorder 0. */
    private val x264Baseline = hex("6742c01ed900a02ff970110000030001000003003c0f162e48")
    /** The Pixel 9a's own c2.exynos.h264.encoder (Baseline, WebRTC), already reorder 0. */
    private val exynosEncoder = hex("6742001fda013813e9a80808083c50aa80")
    private val realVectors = listOf(x5, videoToolbox, vuiWithoutRestriction, x264Hrd, x264BFrames, x264Interlaced, x264Baseline, exynosEncoder)

    // --- bit reader/writer, exp-Golomb, emulation prevention ---

    @Test fun expGolombRoundTrips() {
        val unsigned = (0L..300L) + listOf(1023L, 65535L, 65536L, 0x7FFFFFFFL, 0xFFFFFFFEL)
        val signed = (-300L..300L) + listOf(-0x7FFFFFFFL, 0x7FFFFFFFL)
        val w = BitWriter()
        unsigned.forEach { w.ue(it) }; signed.forEach { w.se(it) }; w.u(13, 0x1abc); w.trailingBits()
        val r = BitReader(w.toByteArray(), trace = false)
        unsigned.forEach { assertEquals(it, r.ue("x")) }
        signed.forEach { assertEquals(it, r.se("x")) }
        assertEquals(0x1abcL, r.u("x", 13))
    }

    @Test fun expGolombUsesTheSpecCodewords() {
        val w = BitWriter()
        w.ue(0); w.ue(1); w.ue(2); w.ue(3); w.se(1); w.se(-1) // 1 010 011 00100 010 011
        w.trailingBits()
        assertEquals("1010011001000100111000", w.toByteArray().joinToString("") { (it.toInt() and 0xff).toString(2).padStart(8, '0') }.take(22))
    }

    @Test fun escapeInsertsEmulationPreventionBytes() {
        assertArrayEquals(hex("00 00 03 00 00 03 00 01 00 00 03 02 00 00 03 03 00 00 04"), SpsLowLatency.escape(hex("00 00 00 00 00 01 00 00 02 00 00 03 00 00 04")))
        assertArrayEquals(hex("01 00 00 03"), SpsLowLatency.escape(hex("01 00 00"))) // never end on 00
        val random = Random(7)
        repeat(500) {
            val rbsp = ByteArray(random.nextInt(1, 64)) { if (random.nextInt(3) == 0) random.nextInt(256).toByte() else 0 }
            if (rbsp.last() == 0.toByte()) rbsp[rbsp.size - 1] = 0x80.toByte()
            assertArrayEquals(rbsp, H264.unescape(SpsLowLatency.escape(rbsp)))
        }
    }

    @Test fun escapingTheUnescapedRealSpsReproducesIt() {
        for (sps in realVectors) {
            val payload = sps.copyOfRange(1, sps.size)
            assertArrayEquals(payload, SpsLowLatency.escape(H264.unescape(payload)))
        }
    }

    // --- the real X5 SPS ---

    @Test fun parsesTheX5Sps() {
        val sps = SpsLowLatency.parse(x5)
        assertEquals(100, sps.profileIdc); assertEquals(50, sps.levelIdc); assertEquals(1, sps.maxNumRefFrames)
        assertEquals(0, sps.pocType); assertEquals(16, sps.log2MaxPocLsb); assertEquals(16, sps.log2MaxFrameNum)
        assertEquals(166, sps.widthMbs); assertEquals(83, sps.frameHeightMbs)
        assertEquals(Restriction(true, 0, 0, 16, 15, maxNumReorderFrames = 2, maxDecFrameBuffering = 2), sps.restriction)
        assertEquals(2, sps.reorderFrames)
        assertEquals(8, sps.maxDpbFrames) // 110400 / (166 * 83)
        val trace = sps.trace.toMap()
        assertEquals(1L, trace["nal_hrd_parameters_present_flag"]); assertEquals(1L, trace["vcl_hrd_parameters_present_flag"])
        assertEquals(1L, trace["pic_struct_present_flag"]); assertEquals(5L, trace["nal.dpb_output_delay_length_minus1"])
        assertEquals(1001L, trace["num_units_in_tick"]); assertEquals(60000L, trace["time_scale"])
    }

    @Test fun x5BecomesReorderZeroAndOnlyThoseFieldsChange() {
        val rewritten = SpsLowLatency.lowLatency(x5)
        // Checked independently with ffmpeg's trace_headers: identical to the original except these two fields.
        assertEquals("27640032ac1b1a802980a7b016e020202800001f480007530743000f4200000405f7d77971a18007a10000030202fbebbcb87c2210a8", rewritten.hex())
        val before = SpsLowLatency.parse(x5).trace
        val after = SpsLowLatency.parse(rewritten).trace
        assertEquals(before.dropLast(2), after.dropLast(2))
        assertEquals(listOf("max_num_reorder_frames" to 0L, "max_dec_frame_buffering" to 1L), after.takeLast(2))
        assertEquals(x5.size, rewritten.size)
        assertEquals(0, SpsLowLatency.parse(rewritten).reorderFrames)
        // The existing dimension parser still reads it.
        assertEquals(2656, H264.parseSps(rewritten).width); assertEquals(1328, H264.parseSps(rewritten).height)
    }

    @Test fun rebuildingWithTheSameRestrictionIsBitExact() {
        for (nal in realVectors) {
            val sps = SpsLowLatency.parse(nal)
            val restriction = sps.restriction ?: continue
            assertEquals(nal.hex(), SpsLowLatency.withRestriction(sps, restriction).hex())
        }
    }

    // --- VUI absent / present without restriction / HRD ---

    @Test fun addsAVuiWhenThereIsNone() {
        val before = SpsLowLatency.parse(videoToolbox)
        assertFalse(before.vuiPresent); assertNull(before.restriction)
        assertEquals(10, before.reorderFrames) // inferred MaxDpbFrames: 8100 / (40 * 20) at level 3.0
        val after = SpsLowLatency.parse(SpsLowLatency.lowLatency(videoToolbox))
        assertTrue(after.vuiPresent)
        assertEquals(Restriction(maxNumReorderFrames = 0, maxDecFrameBuffering = 1), after.restriction)
        val cut = before.trace.indexOfFirst { it.first == "vui_parameters_present_flag" }
        assertEquals(before.trace.take(cut), after.trace.take(cut))
        val flags = listOf("aspect_ratio_info_present_flag", "overscan_info_present_flag", "video_signal_type_present_flag",
            "chroma_loc_info_present_flag", "timing_info_present_flag", "nal_hrd_parameters_present_flag",
            "vcl_hrd_parameters_present_flag", "pic_struct_present_flag")
        assertEquals(listOf("vui_parameters_present_flag" to 1L) + flags.map { it to 0L } + ("bitstream_restriction_flag" to 1L),
            after.trace.subList(cut, cut + 10))
    }

    @Test fun addsTheRestrictionToAVuiWithout() {
        val before = SpsLowLatency.parse(vuiWithoutRestriction)
        assertTrue(before.vuiPresent); assertNull(before.restriction)
        val after = SpsLowLatency.parse(SpsLowLatency.lowLatency(vuiWithoutRestriction))
        val cut = before.trace.size - 1 // bitstream_restriction_flag = 0 was the last element
        assertEquals("bitstream_restriction_flag" to 0L, before.trace.last())
        assertEquals(before.trace.take(cut), after.trace.take(cut))
        assertEquals(Restriction(maxNumReorderFrames = 0, maxDecFrameBuffering = 1), after.restriction)
        assertEquals(14L, after.trace.toMap()["aspect_ratio_idc"])
    }

    @Test fun hrdParametersSurviveUnchanged() {
        for (nal in listOf(x5, x264Hrd, spsFromSpec(vui = Vui(vclHrd = Hrd(3), lowDelay = true, picStruct = true)))) {
            val before = SpsLowLatency.parse(nal).trace.filter { it.first.startsWith("nal.") || it.first.startsWith("vcl.") || it.first == "low_delay_hrd_flag" }
            val after = SpsLowLatency.parse(SpsLowLatency.lowLatency(nal)).trace.filter { it.first.startsWith("nal.") || it.first.startsWith("vcl.") || it.first == "low_delay_hrd_flag" }
            assertTrue(before.isNotEmpty())
            assertEquals(before, after)
        }
    }

    @Test fun alreadyLowLatencySpsIsReturnedAsIs() {
        assertSame(x264Baseline, SpsLowLatency.lowLatency(x264Baseline)) // reorder 0, dfb 3 = refs 3
        assertSame(exynosEncoder, SpsLowLatency.lowLatency(exynosEncoder))
        val once = SpsLowLatency.lowLatency(x5)
        assertSame(once, SpsLowLatency.lowLatency(once))
    }

    @Test fun decFrameBufferingNeverDropsBelowReferenceFrames() {
        val after = SpsLowLatency.parse(SpsLowLatency.lowLatency(x264BFrames))
        assertEquals(4, after.maxNumRefFrames)
        assertEquals(0, after.restriction!!.maxNumReorderFrames); assertEquals(4, after.restriction!!.maxDecFrameBuffering)
        val intraOnly = spsFromSpec(refs = 0, vui = null)
        assertEquals(1, SpsLowLatency.parse(SpsLowLatency.lowLatency(intraOnly)).restriction!!.maxDecFrameBuffering)
    }

    @Test fun conservativeVariantOnlyDropsReordering() {
        val x5Kept = SpsLowLatency.parse(SpsLowLatency.lowLatency(x5, minimiseDpb = false))
        assertEquals(0, x5Kept.restriction!!.maxNumReorderFrames); assertEquals(2, x5Kept.restriction!!.maxDecFrameBuffering)
        val vtKept = SpsLowLatency.parse(SpsLowLatency.lowLatency(videoToolbox, minimiseDpb = false))
        assertEquals(0, vtKept.restriction!!.maxNumReorderFrames); assertEquals(10, vtKept.restriction!!.maxDecFrameBuffering) // inferred MaxDpbFrames
        assertSame(x264Baseline, SpsLowLatency.lowLatency(x264Baseline, minimiseDpb = false))
    }

    @Test fun invalidRestrictionsAreRefused() {
        val sps = SpsLowLatency.parse(x264BFrames)
        assertThrows { SpsLowLatency.withRestriction(sps, Restriction(maxNumReorderFrames = 0, maxDecFrameBuffering = 3)) } // < refs
        assertThrows { SpsLowLatency.withRestriction(sps, Restriction(maxNumReorderFrames = 5, maxDecFrameBuffering = 4)) } // reorder > dfb
    }

    @Test fun everyRealVectorRoundTrips() {
        for (nal in realVectors) assertRoundTrip(nal)
    }

    // --- SPS built from the spec syntax (7.3.2.1.1, E.1.1) ---

    @Test fun spsBuiltFromTheSpecParsesAndRoundTrips() {
        val cases = listOf(
            spsFromSpec(),
            spsFromSpec(vui = null),
            spsFromSpec(profile = 66, level = 31, vui = Vui()),
            spsFromSpec(scaling = listOf(null, IntArray(16) { -8 }, IntArray(16) { if (it < 15) 1 else -7 }, null, null, null, IntArray(64) { 0 }, null)),
            spsFromSpec(profile = 244, chroma = 3, separatePlane = true, scaling = List(12) { if (it % 2 == 0) IntArray(if (it < 6) 16 else 64) { 2 } else null }),
            spsFromSpec(pocType = 1, pocCycle = intArrayOf(2, -3, 4)),
            spsFromSpec(pocType = 2, refs = 3),
            spsFromSpec(frameMbsOnly = false, crop = intArrayOf(0, 8, 0, 4)),
            spsFromSpec(vui = Vui(sar = 255 to (4 to 3), overscan = true, signal = true, chromaLoc = 1 to 2, timing = Triple(1L, 60L, true))),
            spsFromSpec(vui = Vui(nalHrd = Hrd(1), vclHrd = Hrd(2), picStruct = true, restriction = Restriction(false, 3, 2, 11, 9, 3, 4)), refs = 4),
            spsFromSpec(level = 9, vui = Vui(restriction = Restriction(maxNumReorderFrames = 0, maxDecFrameBuffering = 2)), refs = 2),
        )
        for (nal in cases) assertRoundTrip(nal)
    }

    @Test fun parsedFieldsMatchTheBuilder() {
        val sps = SpsLowLatency.parse(spsFromSpec(profile = 244, chroma = 3, separatePlane = true, pocType = 1, pocCycle = intArrayOf(5),
            refs = 3, frameMbsOnly = false, widthMbs = 80, heightMapUnits = 23, spsId = 4, level = 41))
        assertEquals(244, sps.profileIdc); assertEquals(4, sps.spsId); assertTrue(sps.separateColourPlane)
        assertEquals(1, sps.pocType); assertEquals(3, sps.maxNumRefFrames)
        assertEquals(80, sps.widthMbs); assertEquals(46, sps.frameHeightMbs); assertFalse(sps.frameMbsOnly)
        assertEquals(8, sps.maxDpbFrames) // 32768 / 3680
    }

    @Test fun timingInfoForcesEmulationPreventionAndSurvives() {
        val nal = spsFromSpec(vui = Vui(timing = Triple(1L, 0x100L, false)))
        assertTrue(nal.hex().contains("000003")) // u(32) 1 = 00 00 00 01
        assertRoundTrip(nal)
        assertEquals(1L, SpsLowLatency.parse(SpsLowLatency.lowLatency(nal)).trace.toMap()["num_units_in_tick"])
    }

    @Test fun malformedSpsIsRejected() {
        assertThrows { SpsLowLatency.parse(hex("68ee38b0")) } // a PPS
        assertThrows { SpsLowLatency.parse(x5.copyOf(30)) } // truncated
        // One extra bit between the VUI and the trailing bits: refuse rather than guess.
        val sps = SpsLowLatency.parse(x5)
        val w = BitWriter(); w.copy(sps.rbsp, 0, 414); w.bit(1); w.trailingBits()
        assertThrows { SpsLowLatency.parse(byteArrayOf(0x27) + SpsLowLatency.escape(w.toByteArray())) }
        // Trailing zero bytes (Annex B trailing_zero_8bits) are fine.
        assertEquals(SpsLowLatency.parse(x5).trace, SpsLowLatency.parse(x5 + byteArrayOf(0, 0)).trace)
    }

    @Test fun dpbSizeFollowsLevelAndPictureSize() {
        assertEquals(15, SpsLowLatency.maxDpbFrames(100, 0, 50, 120 * 60)) // 1920x960 at 5.0
        assertEquals(16, SpsLowLatency.maxDpbFrames(100, 0, 50, 104 * 52)) // 1664x832 at 5.0
        assertEquals(4, SpsLowLatency.maxDpbFrames(100, 0, 40, 120 * 68)) // 1080p at 4.0
        assertEquals(1, SpsLowLatency.maxDpbFrames(66, 0x10, 11, 396)) // level 1b
        assertEquals(2, SpsLowLatency.maxDpbFrames(66, 0x00, 11, 396)) // level 1.1
        assertEquals(16, SpsLowLatency.maxDpbFrames(100, 0, 62, 100))
    }

    // --- in-band replacement in Annex B access units ---

    @Test fun replaceSpsSwapsOnlyTheSps() {
        val pps = hex("28ee38b0"); val sei = hex("0605ffee"); val idr = hex("25b8201fd4d44641")
        val au = hex("00000001") + sei + hex("000001") + x5 + hex("00000001") + pps + hex("000001") + idr
        val out = SpsLowLatency.replaceSps(au) { SpsLowLatency.lowLatency(it) }
        val expected = hex("00000001") + sei + hex("000001") + SpsLowLatency.lowLatency(x5) + hex("00000001") + pps + hex("000001") + idr
        assertEquals(expected.hex(), out.hex())
        assertEquals(listOf(6, 7, 8, 5), H264.splitNals(out).map { H264.nalType(it) })
        val pFrame = hex("00000001") + hex("21e1045fbcde2a1f")
        assertSame(pFrame, SpsLowLatency.replaceSps(pFrame) { SpsLowLatency.lowLatency(it) })
        val already = hex("00000001") + SpsLowLatency.lowLatency(x5) + hex("00000001") + idr
        assertSame(already, SpsLowLatency.replaceSps(already) { SpsLowLatency.lowLatency(it) })
    }

    // --- output-order check from slice headers ---

    @Test fun ipppStreamIsInOutputOrder() {
        // macOS VideoToolbox, POC type 0, first 8 bytes of each slice NAL: IDR P*11 IDR P*11 IDR P.
        val check = SpsLowLatency.OutputOrderCheck().apply { onSps(videoToolbox) }
        val slices = "25b8201fd4d44641 21e1045fbcde2a1f 21e2084bffb8c628 21e30c4fffdb4500 21e41044ffd6b980 21e51444ff091364 21e61844ff0e0b46 21e71c45ff55d6b0 21e82045ff6c1502 21e92445ffb7bc2a 21ea2845ffb7bc2a 21eb2c45ffa007ea 25b81000ff76ec0d 21e10445ff56d258 21e20845ff8d8121 21e30c45ff9172c1 21e41045ff953935 21e51445ffb7bc2a 21e61845ff90de95 21e71c45ff953935 21e82045ff8d7d61 21e92445ff916de2 21ea2845ff8d8121 21eb2c45ff8d96b9 25b82003ff76ec0d 21e10445ff56d258"
        slices.split(" ").forEach { assertTrue(check.onVcl(hex(it))) }
        assertEquals(26L, check.pictures); assertEquals(0L, check.outOfOrder); assertEquals(0L, check.bPictures); assertEquals(0L, check.unchecked)
    }

    @Test fun bFramesAreDetected() {
        // x264 --bframes 3 --b-pyramid: decode order I0 P6 B2 B4 P12 ... (POC lsb from ffmpeg trace_headers), then IDR P.
        val check = SpsLowLatency.OutputOrderCheck().apply { onSps(x264BFrames) }
        val slices = "658884017fd4576d 419a236c49ffbaf6 419e417885bff110 019e626a42dff049 419a6649a8416899 419e8445112c29ff 019ea56a42dfbc5d 419aa949a8416c99 419ec745152c29ff 019ee86a42dfbc5d 419aed49a8416c99 419f0b45152c25ff 019f2a7442dfb46a 019f2c6a42dfb69c 419b3049a8416c99 419f4e45152c29ff 019f6f6a42dfb6b4 419b7349a8416c99 419f9145152c29ff 019fb26a42dfb6af 419bb649a8416c99 419fd445152c29ff 019ff56a42dfb6ba 419bf949a8416c99 419e1745152c29ff 019e386a42dfb6b4 419a3c49a8416c99 419e5a45152c29ff 019e7b6a42dfb6b4 419a7d49a8416c99 658882002f635373 419a246c49ff20ef"
        val results = slices.split(" ").map { check.onVcl(hex(it)) }
        assertEquals(listOf(true, true, false, false, true), results.take(5))
        assertEquals(32L, check.pictures); assertEquals(19L, check.bPictures); assertEquals(19L, check.outOfOrder)
        assertTrue(results.takeLast(2).all { it }) // the IDR resets the check
    }

    @Test fun pocLsbWrapIsNotReordering() {
        // POC type 0 with a 4-bit LSB: 40 P-frames step through the wrap twice.
        val sps = spsFromSpec(log2MaxPocLsbMinus4 = 0, log2MaxFrameNumMinus4 = 0)
        val check = SpsLowLatency.OutputOrderCheck().apply { onSps(sps) }
        for (n in 0 until 40) assertTrue("picture $n", check.onVcl(slice(idr = n == 0, frameNum = n % 16, pocLsb = (2 * n) % 16, frameNumBits = 4, pocBits = 4)))
        assertEquals(40L, check.pictures); assertEquals(0L, check.outOfOrder)
        // A picture that goes back in POC (a B-frame after its future P) is flagged.
        assertFalse(check.onVcl(slice(idr = false, frameNum = 8, pocLsb = (2 * 40 - 4) % 16, frameNumBits = 4, pocBits = 4, sliceType = 1, ref = false)))
        assertEquals(1L, check.outOfOrder); assertEquals(1L, check.bPictures)
    }

    @Test fun pocType2AndUnjudgeableCases() {
        val check = SpsLowLatency.OutputOrderCheck()
        assertTrue(check.onVcl(hex("658884017fd4576d"))); assertEquals(1L, check.unchecked) // no SPS yet
        check.onSps(x264Hrd) // POC type 2
        assertTrue(check.onVcl(slice(idr = true, frameNum = 0, pocLsb = null, frameNumBits = SpsLowLatency.parse(x264Hrd).log2MaxFrameNum, pocBits = 0)))
        assertTrue(check.onVcl(hex("0605ffee"))) // SEI ignored
        assertTrue(check.onVcl(hex("21"))) // truncated slice: counted as unchecked, never throws
        assertEquals(2L, check.unchecked)
        check.onSps(hex("6764")) // unparseable SPS: never throws, later pictures unchecked
        assertTrue(check.onVcl(hex("658884017fd4576d"))); assertEquals(3L, check.unchecked)
    }

    // --- helpers ---

    private fun assertRoundTrip(nal: ByteArray) {
        val before = SpsLowLatency.parse(nal)
        val rewritten = SpsLowLatency.lowLatency(nal)
        val after = SpsLowLatency.parse(rewritten)
        assertEquals(0, after.reorderFrames)
        assertTrue(after.restriction!!.maxDecFrameBuffering >= after.maxNumRefFrames)
        // Everything before the VUI flag (no VUI) or the restriction flag (VUI) is unchanged, element by element.
        val name = if (before.vuiPresent) "bitstream_restriction_flag" else "vui_parameters_present_flag"
        val cut = before.trace.indexOfFirst { it.first == name }
        assertEquals(before.trace.take(cut), after.trace.take(cut))
        // Kept restriction fields keep their values.
        before.restriction?.let { assertEquals(it.copy(maxNumReorderFrames = 0, maxDecFrameBuffering = after.restriction!!.maxDecFrameBuffering), after.restriction) }
        // And bytes: the escaped prefix up to the first changed byte is identical.
        val prefixBytes = (if (before.vuiPresent) before.restrictionFlagBit else before.vuiFlagBit) / 8
        val unescapedAfter = H264.unescape(rewritten.copyOfRange(1, rewritten.size))
        assertArrayEquals(before.rbsp.copyOf(prefixBytes), unescapedAfter.copyOf(prefixBytes))
        assertEquals(nal[0], rewritten[0])
        assertEquals(H264.parseSps(nal).width, H264.parseSps(rewritten).width)
    }

    private fun assertThrows(block: () -> Unit) {
        try { block() } catch (e: IllegalArgumentException) { return }
        throw AssertionError("expected IllegalArgumentException")
    }

    private class Hrd(val cpbCount: Int)
    private data class Vui(
        val sar: Pair<Int, Pair<Int, Int>>? = null, val overscan: Boolean = false, val signal: Boolean = false,
        val chromaLoc: Pair<Int, Int>? = null, val timing: Triple<Long, Long, Boolean>? = null,
        val nalHrd: Hrd? = null, val vclHrd: Hrd? = null, val lowDelay: Boolean = false, val picStruct: Boolean = false,
        val restriction: Restriction? = null,
    )

    /** Writes an SPS straight from the 7.3.2.1.1 / E.1.1 syntax tables. Scaling lists are delta_scale values. */
    private fun spsFromSpec(
        profile: Int = 100, level: Int = 50, spsId: Int = 0, chroma: Int = 1, separatePlane: Boolean = false,
        scaling: List<IntArray?>? = null, log2MaxFrameNumMinus4: Int = 12, pocType: Int = 0, log2MaxPocLsbMinus4: Int = 12,
        pocCycle: IntArray = intArrayOf(), refs: Int = 1, widthMbs: Int = 120, heightMapUnits: Int = 60,
        frameMbsOnly: Boolean = true, crop: IntArray? = null, vui: Vui? = Vui(restriction = Restriction(true, 0, 0, 16, 15, 2, 2)),
    ): ByteArray {
        val w = BitWriter()
        w.u(8, profile.toLong()); w.u(8, 0); w.u(8, level.toLong()); w.ue(spsId.toLong())
        if (profile in intArrayOf(100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135)) {
            w.ue(chroma.toLong()); if (chroma == 3) w.u(1, if (separatePlane) 1 else 0)
            w.ue(0); w.ue(0); w.u(1, 0)
            w.u(1, if (scaling != null) 1 else 0)
            scaling?.forEachIndexed { i, deltas ->
                w.u(1, if (deltas != null) 1 else 0)
                if (deltas != null) {
                    var last = 8; var next = 8
                    for (j in 0 until if (i < 6) 16 else 64) {
                        if (next != 0) { w.se(deltas[j].toLong()); next = (last + deltas[j] + 256) % 256 }
                        last = if (next == 0) last else next
                    }
                }
            }
        }
        w.ue(log2MaxFrameNumMinus4.toLong()); w.ue(pocType.toLong())
        if (pocType == 0) w.ue(log2MaxPocLsbMinus4.toLong())
        if (pocType == 1) { w.u(1, 0); w.se(-2); w.se(1); w.ue(pocCycle.size.toLong()); pocCycle.forEach { w.se(it.toLong()) } }
        w.ue(refs.toLong()); w.u(1, 0); w.ue(widthMbs - 1L); w.ue(heightMapUnits - 1L)
        w.u(1, if (frameMbsOnly) 1 else 0); if (!frameMbsOnly) w.u(1, 1)
        w.u(1, 1)
        w.u(1, if (crop != null) 1 else 0); crop?.forEach { w.ue(it.toLong()) }
        w.u(1, if (vui != null) 1 else 0)
        if (vui != null) {
            w.u(1, if (vui.sar != null) 1 else 0)
            vui.sar?.let { (idc, wh) -> w.u(8, idc.toLong()); if (idc == 255) { w.u(16, wh.first.toLong()); w.u(16, wh.second.toLong()) } }
            w.u(1, if (vui.overscan) 1 else 0); if (vui.overscan) w.u(1, 1)
            w.u(1, if (vui.signal) 1 else 0); if (vui.signal) { w.u(3, 5); w.u(1, 1); w.u(1, 1); w.u(8, 1); w.u(8, 1); w.u(8, 1) }
            w.u(1, if (vui.chromaLoc != null) 1 else 0); vui.chromaLoc?.let { w.ue(it.first.toLong()); w.ue(it.second.toLong()) }
            w.u(1, if (vui.timing != null) 1 else 0); vui.timing?.let { w.u(32, it.first); w.u(32, it.second); w.u(1, if (it.third) 1 else 0) }
            for (hrd in listOf(vui.nalHrd, vui.vclHrd)) {
                w.u(1, if (hrd != null) 1 else 0)
                if (hrd != null) {
                    w.ue(hrd.cpbCount - 1L); w.u(4, 4); w.u(4, 3)
                    repeat(hrd.cpbCount) { w.ue(7811L * (it + 1)); w.ue(1054686L + it); w.u(1, (it % 2).toLong()) }
                    w.u(5, 23); w.u(5, 15); w.u(5, 5); w.u(5, 24)
                }
            }
            if (vui.nalHrd != null || vui.vclHrd != null) w.u(1, if (vui.lowDelay) 1 else 0)
            w.u(1, if (vui.picStruct) 1 else 0)
            w.u(1, if (vui.restriction != null) 1 else 0)
            vui.restriction?.let {
                w.u(1, if (it.motionVectorsOverPicBoundaries) 1 else 0); w.ue(it.maxBytesPerPicDenom.toLong()); w.ue(it.maxBitsPerMbDenom.toLong())
                w.ue(it.log2MaxMvLengthHorizontal.toLong()); w.ue(it.log2MaxMvLengthVertical.toLong())
                w.ue(it.maxNumReorderFrames.toLong()); w.ue(it.maxDecFrameBuffering.toLong())
            }
        }
        w.trailingBits()
        return byteArrayOf(0x67) + SpsLowLatency.escape(w.toByteArray())
    }

    /** A slice NAL whose header runs up to pic_order_cnt_lsb (7.3.3), frame pictures only. */
    private fun slice(idr: Boolean, frameNum: Int, pocLsb: Int?, frameNumBits: Int, pocBits: Int, sliceType: Int = 0, ref: Boolean = true): ByteArray {
        val w = BitWriter()
        w.ue(0); w.ue(sliceType + 5L); w.ue(0); w.u(frameNumBits, frameNum.toLong())
        if (idr) w.ue(0)
        if (pocLsb != null) w.u(pocBits, pocLsb.toLong())
        w.trailingBits()
        val header = (if (ref) 0x60 else 0) or (if (idr) 5 else 1)
        return byteArrayOf(header.toByte()) + SpsLowLatency.escape(w.toByteArray())
    }
}
