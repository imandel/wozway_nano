package com.wozway.camera

import android.app.Application
import android.hardware.usb.UsbManager
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * Opt-in hardware gate: opens the record-compatible raw preview on an idle camera, reports what
 * frame types arrive (the audio gate), and writes samples for offline format identification.
 * Never starts/stops recording. Requires allowHardware=true and expectedCameraSerial.
 */
@RunWith(AndroidJUnit4::class)
class PreviewStreamTest {
    private class Stats {
        val chunks = ConcurrentHashMap<PreviewFrameType, AtomicLong>()
        val bytes = ConcurrentHashMap<PreviewFrameType, AtomicLong>()
        val lastTimestamp = ConcurrentHashMap<PreviewFrameType, Long>()
        val distinctTimestamps = ConcurrentHashMap<PreviewFrameType, AtomicLong>()
        val nonIncreasing = ConcurrentHashMap<PreviewFrameType, AtomicLong>()
        val audioSample = ByteArrayOutputStream()
        val audioSizes = JSONArray()
        val audioTimestamps = JSONArray()
        val videoSample = ByteArrayOutputStream()
        val gyroSample = ByteArrayOutputStream()
        val gyroSizes = JSONArray()
        @Volatile var firstVideoHead: String? = null
        @Volatile var firstAudioHead: String? = null
        @Volatile var sawSps = false
        @Volatile var sawIdr = false
        @Volatile var params: String? = null
        @Volatile var ended: String? = null
    }

    private fun hex(data: ByteArray, n: Int) = data.take(n).joinToString(" ") { "%02x".format(it) }

    private fun nalTypes(data: ByteArray): Set<Int> {
        val types = HashSet<Int>()
        var i = 0
        while (i + 3 < data.size) {
            if (data[i].toInt() == 0 && data[i + 1].toInt() == 0 && data[i + 2].toInt() == 1) {
                types += data[i + 3].toInt() and 0x1f
                i += 4
            } else i++
        }
        return types
    }

