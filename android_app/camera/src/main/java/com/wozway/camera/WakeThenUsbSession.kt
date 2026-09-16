package com.wozway.camera

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withTimeout

/** The SDK success callback means advertising started, not that the camera acknowledged wake. */
interface WakeBroadcast {
    suspend fun start()
    suspend fun release()
}

/** One owner's preparation phase. BLE only wakes; camera commands and preview stay on USB. */
class WakeThenUsbSession(
    private val expectedSerial: String?,
    private val usbReady: () -> Boolean,
    private val wakeFactory: (serial: String) -> WakeBroadcast,
    private val usbFactory: () -> CameraSession,
    private val wakeTimeoutMs: Long = 30_000,
) : CameraSession {
    private var wake: WakeBroadcast? = null
    private var usb: CameraSession? = null
    private var listener: ((Throwable?) -> Unit)? = null
    private var released = false

    override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {
        this.listener = listener
        usb?.onDisconnected(listener)
    }

    override suspend fun prepare(onWaking: () -> Unit) {
        check(!released)
        if (usbReady()) return
        val serial = requireNotNull(expectedSerial) { "Camera is off or USB unavailable; configure its serial before Bluetooth wake" }
        wakeName(serial) // Validate before creating any SDK resource or emitting a broadcast.
        onWaking()
        withTimeout(wakeTimeoutMs) {
            currentCoroutineContext().ensureActive()
            val broadcaster = wakeFactory(serial).also { wake = it }
            broadcaster.start()
            // Observe actual enumeration, not a settling sleep or advertising-success callback.
            while (!usbReady()) delay(100)
            currentCoroutineContext().ensureActive()
            broadcaster.release()
            wake = null
        }
    }

    override suspend fun connect(): CameraInfo {
        check(!released && wake == null) { "Wake cleanup must finish before USB connection" }
        currentCoroutineContext().ensureActive()
        check(usbReady()) { "Camera USB interface disappeared before connection" }
        val session = usbFactory().also { usb = it }
        session.onDisconnected(listener)
        return session.connect()
    }

    override val controls: CameraControls get() = checkNotNull(usb).controls

    override suspend fun openPreview(sink: PreviewSink): PreviewStream = checkNotNull(usb).openPreview(sink)

    override suspend fun checkCanShutdown(expectedSerial: String): CameraInfo = checkNotNull(usb).checkCanShutdown(expectedSerial)

    override suspend fun shutdown(expectedSerial: String, onIssuing: () -> Unit) = checkNotNull(usb).shutdown(expectedSerial, onIssuing)

    override suspend fun release() {
        if (released) return
        // Failed cleanup leaves the resource attached, so CameraConnectionOwner blocks restart.
        wake?.let { it.release(); wake = null }
        usb?.let { it.release(); usb = null }
        released = true
    }

    companion object {
        /** SDK 2.1.5 demo's RecentBleDevice contract: full serial's last six ASCII characters. */
        fun wakeName(serial: String): String {
            require(serial.matches(Regex("[A-Za-z0-9]{7,64}"))) { "A full camera serial is required for Bluetooth wake" }
            return serial.takeLast(6)
        }
    }
}
