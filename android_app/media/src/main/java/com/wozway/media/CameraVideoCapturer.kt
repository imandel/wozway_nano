package com.wozway.media

import android.content.Context
import android.media.MediaCodec
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.util.Log
import android.view.Surface
import com.wozway.camera.PreviewFrame
import com.wozway.camera.PreviewFrameType
import livekit.org.webrtc.CapturerObserver
import livekit.org.webrtc.SurfaceTextureHelper
import livekit.org.webrtc.VideoCapturer
import java.nio.ByteBuffer
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * WebRTC video source fed by the camera's encoded preview: hardware H.264 decode onto the
 * capturer's SurfaceTexture, so libwebrtc owns texture consumption, encoding and transport.
 *
 * Timing (carried over from the tested prototype): the SDK can replay a stale cached IDR at start,
 * so establish live cadence first (three 20–50 ms intervals), request a fresh IDR, then anchor
 * camera time to the monotonic clock. Duplicate/non-increasing timestamps and >500 ms gaps
 * re-prime. Decoder output is released with the anchored PTS so frames carry camera timing.
 *
 * Reordering delay: the X5 SPS declares max_num_reorder_frames = 2, so the decoder held two frames
 * (~67 ms) before output. The decoder gets that SPS rewritten to declare none ([SpsLowLatency]), as csd-0
 * and in-band, while [SpsLowLatency.OutputOrderCheck] confirms each picture really is in output order;
 * if one is not, decoding falls back to the camera's own SPS from the next IDR. See [DecoderLatencyOptions].
 */
