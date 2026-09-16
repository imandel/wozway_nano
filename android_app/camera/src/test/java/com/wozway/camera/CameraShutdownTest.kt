package com.wozway.camera

import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine

@OptIn(ExperimentalCoroutinesApi::class)
class CameraShutdownTest {
    private class Session : CameraSession {
        var listener: ((Throwable?) -> Unit)? = null
        val events = mutableListOf<String>()
        var checkAction: suspend () -> Unit = {}
        var shutdownAction: suspend (() -> Unit) -> Unit = { issue -> issue(); listener?.invoke(null) }
        var releaseAction: suspend () -> Unit = {}
        override fun onDisconnected(listener: ((Throwable?) -> Unit)?) { this.listener = listener }
        override suspend fun connect() = CameraInfo("test-camera")
        override suspend fun checkCanShutdown(expectedSerial: String): CameraInfo {
            assertEquals("test-camera", expectedSerial); events.add("check"); checkAction()
            return CameraInfo("test-camera", sdFreeBytes = 1000, batteryPercent = 80)
        }
        override suspend fun shutdown(expectedSerial: String, onIssuing: () -> Unit) {
            assertEquals("test-camera", expectedSerial); events.add("shutdown"); shutdownAction(onIssuing)
        }
        override suspend fun release() { events.add("release"); releaseAction() }
    }

    @Test fun idleShutdownOwnsChecksMediaCommandDisconnectAndRelease() = runTest {
        val s = Session(); val owner = CameraConnectionOwner(backgroundScope, { s })
        owner.start(); runCurrent()
        assertTrue(owner.shutdown { s.events.add("media") })
        assertEquals(CameraConnectionOwner.Phase.SHUTTING_DOWN, owner.state.value.phase)
        assertNull(owner.connectedSession()); assertFalse(owner.start()); assertFalse(owner.shutdown {})
        runCurrent()
        assertEquals(listOf("check", "media", "shutdown", "release"), s.events)
        assertEquals(CameraConnectionOwner.Phase.SHUTDOWN, owner.state.value.phase)
        assertTrue(owner.start()); runCurrent(); assertEquals(CameraConnectionOwner.Phase.CONNECTED, owner.state.value.phase)
        owner.stop(); runCurrent()
    }

