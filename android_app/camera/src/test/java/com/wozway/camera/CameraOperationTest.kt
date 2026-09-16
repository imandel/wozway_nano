package com.wozway.camera

import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class CameraOperationTest {
    private class Session : CameraSession {
        var busy = false; var released = false
        override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {}
        override suspend fun connect() = CameraInfo("test-camera")
        override suspend fun release() { check(!busy); released = true }
    }
    @Test fun reservationRejectsConcurrentOperationsAndShutdown() = runTest {
        val s = Session(); val o = CameraConnectionOwner(backgroundScope, { s }); o.start(); runCurrent()
        assertTrue(o.execute("capture") { awaitCancellation() })
        assertFalse(o.execute("profile") {}); assertFalse(o.shutdown {})
        runCurrent(); assertEquals("capture", o.state.value.operation)
        assertTrue(o.cancelOperation("capture")); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.CONNECTED, o.state.value.phase); assertFalse(s.released)
        assertTrue(o.execute("again") {}); runCurrent(); assertNull(o.state.value.operation)
        o.stop(); runCurrent(); assertTrue(s.released)
    }
    @Test fun queuedCancellationNeverCallsSdk() = runTest {
        val s = Session(); val o = CameraConnectionOwner(backgroundScope, { s }); o.start(); runCurrent()
        var called = false
        o.execute("ingest") { called = true }; o.cancelOperation("ingest"); runCurrent()
        assertFalse(called); assertEquals(CameraConnectionOwner.Phase.CONNECTED, o.state.value.phase)
        assertNull(o.state.value.operation)
    }
    @Test fun timeoutAndRefusalKeepConnection() = runTest {
        val s = Session(); val o = CameraConnectionOwner(backgroundScope, { s }); o.start(); runCurrent()
        o.execute("slow", 50) { awaitCancellation() }; runCurrent(); advanceTimeBy(51); runCurrent()
        assertNotNull(o.state.value.error); assertNull(o.state.value.operation); assertFalse(s.released)
        o.execute("refuse") { error("unsafe capture") }; runCurrent()
        assertEquals("unsafe capture", o.state.value.error); assertEquals(CameraConnectionOwner.Phase.CONNECTED, o.state.value.phase)
    }
    @Test fun disconnectWaitsOperationCleanupBeforeSdkRelease() = runTest {
        val s = Session(); val o = CameraConnectionOwner(backgroundScope, { s }); o.start(); runCurrent()
        o.execute("ingest") {
            s.busy = true
            try { awaitCancellation() } finally { withContext(NonCancellable) { delay(10); s.busy = false } }
        }
        runCurrent(); o.stop(); runCurrent(); assertFalse(s.released)
        advanceTimeBy(11); runCurrent(); assertTrue(s.released); assertEquals(CameraConnectionOwner.Phase.IDLE, o.state.value.phase)
    }
    @Test fun awaitedOperationCancellationWaitsForNativeCleanup() = runTest {
        val s = Session(); val o = CameraConnectionOwner(backgroundScope, { s }); o.start(); runCurrent()
        val caller = launch { o.perform("start_session") {
            s.busy = true
            try { awaitCancellation() } finally { withContext(NonCancellable) { delay(10); s.busy = false } }
        } }
        runCurrent(); caller.cancel(); runCurrent(); assertFalse(caller.isCompleted); assertTrue(s.busy)
        advanceTimeBy(11); runCurrent(); assertTrue(caller.isCompleted); assertFalse(s.busy)
        o.perform("end_session") {}; assertEquals(CameraConnectionOwner.Phase.CONNECTED, o.state.value.phase)
    }

    @Test fun awaitedOperationPropagatesFailureAndDisconnectedQueueCannotHang() = runTest {
        val s = Session(); val o = CameraConnectionOwner(backgroundScope, { s }); o.start(); runCurrent()
        assertTrue(runCatching { o.perform("fail") { error("SDK refused") } }.isFailure)
        val caller = launch { runCatching { o.perform("queued") {} } }
        runCurrent(); o.stop(); runCurrent(); caller.join()
        assertTrue(s.released)
    }

    @Test fun disconnectedDoesNotRunAnOperationOrCreateSession() = runTest {
        var created = false; val o = CameraConnectionOwner(backgroundScope, { created = true; Session() })
        assertFalse(o.execute("capture") {}); assertFalse(o.cancelOperation("capture")); assertFalse(created)
    }
}
