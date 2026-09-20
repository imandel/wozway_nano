package com.wozway.camera

import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class UsbStartupRecoveryTest {
    private class Usb : CameraSession {
        var listener: ((Throwable?) -> Unit)? = null
        var retired: ((Throwable?) -> Unit)? = null
        var connectAction: suspend () -> CameraInfo = { CameraInfo("TEST123456", recording = true) }
        var releaseAction: suspend () -> Unit = {}
        var releases = 0
        override fun onDisconnected(listener: ((Throwable?) -> Unit)?) { this.listener = listener; if (listener != null) retired = listener }
        override suspend fun connect() = connectAction()
        override suspend fun release() { releases++; releaseAction() }
    }
    private fun session(create: () -> CameraSession, ready: () -> Boolean = { true }) = WakeThenUsbSession(
        "TEST123456", ready, { error("USB recovery must not wake") }, create,
        usbAttemptTimeoutMs = 100, retryDelayMs = 10)

    @Test fun stalledColdOpenGetsOneFreshInstanceOnlyAfterRelease() = runTest {
        val first = Usb().apply { connectAction = { awaitCancellation() } }
        val second = Usb(); var created = 0
        val s = session({ if (created++ == 0) first else { assertEquals(1, first.releases); second } })
        val task = async { s.connect() }; advanceUntilIdle()
        assertTrue(task.await().recording) // Connection never adopts or stops an existing capture.
        assertEquals(2, created); assertEquals(0, second.releases)
        var lost = 0; s.onDisconnected { lost++ }
        first.retired?.invoke(IllegalStateException("late callback")); assertEquals(0, lost)
        second.listener?.invoke(null); assertEquals(1, lost)
        s.release(); assertEquals(1, first.releases); assertEquals(1, second.releases)
    }
    @Test fun bothStallsEndWithSpecificFailureAndNoThirdAttempt() = runTest {
        val sessions = mutableListOf<Usb>()
        val s = session({ Usb().apply { connectAction = { awaitCancellation() }; sessions += this } })
        val result = async { runCatching { s.connect() } }; advanceUntilIdle()
        assertTrue(result.await().exceptionOrNull()!!.message!!.contains("two attempts"))
        s.release(); assertEquals(2, sessions.size); assertTrue(sessions.all { it.releases == 1 })
    }
    @Test fun outerDeadlineDoesNotBecomeRetryPermission() = runTest {
        val usb = Usb().apply { connectAction = { awaitCancellation() } }; var creates = 0
        val s = session({ creates++; usb })
        val result = async { runCatching { withTimeout(50) { s.connect() } } }; advanceUntilIdle()
        assertTrue(result.await().exceptionOrNull() is TimeoutCancellationException)
        s.release(); assertEquals(1, creates); assertEquals(1, usb.releases)
    }
    @Test fun releaseFailureBlocksNextInstanceAndOwnerRestart() = runTest {
        var creates = 0
        val usb = Usb().apply { connectAction = { awaitCancellation() }; releaseAction = { error("release unresolved") } }
        val owner = CameraConnectionOwner(backgroundScope, { session({ creates++; usb }) }, "TEST123456")
        owner.start(); runCurrent(); advanceTimeBy(101); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.RELEASE_FAILED, owner.state.value.phase)
        assertEquals(1, creates); assertFalse(owner.start())
    }
    @Test fun cancellationDuringReleaseWaitsAndNeverRetries() = runTest {
        val gate = CompletableDeferred<Unit>(); var creates = 0
        val usb = Usb().apply { connectAction = { awaitCancellation() }; releaseAction = { gate.await() } }
        val owner = CameraConnectionOwner(backgroundScope, { session({ creates++; usb }) }, "TEST123456")
        owner.start(); runCurrent(); advanceTimeBy(101); runCurrent(); owner.stop(); runCurrent()
        assertFalse(owner.start()); assertEquals(1, creates)
        gate.complete(Unit); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase); assertEquals(1, creates)
    }
    @Test fun detachAfterTimeoutDoesNotCreateAnotherUsbInstance() = runTest {
        var ready = true; var creates = 0
        val usb = Usb().apply { connectAction = { awaitCancellation() }; releaseAction = { ready = false } }
        val s = session({ creates++; usb }, { ready })
        val result = async { runCatching { s.connect() } }; advanceUntilIdle()
        assertTrue(result.await().isFailure); assertEquals(1, creates); s.release()
    }
    @Test fun explicitSdkErrorIsNotRetried() = runTest {
        var creates = 0; val usb = Usb().apply { connectAction = { error("permission denied") } }
        val s = session({ creates++; usb })
        assertTrue(runCatching { s.connect() }.isFailure); s.release(); assertEquals(1, creates)
    }
    @Test fun establishedDisconnectDoesNotStartRecovery() = runTest {
        var creates = 0; val usb = Usb()
        val owner = CameraConnectionOwner(backgroundScope, { session({ creates++; usb }) }, "TEST123456")
        owner.start(); runCurrent(); assertEquals(CameraConnectionOwner.Phase.CONNECTED, owner.state.value.phase)
        usb.listener?.invoke(null); runCurrent(); advanceTimeBy(500); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, owner.state.value.phase); assertEquals(1, creates)
    }
}
