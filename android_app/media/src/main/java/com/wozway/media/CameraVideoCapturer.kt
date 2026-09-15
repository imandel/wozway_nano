package com.wozway.media

import android.content.Context
import android.media.MediaCodec
import android.media.MediaCodecList
import android.media.MediaFormat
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
 */
class CameraVideoCapturer(
    private val requestKeyframe: () -> Unit,
    private val onFirstFrame: (cameraMs: Long, wallMs: Long) -> Unit,
    /** Encoder input cap. Baseline level 3.1 allows 3600 macroblocks/frame, so the 2656×1328 preview must be scaled. */
    private val maxWidth: Int,
    private val maxHeight: Int,
    private val onFailure: (Throwable) -> Unit,
) : VideoCapturer {
    private class Packet(val data: ByteArray, val cameraMs: Long, val ptsUs: Long)

    private val queue = ArrayBlockingQueue<Packet>(12)
    @Volatile private var running = false
    @Volatile private var lastDeliveredNanos = 0L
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
    private var lastCameraMs = Long.MIN_VALUE
    private var lastVclHash = 0
    private var announcedFirst = false
    // Bounded PTS -> camera time map for the first frame actually delivered by SurfaceTexture.
    private val cameraTimes = java.util.TreeMap<Long, Long>()

    override fun initialize(surfaceTextureHelper: SurfaceTextureHelper, context: Context, capturerObserver: CapturerObserver) {
        helper = surfaceTextureHelper
        observer = capturerObserver
    }

    override fun startCapture(width: Int, height: Int, framerate: Int) {
        if (running) return
        val h = checkNotNull(helper); val o = checkNotNull(observer)
        synchronized(this) { reset() }
        running = true
        lastDeliveredNanos = System.nanoTime()
        h.startListening { frame ->
            if (!running) return@startListening
            val cameraMs = synchronized(this) {
                val time = cameraTimes[frame.timestampNs / 1000]
                cameraTimes.headMap(frame.timestampNs / 1000, true).clear()
                if (!announcedFirst && time != null) { announcedFirst = true; time } else null
            }
            // Fit within the cap, keep aspect and both fisheyes; texture crop/scale is a transform, not a copy.
            val scale = minOf(1.0, maxWidth.toDouble() / frame.buffer.width, maxHeight.toDouble() / frame.buffer.height)
            try {
                if (scale >= 1.0) o.onFrameCaptured(frame) else {
                    val w = ((frame.buffer.width * scale).toInt() / 2) * 2
                    val hh = ((frame.buffer.height * scale).toInt() / 2) * 2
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
        observer?.onCapturerStopped()
        queue.clear()
    }

    override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) { /* source-driven */ }
    override fun dispose() { stopCapture() }
    override fun isScreencast() = false

    private fun reset() {
        queue.clear(); needIdr = true; primed = false; stable = 0; primeCameraMs = null
        baseCameraMs = null; lastCameraMs = Long.MIN_VALUE; lastVclHash = 0; announcedFirst = false; cameraTimes.clear()
    }

    /** Called from the camera SDK thread; must not block. */
    fun offer(frame: PreviewFrame) {
        if (!running || frame.type != PreviewFrameType.VIDEO) return
        val nals = H264.splitNals(frame.data)
        val cameraMs = frame.cameraTimestampMs
        synchronized(this) {
            nals.firstOrNull { H264.nalType(it) == H264.NAL_SPS }?.let { sps = it }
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
            if (baseCameraMs == null) { baseCameraMs = cameraMs; baseClockUs = System.nanoTime() / 1000 }
            lastCameraMs = cameraMs; lastVclHash = hash
            val packet = Packet(frame.data, cameraMs, baseClockUs + (cameraMs - baseCameraMs!!) * 1000)
            cameraTimes[packet.ptsUs] = cameraMs
            while (cameraTimes.size > 64) cameraTimes.pollFirstEntry()
            if (!queue.offer(packet)) {
                dropped.incrementAndGet(); queue.clear(); needIdr = true; requestKeyframe()
                Log.w(TAG, "decoder queue overflow; waiting for a fresh IDR")
            }
        }
    }

    private fun decodeLoop(helper: SurfaceTextureHelper) {
        var codec: MediaCodec? = null
        var surface: Surface? = null
        try {
            var first: Packet? = null
            while (running && first == null) first = queue.poll(200, TimeUnit.MILLISECONDS)
            if (first == null) return
            val (spsNal, ppsNal) = synchronized(this) { checkNotNull(sps) to checkNotNull(pps) }
            val parsed = H264.parseSps(spsNal)
            Log.i(TAG, "source SPS: profile=${parsed.profileIdc} level=${parsed.levelIdc} ${parsed.width}x${parsed.height}")
            helper.setTextureSize(parsed.width, parsed.height)
            val name = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.first {
                !it.isEncoder && it.isHardwareAccelerated && it.supportedTypes.contains("video/avc")
            }.name
            codec = MediaCodec.createByCodecName(name)
            surface = Surface(helper.surfaceTexture)
            val format = MediaFormat.createVideoFormat("video/avc", parsed.width, parsed.height).apply {
                setByteBuffer("csd-0", ByteBuffer.wrap(H264.annex(spsNal)))
                setByteBuffer("csd-1", ByteBuffer.wrap(H264.annex(ppsNal)))
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 2 * 1024 * 1024)
                setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
                // The camera changes preview size when SD recording starts/stops.
                setInteger(MediaFormat.KEY_MAX_WIDTH, 3840); setInteger(MediaFormat.KEY_MAX_HEIGHT, 1920)
            }
            codec.configure(format, surface, null, 0); codec.start()
            val info = MediaCodec.BufferInfo()
            var pending: Packet? = first
            while (running) {
                check(System.nanoTime() - lastDeliveredNanos < 10_000_000_000L) { "No decoded camera frame for 10 seconds" }
                if (pending == null) pending = queue.poll()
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
        } catch (t: Exception) {
            if (running) { Log.e(TAG, "decoder failed", t); onFailure(t) }
        } finally {
            runCatching { codec?.stop() }; runCatching { codec?.release() }; surface?.release()
        }
    }

    companion object { private const val TAG = "CameraVideoCapturer" }
}