    @Test fun rawPreviewFrameTypes(): Unit = runBlocking {
        val args = InstrumentationRegistry.getArguments()
        assumeTrue("Hardware tests require explicit opt-in", args.getString("allowHardware") == "true")
        val serial = requireNotNull(args.getString("expectedCameraSerial")) { "Expected camera identity is required" }
        val seconds = args.getString("previewSeconds")?.toLong() ?: 8
        val requireAudio = args.getString("requireAudio") == "true"
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as Application
        val usb = app.getSystemService(UsbManager::class.java)
        assertEquals("Attach exactly one Insta360 USB camera", 1, usb.deviceList.values.count { it.vendorId == 0x2e1a || it.vendorId == 0x4255 })

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val owner = CameraConnectionOwner(scope, { InstaUsbSession.create(app) }, serial)
        val stats = Stats()
        val report = JSONObject()
        val outDir = File(app.filesDir, "preview-gate").apply { deleteRecursively(); mkdirs() }
        try {
            assertTrue(owner.start())
            val state = withTimeout(55_000) {
                owner.state.first { it.phase != CameraConnectionOwner.Phase.CONNECTING && it.phase != CameraConnectionOwner.Phase.STOPPING }
            }
            assertEquals(state.error, CameraConnectionOwner.Phase.CONNECTED, state.phase)
            val camera = checkNotNull(state.camera)
            assertFalse("Camera is recording; this gate must run idle", camera.recording)
            val session = checkNotNull(owner.connectedSession())

            val sink = object : PreviewSink {
                override fun onFrame(frame: PreviewFrame) {
                    stats.chunks.getOrPut(frame.type) { AtomicLong() }.incrementAndGet()
                    stats.bytes.getOrPut(frame.type) { AtomicLong() }.addAndGet(frame.data.size.toLong())
                    val last = stats.lastTimestamp[frame.type]
                    if (last == null || frame.cameraTimestampMs != last) stats.distinctTimestamps.getOrPut(frame.type) { AtomicLong() }.incrementAndGet()
                    if (last != null && frame.cameraTimestampMs < last) stats.nonIncreasing.getOrPut(frame.type) { AtomicLong() }.incrementAndGet()
                    stats.lastTimestamp[frame.type] = frame.cameraTimestampMs
                    when (frame.type) {
                        PreviewFrameType.VIDEO -> {
                            if (stats.firstVideoHead == null) stats.firstVideoHead = hex(frame.data, 24)
                            synchronized(stats.videoSample) { if (stats.videoSample.size() < 3 * 1024 * 1024) stats.videoSample.write(frame.data) }
                            val types = nalTypes(frame.data)
                            if (7 in types) stats.sawSps = true
                            if (5 in types) stats.sawIdr = true
                        }
                        PreviewFrameType.AUDIO -> synchronized(stats.audioSample) {
                            if (stats.firstAudioHead == null) stats.firstAudioHead = hex(frame.data, 32)
                            if (stats.audioSample.size() < 512 * 1024) {
                                stats.audioSample.write(frame.data)
                                stats.audioSizes.put(frame.data.size)
                                stats.audioTimestamps.put(frame.cameraTimestampMs)
                            }
                        }
                        PreviewFrameType.GYRO -> synchronized(stats.gyroSample) {
                            if (stats.gyroSample.size() < 64 * 1024) { stats.gyroSample.write(frame.data); stats.gyroSizes.put(frame.data.size) }
                        }
                        else -> {}
                    }
                }
                override fun onParams(width: Int, height: Int, fps: Int) { stats.params = "${width}x$height@$fps" }
                override fun onEnded(error: Throwable?) { stats.ended = error?.message ?: "idle" }
            }

            val openStart = System.nanoTime()
            val stream = session.openPreview(sink)
            report.put("openMs", (System.nanoTime() - openStart) / 1_000_000)
            delay(seconds * 1000)
            stream.close()
            report.put("closedCleanly", stats.ended == null)

            val types = JSONObject()
            for (type in PreviewFrameType.entries) {
                types.put(type.name, JSONObject()
                    .put("chunks", stats.chunks[type]?.get() ?: 0)
                    .put("bytes", stats.bytes[type]?.get() ?: 0)
                    .put("distinctTimestamps", stats.distinctTimestamps[type]?.get() ?: 0)
                    .put("nonIncreasing", stats.nonIncreasing[type]?.get() ?: 0))
            }
            report.put("seconds", seconds).put("types", types).put("params", stats.params)
                .put("firstVideoHead", stats.firstVideoHead).put("firstAudioHead", stats.firstAudioHead)
                .put("sawSps", stats.sawSps).put("sawIdr", stats.sawIdr)
                .put("audioSizes", stats.audioSizes).put("audioTimestamps", stats.audioTimestamps).put("gyroSizes", stats.gyroSizes)
                .put("firmware", camera.firmware).put("sdFreeBytes", camera.sdFreeBytes)
            File(outDir, "audio.bin").writeBytes(stats.audioSample.toByteArray())
            File(outDir, "gyro.bin").writeBytes(stats.gyroSample.toByteArray())
            File(outDir, "video.h264").writeBytes(stats.videoSample.toByteArray())
            File(outDir, "report.json").writeText(report.toString(2))
            Log.i("CameraOwnerTest", "Preview gate: $report")

            val video = stats.chunks[PreviewFrameType.VIDEO]?.get() ?: 0
            assertTrue("Expected live video, got $video chunks in $seconds s", video >= seconds * 15)
            assertTrue("No SPS observed", stats.sawSps)
            assertTrue("No IDR observed", stats.sawIdr)
            if (requireAudio) assertTrue("No AUDIO frames observed", (stats.chunks[PreviewFrameType.AUDIO]?.get() ?: 0) > 0)
        } finally {
            owner.stop()
            withTimeout(15_000) { owner.state.first { it.phase == CameraConnectionOwner.Phase.IDLE || it.phase == CameraConnectionOwner.Phase.FAILED || it.phase == CameraConnectionOwner.Phase.RELEASE_FAILED } }
            scope.cancel()
        }
    }
}
