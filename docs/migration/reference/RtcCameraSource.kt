package com.wozway.rawprobe

import android.graphics.SurfaceTexture
import android.media.*
import android.os.SystemClock
import android.view.Surface
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong


/** Camera-clock PTS into MediaCodec. WebRTC owns texture consumption, encoding and transport. */
class RtcCameraSource(private val log: ProbeLog, private val requestIdr: () -> Unit) {
    data class Packet(val data: ByteArray, val cameraMs: Long, val clockUs: Long, val arrivalNanos: Long)
    private val queue = ArrayBlockingQueue<Packet>(12)
    @Volatile private var running = false
    private var thread: Thread? = null
    val received = AtomicLong(); val decoded = AtomicLong(); val dropped = AtomicLong()
    @Volatile private var needIdr = true
    @Volatile private var sps: ByteArray? = null
    @Volatile private var pps: ByteArray? = null
    private var baseCameraMs:Long?=null
    private var baseClockUs=0L
    private var lastCameraMs=Long.MIN_VALUE
    private var lastVcl:ByteArray?=null
    private var primeCameraMs:Long?=null
    private var stableTimestamps=0
    private var primed=false
    @Synchronized fun offer(data: ByteArray, cameraMs: Long) {
        if (!running) return
        val ns = splitNals(data)
        ns.firstOrNull { it[0].toInt() and 31 == 7 }?.let { sps = it }
        ns.firstOrNull { it[0].toInt() and 31 == 8 }?.let { pps = it }
        received.incrementAndGet()
        if (ns.none { (it[0].toInt() and 31) in listOf(1,5) }) return
        // The SDK can replay a cached startup I-frame with a much older timestamp.
        // Establish live cadence, then request a fresh IDR before anchoring the clock.
        if(!primed) {
            val delta=primeCameraMs?.let { cameraMs-it };primeCameraMs=cameraMs
            stableTimestamps=if(delta!=null && delta in 20..50) stableTimestamps+1 else 0
            if(stableTimestamps>=3) { primed=true;log("source_primed",mapOf("cameraMs" to cameraMs));requestIdr() }
            return
        }
        if(baseCameraMs!=null && cameraMs-lastCameraMs>500) {
            log("source_clock_discontinuity",mapOf("cameraMs" to cameraMs,"last" to lastCameraMs))
            needIdr=true;primed=false;stableTimestamps=0;baseCameraMs=null;queue.clear();requestIdr();return
        }
        if (needIdr) {
            if (ns.none { it[0].toInt() and 31 == 5 } || sps == null || pps == null) return
            needIdr = false
        }
        if (ns.none { (it[0].toInt() and 31) in listOf(1,5) }) return
        if (baseCameraMs == null) { baseCameraMs = cameraMs; baseClockUs = System.nanoTime()/1000;log("source_anchored",mapOf("cameraMs" to cameraMs,"clockUs" to baseClockUs)) }
        val vcl=java.io.ByteArrayOutputStream().apply { ns.filter { (it[0].toInt() and 31) in listOf(1,5) }.forEach { write(annex(it)) } }.toByteArray()
        if(cameraMs==lastCameraMs && lastVcl?.contentEquals(vcl)==true) {
            log("source_duplicate_callback",mapOf("cameraMs" to cameraMs,"bytes" to data.size));return
        }
        if (cameraMs <= lastCameraMs) {
            log("source_timestamp_violation",mapOf("cameraMs" to cameraMs,"last" to lastCameraMs,"bytes" to data.size,"vclBytes" to vcl.size))
            needIdr=true; queue.clear(); requestIdr(); return
        }
        lastCameraMs=cameraMs;lastVcl=vcl
        val p = Packet(data.copyOf(), cameraMs, baseClockUs+(cameraMs-baseCameraMs!!)*1000, SystemClock.elapsedRealtimeNanos())
        if (!queue.offer(p)) {
            dropped.incrementAndGet(); queue.clear(); needIdr = true; requestIdr()
            log("decoder_queue_overflow", mapOf("cameraMs" to cameraMs))
        }
    }
    fun start(surfaceTexture: SurfaceTexture) {
        if(running) return
        queue.clear(); needIdr = true; baseCameraMs=null; lastCameraMs=Long.MIN_VALUE;primeCameraMs=null;stableTimestamps=0;primed=false;lastVcl=null; running = true
        thread = Thread({ decode(surfaceTexture) }, "X5-HardwareDecoder").apply { start() }
        requestIdr()
    }
    private fun decode(texture: SurfaceTexture) {
        var codec: MediaCodec? = null
        var surface: Surface? = null
        try {
            var first: Packet? = null
            while(running && first == null) first = queue.poll(200, TimeUnit.MILLISECONDS)
            if(first == null) return
            val name = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.first {
                !it.isEncoder && it.isHardwareAccelerated && it.supportedTypes.contains("video/avc")
            }.name
            codec = MediaCodec.createByCodecName(name)
            surface = Surface(texture)
            val format = MediaFormat.createVideoFormat("video/avc",1664,832).apply {
                setByteBuffer("csd-0",java.nio.ByteBuffer.wrap(annex(sps!!)))
                setByteBuffer("csd-1",java.nio.ByteBuffer.wrap(annex(pps!!)))
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 2*1024*1024)
                setInteger(MediaFormat.KEY_LOW_LATENCY,1)
            }
            codec.configure(format,surface,null,0); codec.start()
            log("decoder_started", mapOf("codec" to name,"format" to format.toString()))
            val info=MediaCodec.BufferInfo()
            var pending: Packet? = first
            while(running) {
                if(pending == null) pending=queue.poll()
                if(pending != null) {
                    val i=codec.dequeueInputBuffer(2000)
                    if(i>=0) {
                        val p=pending!!; val input=codec.getInputBuffer(i)!!
                        input.clear(); input.put(p.data)
                        codec.queueInputBuffer(i,0,p.data.size,p.clockUs,0)
                        log("decoder_input",mapOf("ptsUs" to p.clockUs,"cameraMs" to p.cameraMs,"arrivalNanos" to p.arrivalNanos,"bytes" to p.data.size))
                        pending=null
                    }
                }
                val o=codec.dequeueOutputBuffer(info,2000)
                if(o>=0) {
                    decoded.incrementAndGet()
                    log("decoder_output",mapOf("ptsUs" to info.presentationTimeUs,"queue" to queue.size))
                    codec.releaseOutputBuffer(o,true)
                } else if(o==MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) log("decoder_format",mapOf("format" to codec.outputFormat.toString()))
            }
        } catch(t:Throwable) { log("decoder_error",mapOf("error" to t.stackTraceToString())) }
        finally { runCatching { codec?.stop() }; runCatching { codec?.release() }; surface?.release() }
    }
    fun stop() { running=false; thread?.join(3000); thread=null; queue.clear() }
    fun release() { stop() }
    fun isRunning() = running
}