    @Test fun refusesWithoutConnectedCameraAndNeverCreatesOrWakesOne() = runTest {
        var created = false
        val owner = CameraConnectionOwner(backgroundScope, { created = true; Session() })
        assertFalse(owner.shutdown {}); runCurrent(); assertFalse(created)
        assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase); assertNotNull(owner.state.value.error)
    }

    @Test fun activeOrUnknownCaptureRefusalKeepsConnectionAndMediaUntouched() = runTest {
        val s = Session(); s.checkAction = { error("capture active or unknown") }
        val owner = CameraConnectionOwner(backgroundScope, { s }); owner.start(); runCurrent()
        owner.shutdown { s.events.add("media") }; runCurrent()
        assertEquals(listOf("check"), s.events)
        assertEquals(CameraConnectionOwner.Phase.CONNECTED, owner.state.value.phase)
        assertTrue(owner.state.value.error!!.contains("capture active or unknown"))
        s.checkAction = {}; assertTrue(owner.shutdown {}); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.SHUTDOWN, owner.state.value.phase)
    }

    @Test fun failedMediaCleanupRefusesPowerOff() = runTest {
        val s = Session(); val owner = CameraConnectionOwner(backgroundScope, { s })
        owner.start(); runCurrent(); owner.shutdown { error("media unresolved") }; runCurrent()
        assertEquals(listOf("check"), s.events)
        assertEquals(CameraConnectionOwner.Phase.CONNECTED, owner.state.value.phase)
        assertTrue(owner.state.value.error!!.contains("media unresolved")); owner.stop(); runCurrent()
    }

    @Test fun waitsForMediaCleanupBeforeIssuingShutdown() = runTest {
        val gate = CompletableDeferred<Unit>(); val s = Session()
        val owner = CameraConnectionOwner(backgroundScope, { s }); owner.start(); runCurrent()
        owner.shutdown { gate.await() }; runCurrent(); assertEquals(listOf("check"), s.events)
        assertFalse(owner.start()); assertNull(owner.connectedSession())
        gate.complete(Unit); runCurrent(); assertEquals(CameraConnectionOwner.Phase.SHUTDOWN, owner.state.value.phase)
    }

    @Test fun secondIdleCheckCanRefuseAfterMediaCleanup() = runTest {
        val s = Session(); s.shutdownAction = { error("capture started during media teardown") }
        val owner = CameraConnectionOwner(backgroundScope, { s }); owner.start(); runCurrent()
        owner.shutdown {}; runCurrent()
        assertEquals(CameraConnectionOwner.Phase.CONNECTED, owner.state.value.phase)
        assertFalse(s.events.contains("release")); owner.stop(); runCurrent()
    }

    @Test fun stopBeforeShutdownDispatchSendsNoPowerCommand() = runTest {
        val s = Session(); val owner = CameraConnectionOwner(backgroundScope, { s })
        owner.start(); runCurrent(); owner.shutdown {}; owner.stop(); runCurrent()
        assertEquals(listOf("release"), s.events); assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase)
    }

    @Test fun stopWaitsForLateCheckAndNeverPowersOffAfterCancellation() = runTest {
        val s = Session(); lateinit var finish: () -> Unit
        s.checkAction = { suspendCoroutine { c -> finish = { c.resume(Unit) } } }
        val owner = CameraConnectionOwner(backgroundScope, { s }); owner.start(); runCurrent()
        owner.shutdown {}; runCurrent(); owner.stop(); runCurrent()
        assertEquals(listOf("check"), s.events); assertFalse(owner.start())
        finish(); runCurrent(); assertEquals(listOf("check", "release"), s.events)
        assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase)
    }

    @Test fun missingUsbDisappearanceIsFailureNotShutdownAndIsNotRetried() = runTest {
        val s = Session(); s.shutdownAction = { it(); awaitCancellation() }
        val owner = CameraConnectionOwner(backgroundScope, { s }, shutdownTimeoutMs = 100)
        owner.start(); runCurrent(); owner.shutdown {}; runCurrent(); advanceTimeBy(101); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, owner.state.value.phase)
        assertNotNull(owner.state.value.error); assertEquals(1, s.events.count { it == "shutdown" })
        assertEquals(1, s.events.count { it == "release" })
    }

    @Test fun preflightTimeoutRefusesWithoutDisconnectingOrSending() = runTest {
        val s = Session(); s.checkAction = { awaitCancellation() }
        val owner = CameraConnectionOwner(backgroundScope, { s }, shutdownTimeoutMs = 100)
        owner.start(); runCurrent(); owner.shutdown {}; runCurrent(); advanceTimeBy(101); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.CONNECTED, owner.state.value.phase)
        assertEquals(listOf("check"), s.events); owner.stop(); runCurrent()
    }

    @Test fun shutdownCleanupFailureBlocksReconnectAndDoesNotReportSuccess() = runTest {
        val s = Session(); s.releaseAction = { error("USB release stuck") }
        val owner = CameraConnectionOwner(backgroundScope, { s }); owner.start(); runCurrent()
        owner.shutdown {}; runCurrent()
        assertEquals(CameraConnectionOwner.Phase.RELEASE_FAILED, owner.state.value.phase); assertFalse(owner.start())
    }

    @Test fun unexpectedDisconnectDuringPreflightIsFailure() = runTest {
        val s = Session(); s.checkAction = { awaitCancellation() }
        val owner = CameraConnectionOwner(backgroundScope, { s }); owner.start(); runCurrent()
        owner.shutdown {}; runCurrent(); s.listener!!(IllegalStateException("USB lost")); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, owner.state.value.phase)
        assertEquals(listOf("check", "release"), s.events)
    }

    @Test fun parentCancellationCannotIssueDelayedShutdown() = runTest {
        val parent = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val s = Session(); val owner = CameraConnectionOwner(parent, { s }); owner.start(); runCurrent()
        owner.shutdown { awaitCancellation() }; runCurrent(); parent.cancel(); runCurrent()
        assertEquals(listOf("check", "release"), s.events)
    }
}
