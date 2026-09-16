package com.wozway.camera

import android.app.Application
import android.hardware.usb.UsbManager
import com.arashivision.sdk.camera.api.CameraDevice
import com.arashivision.sdk.camera.api.param.listener.DisconnectListener
import com.arashivision.sdk.camera.api.preview.CameraStreamListener
import com.arashivision.sdk.camera.api.preview.PreviewStreamFrame
import com.arashivision.sdk.camera.api.preview.PreviewStreamParamsUpdate
import com.arashivision.sdk.camera.api.preview.PreviewStreamType
import com.arashivision.sdk.camera.core.model.ConnectType
import com.arashivision.sdk.camera.core.model.FunctionMode
import com.arashivision.sdk.camera.core.model.option.SensorMode
import com.arashivision.sdk.camera.core.model.option.StorageData
import android.os.SystemClock
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** SDK 2.1.5 adapter. It never starts/stops recording or changes process-wide routing. */
class InstaUsbSession internal constructor(
    private val device: CameraDevice,
    private val application: Application? = null,
    private val sdkLease: AutoCloseable? = null,
) : CameraSession {
    private var disconnectListener: DisconnectListener? = null
    private var released = false
    private val preview = AtomicReference<SdkPreviewStream?>(null)

    override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {
        disconnectListener?.let { device.unregisterDisconnectListener(it) }
        disconnectListener = listener?.let { callback ->
            object : DisconnectListener {
                override fun onDisconnect(throwable: Throwable?) = callback(throwable)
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
            if (!device.capture.isWorking()) {
                device.capture.loadJson().getOrThrow()
                if (device.capture.lensType.getValue().getOrNull() != SensorMode.ALL) {
                    device.capture.lensType.setValue(SensorMode.ALL).getOrThrow()
                }
                if (device.capture.functionMode.getValue().getOrNull() != FunctionMode.VIDEO_NORMAL) {
                    device.capture.functionMode.setValue(FunctionMode.VIDEO_NORMAL).getOrThrow()
                }
            }
            device.preview.init(app)
            device.preview.registerCameraStreamListener(stream.listener)
            stream.registered = true
            device.preview.startStream()
            withTimeout(15_000) { stream.opened.await() }
            device.preview.requestStreamIframe()
            stream.open = true
            return stream
        } catch (error: Throwable) {
            withContext(NonCancellable) { stream.shutdown(notify = false) }
            throw if (error is PreviewException) error else PreviewException("Preview open failed: ${error.message}", error)
        }
    }

    private inner class SdkPreviewStream(private val sink: PreviewSink) : PreviewStream {
        val opened = CompletableDeferred<Unit>()
        val idle = CompletableDeferred<Unit>()
        @Volatile var registered = false
        @Volatile var open = false
        private val closing = AtomicBoolean(false)

        val listener = object : CameraStreamListener {
            override fun onOpening() {}
            override fun onOpened() { opened.complete(Unit) }
            override fun onIdle() {
                idle.complete(Unit)
                if (open && !closing.get()) { open = false; sink.onEnded(null) }
            }
            override fun onParamsChanged(update: PreviewStreamParamsUpdate) {
                sink.onParams(update.previewWidth, update.previewHeight, update.previewFps)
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

        override suspend fun close() = shutdown(notify = false)

        suspend fun shutdown(notify: Boolean) {
            if (!closing.compareAndSet(false, true)) return
            open = false
            if (registered) {
                runCatching { device.preview.stopStream() }
                withTimeoutOrNull(10_000) { idle.await() }
                runCatching { device.preview.unregisterCameraStreamListener(listener) }
                registered = false
            }
            preview.compareAndSet(this, null)
            if (notify) sink.onEnded(PreviewException("Session released"))
        }
    }

    override suspend fun release() {
        if (released) return
        preview.get()?.let { withContext(NonCancellable) { it.shutdown(notify = true) } }
        // release() includes disconnect; do not send a second disconnect command.
        // isConnected() reads a cached flag which can remain true after release destroys
        // the SDK's event collector. Never use that dead object as a teardown barrier.
        // Hardware tests check rapid reopen and eventual closure of process USB fds;
        // this API return alone is not proof that every private SDK worker has joined.
        device.release()
        released = true
        sdkLease?.close()
    }

    companion object {
        /** Rig path: the known X5 may be off; BLE prepares it, then the same owner takes USB. */
        fun createWithWake(application: Application, expectedSerial: String?): CameraSession = WakeThenUsbSession(
            expectedSerial = expectedSerial,
            usbReady = { usbReady(application) },
            wakeFactory = { InstaBleWake.create(application, it) },
            usbFactory = { create(application) },
        )

        /** Charging/bootstrap enumeration is not an SDK camera; reject multiple ready cameras. */
        fun usbReady(application: Application): Boolean {
            val count = application.getSystemService(UsbManager::class.java).deviceList.values.count {
                it.vendorId == 0x2e1a || it.vendorId == 0x4255
            }
            check(count <= 1) { "Multiple Insta360 USB cameras attached" }
            return count == 1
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
