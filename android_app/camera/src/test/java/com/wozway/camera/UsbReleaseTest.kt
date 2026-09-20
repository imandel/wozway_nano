package com.wozway.camera
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test
@OptIn(ExperimentalCoroutinesApi::class)
class UsbReleaseTest {
    @Test fun waitsForActualLiveHandlesRatherThanSdkReleaseAcknowledgement() = runTest {
        var links = listOf("/dev/bus/usb/002/003")
        val task = async { verifyUsbRelease { links } }; runCurrent()
        assertFalse(task.isCompleted)
        links = listOf("socket:[123]", "/dev/bus/usb/002/009 (deleted)")
        advanceTimeBy(51); runCurrent(); task.await()
    }
    @Test fun liveHandleDeadlineFailsClosed() = runTest {
        val result = async { runCatching { verifyUsbRelease(100) { listOf("/dev/bus/usb/002/003") } } }
        advanceUntilIdle()
        assertEquals("Native USB cleanup unconfirmed", result.await().exceptionOrNull()?.message)
    }
    @Test fun unreadableInspectionCannotProveRelease() = runTest {
        assertTrue(runCatching { verifyUsbRelease { error("permission denied") } }.isFailure)
    }
    @Test fun externalCancellationCannotBecomeSuccess() = runTest {
        val result = async { runCatching { withTimeout(25) { verifyUsbRelease { listOf("/dev/bus/usb/002/003") } } } }
        advanceUntilIdle(); assertTrue(result.await().exceptionOrNull() is TimeoutCancellationException)
    }
}
