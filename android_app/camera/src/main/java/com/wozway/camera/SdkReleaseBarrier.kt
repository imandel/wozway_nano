package com.wozway.camera

import com.arashivision.sdk.camera.api.CameraDevice
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.DelicateCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeoutOrNull

/**
 * SDK 2.1.5 release() only schedules destruction. A missing camera cannot ACK preview idle.
 * Observe the SDK's LOCAL teardown instead: destruction mutex released, owned jobs joined,
 * preview dispatch closed, and provider unbound. Never invoke a private teardown or replace a
 * listener/transport. The existing OS USB-handle barrier is ALSO required by the caller.
 *
 * Pinned read-only layout, covered by a layout test and consumer rules. Layout changes fail closed.
 * isActive/isConnected alone are not barriers: both change before/differ from actual destruction.
 */
internal object SdkReleaseBarrier {
    private fun field(type: String, name: String) = Class.forName(type, false, javaClass.classLoader)
        .getDeclaredField(name).apply { isAccessible = true }
    private val destroyed by lazy { field("com.arashivision.sdk.common.coroutine.BaseCoroutine", "isDestroyed") }
    private val mutex by lazy { field("com.arashivision.sdk.common.coroutine.BaseCoroutine", "mutex") }
    private val parent by lazy { field("com.arashivision.sdk.common.coroutine.BaseCoroutine", "parentJob") }
    private val dispatcher by lazy { field("com.arashivision.sdk.camera.service.preview.CameraPreviewService", "streamDispatcher") }
    private val channel by lazy { field("com.arashivision.sdk.camera.service.preview.PreviewStreamDispatcher", "channel") }
    private val usbCamera by lazy { field("com.arashivision.sdk.camera.provider.CameraModuleProviderImpl", "usbCamera") }

    /** Also used by the layout regression test, without initializing an SDK device/native code. */
    fun validateLayout() {
        check(destroyed.type == Boolean::class.javaPrimitiveType)
        check(Mutex::class.java.isAssignableFrom(mutex.type))
        check(Job::class.java.isAssignableFrom(parent.type))
        check(Channel::class.java.isAssignableFrom(channel.type))
        check(dispatcher.type.name == "com.arashivision.sdk.camera.service.preview.PreviewStreamDispatcher")
        check(usbCamera.type == CameraDevice::class.java)
    }

    @OptIn(ExperimentalCoroutinesApi::class, DelicateCoroutinesApi::class)
    suspend fun awaitReleased(device: CameraDevice) {
        validateLayout()
        val lock = mutex.get(device) as Mutex
        val job = parent.get(device) as Job
        val frames = channel.get(dispatcher.get(device.preview)) as Channel<*>
        awaitSdkRelease {
            if (!destroyed.getBoolean(device) || !lock.tryLock()) false
            else try {
                // unbind happens AFTER system/capture/preview/file/firmware destruction.
                job.isCompleted && frames.isClosedForSend && usbCamera.get(null) == null
            } finally { lock.unlock() }
        }
    }
}

internal suspend fun awaitSdkRelease(timeoutMs: Long = 10_000, complete: () -> Boolean) {
    check(withTimeoutOrNull(timeoutMs) {
        while (!complete()) delay(25)
        true
    } == true) { "SDK destruction unconfirmed; restart app before reconnecting" }
}

/** A failed preliminary close must not skip full release. Only a VERIFIED fallback supersedes it. */
internal suspend fun releaseCameraResources(
    closePreview: suspend () -> Unit,
    closeControls: () -> Unit,
    releaseDevice: () -> Unit,
    verifyReleased: suspend () -> Unit,
): Throwable? {
    var preliminary: Throwable? = null
    suspend fun preliminaryStep(action: suspend () -> Unit) {
        try { action() } catch (e: Exception) {
            val previous = preliminary
            if (previous == null) preliminary = e else if (previous !== e) previous.addSuppressed(e)
        }
    }
    preliminaryStep(closePreview)
    preliminaryStep { closeControls() }
    try {
        releaseDevice()
        verifyReleased()
    } catch (e: Exception) {
        preliminary?.takeIf { it !== e }?.let(e::addSuppressed)
        throw e
    }
    return preliminary
}
