package com.wozway.camera

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.withContext
import kotlinx.coroutines.NonCancellable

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
    private val usbAttemptTimeoutMs: Long = 20_000,
    private val retryDelayMs: Long = 500,
    private val onUsbRetry: () -> Unit = {},
) : CameraSession {
    private var wake: WakeBroadcast? = null
    @Volatile private var usb: CameraSession? = null
    @Volatile private var listener: ((Throwable?) -> Unit)? = null
    private var released = false
    @Volatile private var acceptingCallbacks = false

    override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {
        this.listener = listener
        // Per-USB callbacks below reject retired SDK instances, including late release callbacks.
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
        // A cold SDK USB open can succeed at the OS level but never synchronize its protocol.
        // Retry startup ONCE, with a fresh SDK instance, only after the timed-out one releases.
        // Never retry an established connection, an explicit SDK error, or parent cancellation.
        repeat(2) { attempt ->
            check(usbReady()) { "Camera USB interface disappeared before connection" }
            val session = usbFactory().also { usb = it }
            acceptingCallbacks = true
            session.onDisconnected { error ->
                if (acceptingCallbacks && usb === session) listener?.invoke(error)
            }
            val info = withTimeoutOrNull(usbAttemptTimeoutMs) { session.connect() }
            currentCoroutineContext().ensureActive()
            if (info != null) return info
            withContext(NonCancellable) { releaseUsb() }
            currentCoroutineContext().ensureActive()
            if (attempt == 1) error("Camera USB detected, but SDK handshake timed out after two attempts")
            onUsbRetry()
            delay(retryDelayMs)
        }
        error("Camera connection unavailable")
    }

    override val controls: CameraControls get() = checkNotNull(usb).controls

    override suspend fun openPreview(sink: PreviewSink): PreviewStream = checkNotNull(usb).openPreview(sink)

    override suspend fun checkCanShutdown(expectedSerial: String): CameraInfo = checkNotNull(usb).checkCanShutdown(expectedSerial)

    override suspend fun shutdown(expectedSerial: String, onIssuing: () -> Unit) = checkNotNull(usb).shutdown(expectedSerial, onIssuing)

    private suspend fun releaseUsb() {
        val session = usb ?: return
        acceptingCallbacks = false
        var failure: Exception? = null
        try { session.onDisconnected(null) } catch (e: Exception) { failure = e }
        try { session.release(); usb = null } catch (e: Exception) {
            if (failure == null) failure = e else failure.addSuppressed(e)
        }
        failure?.let { throw it }
    }

    override suspend fun release() {
        if (released) return
        // Failed cleanup leaves the resource attached, so CameraConnectionOwner blocks restart.
        wake?.let { it.release(); wake = null }
        releaseUsb()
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
