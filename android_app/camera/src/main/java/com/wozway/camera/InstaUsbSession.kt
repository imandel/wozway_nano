package com.wozway.camera

import android.app.Application
import android.util.Log
import android.hardware.usb.UsbManager
import com.arashivision.sdk.camera.api.CameraDevice
import com.arashivision.sdk.camera.api.param.listener.DisconnectListener
import com.arashivision.sdk.camera.api.preview.CameraStreamListener
import com.arashivision.sdk.camera.api.preview.PreviewStreamFrame
import com.arashivision.sdk.camera.api.preview.PreviewStreamParamsUpdate
import com.arashivision.sdk.camera.core.model.photography.StreamResolution
import com.arashivision.sdk.camera.api.preview.PreviewStreamType
import com.arashivision.sdk.camera.core.model.ConnectType
import com.arashivision.sdk.camera.core.model.FunctionMode
import com.arashivision.sdk.camera.core.model.option.SensorMode
import com.arashivision.sdk.camera.core.model.option.StorageData
import android.os.SystemClock
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** SDK 2.1.5 adapter. It never starts/stops recording or changes process-wide routing. */
class InstaUsbSession internal constructor(
    private val device: CameraDevice,
    private val application: Application? = null,
    private val sdkLease: AutoCloseable? = null,
    /** Packed dual-fisheye preview size. Bigger frames cost phone decode/encode and uplink. */
    private val previewResolution: StreamResolution = StreamResolution.STREAM_1920_960_30FPS,
) : CameraSession {
    private var disconnectListener: DisconnectListener? = null
    @Volatile private var released = false
    private var nativeReleased = false
    private val releaseMutex = Mutex()
    private val preview = AtomicReference<SdkPreviewStream?>(null)
    private val operational = lazy { InstaCameraControls(device, { preview.get() != null }, { released }) }
    override val controls: CameraControls get() = operational.value

    override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {
        disconnectListener?.let { device.unregisterDisconnectListener(it) }
        disconnectListener = listener?.let { callback ->
            object : DisconnectListener {
                override fun onDisconnect(throwable: Throwable?) {
                    Log.w("InstaUsbSession", "Camera disconnected: ${throwable?.javaClass?.simpleName ?: "SDK callback"}")
                    callback(throwable)
                }
            }
        }
        disconnectListener?.let { device.registerDisconnectListener(it) }
    }

    override suspend fun connect(): CameraInfo {
        device.connectUsb().getOrThrow()
        val serial = device.system.getSerialNumber().getOrThrow()
        val storage = device.system.getStorageDataList().getOrNull()?.firstOrNull {
            it.fileLocation == StorageData.FileLocation.SD || it.fileLocation == StorageData.FileLocation.CAMERA
        }
        return CameraInfo(
            serial = serial,
            firmware = device.system.getFirmwareRevision().getOrNull(),
            recording = device.capture.isWorking(),
            sdFreeBytes = storage?.free,
        )
    }

    override suspend fun openPreview(sink: PreviewSink): PreviewStream {
        val app = checkNotNull(application) { "Preview requires the application context" }
        check(!released) { "Session released" }
        val stream = SdkPreviewStream(sink)
        check(preview.compareAndSet(null, stream)) { "A preview stream is already open on this session" }
        try {
            // Preview must be record-compatible: panoramic sensors, normal video mode.
            // Never change modes under an active recording; the camera decides what it can stream.
            val capture = ShutdownCaptureGuard.fetch(SdkCaptureTransport.contextFrom(device).transport.events,
                SdkCaptureTransport.contextFrom(device).transport::fetchCaptureState)
            check(capture.unknownFields.size == 0) { "Preview refused: capture state unknown" }
            if (capture.state == insta360.messages.CameraCaptureState.NOT_CAPTURE &&
                capture.capture_submode == insta360.messages.CaptureStateSubmode.get_capture_state_submod_null) {
                device.capture.loadJson().getOrThrow()
                if (device.capture.lensType.getValue().getOrNull() != SensorMode.ALL) {
                    device.capture.lensType.setValue(SensorMode.ALL).getOrThrow()
                }
                if (device.capture.functionMode.getValue().getOrNull() != FunctionMode.VIDEO_NORMAL) {
                    device.capture.functionMode.setValue(FunctionMode.VIDEO_NORMAL).getOrThrow()
                }
            }
            sink.onGyroProfile(cameraGyroProfile(
                device.system.getCameraType().getOrNull()?.name,
                device.system.getFirmwareRevision().getOrNull(),
                device.capture.lensType.getValue().getOrNull() == SensorMode.ALL,
                device.capture.functionMode.getValue().getOrNull() == FunctionMode.VIDEO_NORMAL))
            device.preview.init(app)
            device.preview.registerCameraStreamListener(stream.listener)
            stream.registered = true
            // Both fisheyes arrive packed in one frame, so the stream is 2:1. Falling back to the
            // camera's default is fine; refusing to start because a resolution was rejected is not.
            runCatching {
                val params = device.preview.getPreviewParams().getOrNull()
                if (params != null) {
                    params.firstStream = previewResolution
                    Log.i("InstaUsbSession", "Preview stream requested: $previewResolution")
                }
            }.onFailure { Log.w("InstaUsbSession", "Preview resolution not settable: ${it.message}") }
            device.preview.startStream()
            withTimeout(15_000) { stream.opened.await() }
            device.preview.requestStreamIframe()
            stream.open = true
            return stream
        } catch (error: Throwable) {
            withContext(NonCancellable) {
                try { stream.shutdown(notify = false) }
                catch (cleanup: Exception) { if (cleanup !== error) error.addSuppressed(cleanup) }
            }
            throw if (error is PreviewException) error else PreviewException("Preview open failed: ${error.message}", error)
        }
    }

    private inner class SdkPreviewStream(private val sink: PreviewSink) : PreviewStream {
        val opened = CompletableDeferred<Unit>()
        val idle = CompletableDeferred<Unit>()
        @Volatile var registered = false
        @Volatile var open = false
        private val closing = AtomicBoolean(false)
        private val closed = CompletableDeferred<Unit>()

        val listener = object : CameraStreamListener {
            override fun onOpening() {}
            override fun onOpened() { opened.complete(Unit) }
            override fun onIdle() {
                idle.complete(Unit)
                if (open && !closing.get()) { open = false; sink.onEnded(null) }
            }
            override fun onParamsChanged(update: PreviewStreamParamsUpdate) {
                sink.onParams(update.previewWidth, update.previewHeight, update.previewFps)
                runCatching {
                    val offsets = update.offsetData
                    val crop = update.windowCropInfo
                    sink.onCalibration(PreviewCalibration(
                        offsetV1 = offsets?.offsetV1, offsetV2 = offsets?.offsetV2,
                        offsetV3 = offsets?.offsetV3, offsetV6 = offsets?.offsetV6,
                        state = offsets?.offsetState ?: -1, detectedType = offsets?.offsetDetectedType ?: -1,
                        srcWidth = crop?.src_width ?: 0, srcHeight = crop?.src_height ?: 0,
                        dstWidth = crop?.dst_width ?: 0, dstHeight = crop?.dst_height ?: 0,
                        cropOffsetX = crop?.crop_offset_x ?: 0, cropOffsetY = crop?.crop_offset_y ?: 0,
                        stabOffset = update.stabOffset, previewWidth = update.previewWidth,
                        previewHeight = update.previewHeight, previewFps = update.previewFps))
                }
            }
            override fun onStreamDataNotify(frame: PreviewStreamFrame) {
                if (!open || closing.get()) return
                val type = when (frame.type) {
                    PreviewStreamType.VIDEO, PreviewStreamType.VIDEO_L, PreviewStreamType.VIDEO_R -> PreviewFrameType.VIDEO
                    PreviewStreamType.AUDIO -> PreviewFrameType.AUDIO
                    PreviewStreamType.GYRO -> PreviewFrameType.GYRO
                    else -> PreviewFrameType.OTHER
                }
                // The SDK may reuse its buffer after the callback returns; hand the sink its own copy.
                sink.onFrame(PreviewFrame(type, frame.data.copyOf(), frame.timestamp, SystemClock.elapsedRealtimeNanos()))
            }
        }

        override fun requestKeyframe() { if (open) device.preview.requestStreamIframe() }

        override suspend fun close() {
            // Full SDK destruction is a stronger barrier than the camera's missing idle ACK.
            // Streaming can retry ONLY this old preview close after the session releases.
            if (!released) shutdown(notify = false)
        }

        suspend fun shutdown(notify: Boolean) {
            if (released) return
            if (!closing.compareAndSet(false, true)) { closed.await(); return }
            open = false
            try {
                withContext(NonCancellable) {
                    if (registered) {
                        verifyPreviewCleanup(
                            stop = { device.preview.stopStream() },
                            awaitIdle = { withTimeout(10_000) { idle.await() } },
                            unregister = { device.preview.unregisterCameraStreamListener(listener) })
                        registered = false
                    }
                    preview.compareAndSet(this@SdkPreviewStream, null)
                }
                closed.complete(Unit)
                if (notify) sink.onEnded(PreviewException("Session released"))
            } catch (e: Exception) {
                closed.completeExceptionally(e)
                throw e // Keep the preview reserved: another start must not overlap uncertain cleanup.
            }
        }
    }

    override suspend fun checkCanShutdown(expectedSerial: String): CameraInfo = withTimeout(10_000) {
        check(!released) { "Session released" }
        val system = device.system
        val serial = system.fetchSerialNumber().getOrThrow()
        check(serial.isNotBlank() && serial == expectedSerial) { "Unexpected camera identity" }
        val battery = system.fetchBatteryData().getOrThrow()
        // X5 can report scale=0. Read power state, but do not invent a percentage or block
        // an idle-camera power-off solely for that SDK limitation (there is no low-battery gate).
        val storage = system.fetchStorageDataList().getOrThrow().firstOrNull {
            it.fileLocation == StorageData.FileLocation.SD || it.fileLocation == StorageData.FileLocation.CAMERA
        }
        // Last query before returning. Cached isWorking() can silently turn query failure into idle.
        ShutdownCaptureGuard.requireIdle(device)
        CameraInfo(serial, system.getFirmwareRevision().getOrNull(), recording = false,
            sdFreeBytes = storage?.free, batteryPercent = verifiedBatteryPercent(battery.level, battery.scale))
    }

    override suspend fun shutdown(expectedSerial: String, onIssuing: () -> Unit) {
        val app = checkNotNull(application) { "Shutdown requires USB enumeration checks" }
        check(preview.get() == null) { "Close preview before camera shutdown" }
        check(usbReady(app)) { "Camera USB interface unavailable" }
        checkCanShutdown(expectedSerial) // Repeat after media teardown, never reuse the earlier idle snapshot.
        currentCoroutineContext().ensureActive()
        onIssuing()
        device.system.shutdown() // Public SDK command. No stop-capture or forced power cut.
        withTimeout(15_000) {
            while (usbReady(app)) delay(100)
        }
        // USB disappearance is our observable completion, not a measurement of power consumption.
    }

    override suspend fun release() = withContext(NonCancellable) {
        releaseMutex.withLock {
            if (released) return@withLock
            val preliminary = releaseCameraResources(
                closePreview = { preview.get()?.shutdown(notify = true) },
                closeControls = { if (operational.isInitialized()) operational.value.close() },
                releaseDevice = {
                    // Includes disconnect. Even a preview-idle timeout MUST reach full SDK release.
                    if (!nativeReleased) { device.release(); nativeReleased = true }
                },
                verifyReleased = {
                    if (application != null) {
                        SdkReleaseBarrier.awaitReleased(device)
                        verifyUsbRelease {
                            val entries = java.io.File("/proc/self/fd").list() ?: error("Native USB descriptor inspection unavailable")
                            entries.mapNotNull { name ->
                                try { android.system.Os.readlink("/proc/self/fd/$name") }
                                catch (e: android.system.ErrnoException) {
                                    if (e.errno == android.system.OsConstants.ENOENT) null
                                    else throw IllegalStateException("Native USB descriptor inspection unavailable", e)
                                }
                            }
                        }
                    }
                })
            preview.set(null)
            released = true
            sdkLease?.close()
            if (preliminary != null) Log.w("InstaUsbSession", "Preview close failed; full SDK and USB release verified", preliminary)
        }
    }

    companion object {
        internal fun verifiedBatteryPercent(level: Int, scale: Int): Int? =
            if (scale > 0 && level in 0..scale) (level.toLong() * 100 / scale).toInt() else null

        /** Rig path: the known X5 may be off; BLE prepares it, then the same owner takes USB. */
        fun createWithWake(application: Application, expectedSerial: String?): CameraSession = WakeThenUsbSession(
            expectedSerial = expectedSerial,
            usbReady = { usbReady(application) },
            wakeFactory = { InstaBleWake.create(application, it) },
            usbFactory = { create(application) },
            onUsbRetry = { Log.w("InstaUsbSession", "USB handshake stalled; previous SDK released; retrying startup once") },
        )

        /** Physical enumeration is not proof that the camera protocol is connected or healthy. */
        fun usbPresence(application: Application): String = runCatching {
            when (application.getSystemService(UsbManager::class.java).deviceList.values.count {
                it.vendorId == 0x2e1a || it.vendorId == 0x4255
            }) { 0 -> "absent"; 1 -> "present"; else -> "multiple" }
        }.getOrDefault("unknown")

        fun usbReady(application: Application): Boolean {
            val presence = usbPresence(application)
            check(presence != "multiple") { "Multiple Insta360 USB cameras attached" }
            check(presence != "unknown") { "Camera USB presence unavailable" }
            return presence == "present"
        }

        fun create(application: Application): InstaUsbSession {
            check(usbReady(application)) { "Exactly one Insta360 USB camera must be attached" }
            val lease = InstaSdkLease.acquire(application)
            try {
                return InstaUsbSession(CameraDevice.get(ConnectType.USB), application, lease)
            } catch (error: Throwable) {
                lease.close()
                throw error
            }
        }
    }
}