class CameraVideoCapturer(
    private val requestKeyframe: () -> Unit,
    private val onFirstFrame: (cameraMs: Long, wallMs: Long) -> Unit,
    /** Encoder input cap. Baseline level 3.1 allows 3600 macroblocks/frame, so the 2656×1328 preview must be scaled. */
    private val maxWidth: Int,
    private val maxHeight: Int,
    private val onFailure: (Throwable) -> Unit,
    /** Debug-only: a decoder name to use instead of the hardware one (default null = hardware). */
    private val decoderOverride: () -> String? = { null },
    /** Debug-only: [DecoderLatencyOptions] words (default null = low-latency SPS, no vendor keys). */
    private val latencyOptions: () -> String? = { null },
    /** Paint the in-picture frame stamp (docs/frame-stamp.md). Read at each capture start; debug builds can turn it off. */
    private val stampFrames: () -> Boolean = { true },
) : VideoCapturer {
    /** [spsGeneration]: which decoder configuration the data was prepared for (changes on SPS fallback). */
    private class Packet(val data: ByteArray, val cameraMs: Long, val ptsUs: Long, val arrivalNs: Long, val spsGeneration: Int)

    private val queue = ArrayBlockingQueue<Packet>(12)
    @Volatile private var running = false
    @Volatile private var lastDeliveredNanos = 0L
    // GL-thread state for the frame stamp; created lazily on that thread, released on it at stop.
    private var stamper: FrameStamper? = null
    @Volatile private var stamping = true
    private var thread: Thread? = null
    private var helper: SurfaceTextureHelper? = null
    private var observer: CapturerObserver? = null
    val received = AtomicLong(); val decoded = AtomicLong(); val dropped = AtomicLong()

    // Priming/anchoring state, guarded by `this`.
    private var sps: ByteArray? = null
    private var pps: ByteArray? = null
    private var needIdr = true
    private var primed = false
    private var stable = 0
    private var primeCameraMs: Long? = null
    private var baseCameraMs: Long? = null
    private var baseClockUs = 0L
    // Phone wall-clock ms at the anchor: frame stamps follow the camera clock from here (docs/frame-stamp.md).
    private var baseWallMs = 0L
    private var lastCameraMs = Long.MIN_VALUE
    private var lastVclHash = 0
    private var announcedFirst = false
    // Bounded PTS -> camera time map for the first frame actually delivered by SurfaceTexture.
    private val cameraTimes = java.util.TreeMap<Long, Long>()
    // Latency instrumentation (logged every 10 s): when each frame reached the phone, keyed by PTS.
    private val arrivals = java.util.TreeMap<Long, Long>()
    private val timing = PipelineTiming()
    // Low-latency SPS, guarded by `this`: the camera SPS last rewritten (memo) and the output-order check.
    private var options = DecoderLatencyOptions()
    private var spsGeneration = 0
    private var spsSource: ByteArray? = null
    private var spsDecoder: ByteArray? = null
    private var order = SpsLowLatency.OutputOrderCheck()
    private val outputRegressions = AtomicLong()

    override fun initialize(surfaceTextureHelper: SurfaceTextureHelper, context: Context, capturerObserver: CapturerObserver) {
        helper = surfaceTextureHelper
        observer = capturerObserver
    }

    override fun startCapture(width: Int, height: Int, framerate: Int) {
        if (running) return
        val h = checkNotNull(helper); val o = checkNotNull(observer)
        val words = runCatching { latencyOptions() }.getOrNull()
        synchronized(this) {
            reset()
            options = DecoderLatencyOptions.parse(words); spsSource = null; spsDecoder = null
            Log.i(TAG, "decoder latency $options" + if (words.isNullOrBlank()) "" else " (debug: '${words.trim()}')")
        }
        stamping = runCatching { stampFrames() }.getOrDefault(true)
        Log.i(TAG, "frame stamp ${if (stamping) "on" else "off (debug)"}")
        running = true
        lastDeliveredNanos = System.nanoTime()
        h.startListening { frame ->
            if (!running) return@startListening
            var arrivalNs: Long? = null
            var stampMs: Long? = null
            val cameraMs = synchronized(this) {
                val pts = frame.timestampNs / 1000
                arrivalNs = arrivals[pts]
                val time = cameraTimes[pts]
                // Camera clock, anchored to the phone's wall clock at stream start: unique, increasing, ~33 ms apart.
                stampMs = time?.let { t -> baseCameraMs?.let { baseWallMs + (t - it) } }
                cameraTimes.headMap(pts, true).clear()
                arrivals[pts]?.let { timing.hold((System.nanoTime() - it) / 1e6) }
                arrivals.headMap(pts, true).clear()
                timing.report(TAG, dropped.get()) {
                    "; order pictures=${order.pictures} b=${order.bPictures} outOfOrder=${order.outOfOrder} unchecked=${order.unchecked} " +
                        "outputRegressions=${outputRegressions.get()} sps=${if (options.rewriteSps) "low-latency" else "camera"}" +
                        "; stamped=${stamper?.stamped ?: 0} unstamped=${stamper?.unstamped ?: 0}"
                }
                if (!announcedFirst && time != null) { announcedFirst = true; time } else null
            }
            // Fit within the cap, keep aspect and both fisheyes; texture crop/scale is a transform, not a copy.
            val scale = minOf(1.0, maxWidth.toDouble() / frame.buffer.width, maxHeight.toDouble() / frame.buffer.height)
            try {
                val w = if (scale >= 1.0) frame.buffer.width else ((frame.buffer.width * scale).toInt() / 2) * 2
                val hh = if (scale >= 1.0) frame.buffer.height else ((frame.buffer.height * scale).toInt() / 2) * 2
                // The frame ID (docs/frame-stamp.md): the camera timestamp on the phone wall clock; arrival time as a fallback.
                val stamped = if (!stamping) null else {
                    val wallMs = stampMs ?: (System.currentTimeMillis() - (arrivalNs?.let { (System.nanoTime() - it) / 1_000_000 } ?: 0L))
                    (stamper ?: FrameStamper(h.handler).also { stamper = it }).stamp(frame, w, hh, FrameStamp.valueOf(wallMs))
                }
                if (stamped != null) { try { o.onFrameCaptured(stamped) } finally { stamped.release() } }
                else if (scale >= 1.0) o.onFrameCaptured(frame) else {
                    val scaled = frame.buffer.cropAndScale(0, 0, frame.buffer.width, frame.buffer.height, w, hh)
                    try { o.onFrameCaptured(livekit.org.webrtc.VideoFrame(scaled, frame.rotation, frame.timestampNs)) }
                    finally { scaled.release() }
                }
                lastDeliveredNanos = System.nanoTime()
                cameraMs?.let { onFirstFrame(it, System.currentTimeMillis()) }
            } catch (e: Exception) { onFailure(e) }
        }
        o.onCapturerStarted(true)
        thread = Thread({ decodeLoop(h) }, "wozway-decoder").apply { start() }
        requestKeyframe()
    }

    override fun stopCapture() {
        if (!running && thread == null) return
        running = false
        // Do not hold the frame-state monitor while joining the decoder (which needs it).
        // This method is serialized with start by the publisher lifecycle, not that monitor.
        thread?.join(3000)
        check(thread?.isAlive != true) { "Decoder did not stop" }
        thread = null
        helper?.stopListening()
        stamper?.let { s -> stamper = null; helper?.handler?.post { runCatching { s.release() } } }
        observer?.onCapturerStopped()
        queue.clear()
    }

    override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) { /* source-driven */ }
    override fun dispose() { stopCapture() }
    override fun isScreencast() = false

    private fun reset() {
        queue.clear(); needIdr = true; primed = false; stable = 0; primeCameraMs = null
        baseCameraMs = null; lastCameraMs = Long.MIN_VALUE; lastVclHash = 0; announcedFirst = false; cameraTimes.clear(); arrivals.clear()
        order = SpsLowLatency.OutputOrderCheck(); outputRegressions.set(0)
    }

    /** The SPS the decoder gets for the camera's [source]: no reordering declared unless disabled. Guarded by `this`. */
    private fun decoderSps(source: ByteArray): ByteArray {
        if (!options.rewriteSps) return source
        spsSource?.let { if (it.contentEquals(source)) return spsDecoder!! }
        val out = try { SpsLowLatency.lowLatency(source, options.minimiseDpb) } catch (e: IllegalArgumentException) {
            Log.w(TAG, "camera SPS kept as is: ${e.message}"); source
        }
        if (out !== source) Log.i(TAG, "decoder SPS ${describe(out)} (camera ${describe(source)}) hex ${out.hex()}")
        spsSource = source; spsDecoder = out
        return out
    }

    /** The stream reorders after all: decode the camera's own SPS from the next IDR, on a fresh decoder. */
    private fun fallBackToCameraSps() {
        Log.e(TAG, "camera stream reorders pictures (pictures=${order.pictures} b=${order.bPictures} " +
            "outOfOrder=${order.outOfOrder}); using the camera SPS from the next IDR")
        options = options.copy(rewriteSps = false); spsSource = null; spsDecoder = null; spsGeneration++
        needIdr = true; queue.clear(); requestKeyframe()
    }

    /** Called from the camera SDK thread; must not block. */
    fun offer(frame: PreviewFrame) {
        if (!running || frame.type != PreviewFrameType.VIDEO) return
        val nals = H264.splitNals(frame.data)
        val cameraMs = frame.cameraTimestampMs
        val arrivalNs = System.nanoTime()
        synchronized(this) {
            nals.firstOrNull { H264.nalType(it) == H264.NAL_SPS }?.let { sps = it; order.onSps(it) }
            nals.firstOrNull { H264.nalType(it) == H264.NAL_PPS }?.let { pps = it }
            received.incrementAndGet()
            val vcl = nals.filter { H264.nalType(it) == H264.NAL_SLICE || H264.nalType(it) == H264.NAL_IDR }
            if (vcl.isEmpty()) return
            if (!primed) {
                val delta = primeCameraMs?.let { cameraMs - it }; primeCameraMs = cameraMs
                stable = if (delta != null && delta in 20..50) stable + 1 else 0
                if (stable >= 3) { primed = true; requestKeyframe() }
                return
            }
            if (baseCameraMs != null && cameraMs - lastCameraMs > 500) {
                Log.w(TAG, "camera clock discontinuity: $lastCameraMs -> $cameraMs; re-priming")
                needIdr = true; primed = false; stable = 0; primeCameraMs = null; baseCameraMs = null
                lastCameraMs = Long.MIN_VALUE; queue.clear(); requestKeyframe(); return
            }
            if (needIdr) {
                if (vcl.none { H264.nalType(it) == H264.NAL_IDR } || sps == null || pps == null) return
                needIdr = false
            }
            val hash = vcl.fold(17) { acc, n -> acc * 31 + n.contentHashCode() }
            if (cameraMs == lastCameraMs && hash == lastVclHash) return // duplicate callback
            if (cameraMs <= lastCameraMs) {
                Log.w(TAG, "non-increasing camera timestamp $cameraMs <= $lastCameraMs; re-syncing")
                needIdr = true; primed = false; stable = 0; primeCameraMs = null; baseCameraMs = null
                lastCameraMs = Long.MIN_VALUE; queue.clear(); requestKeyframe(); return
            }
            // Every picture the decoder will see, in decoding order (an IDR resets the check).
            val inOrder = vcl.map { order.onVcl(it) }.all { it }
            if (!inOrder && options.rewriteSps) { fallBackToCameraSps(); return }
            if (baseCameraMs == null) { baseCameraMs = cameraMs; baseClockUs = System.nanoTime() / 1000; baseWallMs = System.currentTimeMillis() }
            lastCameraMs = cameraMs; lastVclHash = hash
            // In-band SPS must match csd-0, or the decoder sees a new sequence at every IDR. P-frames: no copy.
            val data = if (options.rewriteSps) SpsLowLatency.replaceSps(frame.data, ::decoderSps) else frame.data
            val packet = Packet(data, cameraMs, baseClockUs + (cameraMs - baseCameraMs!!) * 1000, arrivalNs, spsGeneration)
            cameraTimes[packet.ptsUs] = cameraMs
            while (cameraTimes.size > 64) cameraTimes.pollFirstEntry()
            arrivals[packet.ptsUs] = arrivalNs
            while (arrivals.size > 64) arrivals.pollFirstEntry()
            // Real arrival minus the camera-anchored time: negative means the frame is stamped in the future.
            timing.anchor((arrivalNs / 1000 - packet.ptsUs) / 1000.0, queue.size)
            if (!queue.offer(packet)) {
                dropped.incrementAndGet(); queue.clear(); needIdr = true; requestKeyframe()
                Log.w(TAG, "decoder queue overflow; waiting for a fresh IDR")
            }
        }
    }

    private fun decodeLoop(helper: SurfaceTextureHelper) {
        val surface = Surface(helper.surfaceTexture)
        try {
            var next: Packet? = null
            while (running) {
                val first = next ?: queue.poll(200, TimeUnit.MILLISECONDS) ?: continue
                next = decode(helper, surface, first)
                if (next != null) Log.i(TAG, "reconfiguring the decoder for SPS generation ${next.spsGeneration}")
            }
        } catch (t: Exception) {
            if (running) { Log.e(TAG, "decoder failed", t); onFailure(t) }
        } finally {
            surface.release()
        }
    }

    /**
     * Runs one decoder configured for [first]'s SPS generation. Returns the first packet prepared for a
     * different generation (decode it on a fresh decoder), or null once stopped.
     */
    private fun decode(helper: SurfaceTextureHelper, surface: Surface, first: Packet): Packet? {
        var codec: MediaCodec? = null
        try {
            val (spsNal, ppsNal) = synchronized(this) { checkNotNull(sps) to checkNotNull(pps) }
            val (decoderSpsNal, opts) = synchronized(this) { decoderSps(spsNal) to options }
            val parsed = H264.parseSps(spsNal)
            Log.i(TAG, "source SPS: profile=${parsed.profileIdc} level=${parsed.levelIdc} ${parsed.width}x${parsed.height}")
            Log.i(TAG, "source SPS hex ${spsNal.hex()} PPS hex ${ppsNal.hex()}")
            Log.i(TAG, "csd-0 SPS ${describe(decoderSpsNal)}" + if (decoderSpsNal.contentEquals(spsNal)) " (camera's own)" else " (low-latency rewrite)")
            helper.setTextureSize(parsed.width, parsed.height)
            val codecs = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
            val hardware = codecs.first { !it.isEncoder && it.isHardwareAccelerated && it.supportedTypes.contains("video/avc") }.name
            val name = decoderOverride()?.takeIf { want -> codecs.any { !it.isEncoder && it.name == want && it.supportedTypes.contains("video/avc") } } ?: hardware
            Log.i(TAG, "decoder $name" + if (name != hardware) " (debug override; hardware is $hardware)" else "")
            codec = MediaCodec.createByCodecName(name)
            // Codec2 silently drops vendor keys a component does not declare, so set and log only declared ones.
            val declared = if (Build.VERSION.SDK_INT >= 31) runCatching { codec.supportedVendorParameters.toSet() }.getOrDefault(emptySet()) else emptySet()
            Log.i(TAG, "decoder vendor parameters: ${declared.sorted()}")
            val vendor = opts.vendorKeys.filterKeys { it in declared }
            if (opts.vendorKeys.isNotEmpty()) Log.i(TAG, "vendor keys set $vendor; not declared ${opts.vendorKeys.keys - vendor.keys}")
            val format = MediaFormat.createVideoFormat("video/avc", parsed.width, parsed.height).apply {
                setByteBuffer("csd-0", ByteBuffer.wrap(H264.annex(decoderSpsNal)))
                setByteBuffer("csd-1", ByteBuffer.wrap(H264.annex(ppsNal)))
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 2 * 1024 * 1024)
                setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
                // The camera changes preview size when SD recording starts/stops.
                setInteger(MediaFormat.KEY_MAX_WIDTH, 3840); setInteger(MediaFormat.KEY_MAX_HEIGHT, 1920)
                vendor.forEach { (key, value) -> setInteger(key, value) }
            }
            codec.configure(format, surface, null, 0); codec.start()
            val info = MediaCodec.BufferInfo()
            var pending: Packet? = first
            var lastOutputPts = Long.MIN_VALUE
            while (running) {
                check(System.nanoTime() - lastDeliveredNanos < 10_000_000_000L) { "No decoded camera frame for 10 seconds" }
                if (pending == null) pending = queue.poll()
                if (pending != null && pending.spsGeneration != first.spsGeneration) return pending
                if (pending != null) {
                    val i = codec.dequeueInputBuffer(2000)
                    if (i >= 0) {
                        val p = pending; val input = codec.getInputBuffer(i)!!
                        input.clear(); input.put(p.data)
                        codec.queueInputBuffer(i, 0, p.data.size, p.ptsUs, 0)
                        pending = null
                    }
                }
                val o = codec.dequeueOutputBuffer(info, 2000)
                if (o >= 0) {
                    decoded.incrementAndGet()
                    // Output must come in PTS order; a regression means the decoder emitted a frame too early.
                    if (info.presentationTimeUs <= lastOutputPts) outputRegressions.incrementAndGet()
                    lastOutputPts = info.presentationTimeUs
                    codec.releaseOutputBuffer(o, info.presentationTimeUs * 1000)
                } else if (o == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val f = codec.outputFormat
                    val w = f.getInteger(MediaFormat.KEY_WIDTH); val h = f.getInteger(MediaFormat.KEY_HEIGHT)
                    val cw = if (f.containsKey("crop-right")) f.getInteger("crop-right") - f.getInteger("crop-left") + 1 else w
                    val ch = if (f.containsKey("crop-bottom")) f.getInteger("crop-bottom") - f.getInteger("crop-top") + 1 else h
                    Log.i(TAG, "decoder output ${cw}x$ch")
                    helper.setTextureSize(cw, ch)
                }
            }
            return null
        } finally {
            runCatching { codec?.stop() }; runCatching { codec?.release() }
        }
    }

    companion object {
        private const val TAG = "CameraVideoCapturer"
        private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }
        private fun describe(sps: ByteArray) = runCatching { SpsLowLatency.parse(sps).toString() }.getOrElse { "unparsed (${it.message})" }
    }
}
