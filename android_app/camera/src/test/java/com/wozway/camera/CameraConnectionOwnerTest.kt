package com.wozway.camera

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.coroutines.suspendCoroutine

@OptIn(ExperimentalCoroutinesApi::class)
class CameraConnectionOwnerTest {
    private val info = CameraInfo("test-camera")
    private class Fake(
        val connectAction: suspend () -> CameraInfo = { CameraInfo("test-camera") },
        val releaseAction: suspend () -> Unit = {},
    ) : CameraSession {
        var connects = 0
        var releases = 0
        var listener: ((Throwable?) -> Unit)? = null
        var failListenerRemoval = false
        override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {
            if (listener == null && failListenerRemoval) error("Listener removal failed")
            this.listener = listener
        }
        override suspend fun connect(): CameraInfo { connects++; return connectAction() }
        override suspend fun release() { releases++; releaseAction() }
    }

    /** A wake leaves the camera hunting for Wi-Fi; connecting turns that radio off, best effort. */
    @Test fun connectionTurnsTheCamerasWifiOffWithoutMakingItAConnectionRequirement() = runTest {
        var disabled = 0
        val controls = object : CameraControls by FakeControls() { override suspend fun disableCameraWifi() { disabled++ } }
        val refusing = object : CameraControls by FakeControls() { override suspend fun disableCameraWifi() = error("camera refused") }
        for (c in listOf(controls, refusing)) {
            val owner = CameraConnectionOwner(backgroundScope, {
                object : CameraSession {
                    override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {}
                    override suspend fun connect() = CameraInfo("test-camera")
                    override suspend fun release() {}
                    override val controls: CameraControls get() = c
                }
            }, "test-camera")
            assertTrue(owner.start()); runCurrent()
            assertEquals(CameraConnectionOwner.Phase.CONNECTED, owner.state.value.phase)
            owner.stop(); runCurrent()
        }
        assertEquals(1, disabled)
    }

    @Test fun connectStopAndReopen() = runTest {
        val sessions = mutableListOf<Fake>()
        val owner = CameraConnectionOwner(backgroundScope, { Fake().also(sessions::add) }, "test-camera")
        repeat(3) {
            assertTrue(owner.start()); runCurrent()
            assertEquals(CameraConnectionOwner.Phase.CONNECTED, owner.state.value.phase)
            assertEquals(info, owner.state.value.camera)
            assertFalse(owner.start())
            assertEquals(CameraConnectionOwner.Phase.CONNECTED, owner.stop()); runCurrent()
            assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase)
        }
        assertEquals(3, sessions.size)
        assertTrue(sessions.all { it.connects == 1 && it.releases == 1 })
    }

    @Test fun stopBeforeDispatchCannotAutostart() = runTest {
        var factories = 0
        val owner = CameraConnectionOwner(backgroundScope, { factories++; Fake() })
        assertTrue(owner.start()); assertEquals(CameraConnectionOwner.Phase.CONNECTING, owner.stop()); runCurrent()
        assertEquals(0, factories)
        assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase)
    }

    @Test fun duplicatePendingStartsHaveOneOwner() = runTest {
        val fake = Fake(connectAction = { awaitCancellation() })
        val owner = CameraConnectionOwner(backgroundScope, { fake })
        assertTrue(owner.start()); runCurrent(); assertFalse(owner.start())
        assertEquals(1, fake.connects)
        assertEquals(CameraConnectionOwner.Phase.CONNECTING, owner.stop()); runCurrent()
        assertEquals(1, fake.releases)
        assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase)
    }

    @Test fun lateNonCancellableSuccessCannotBecomeConnectedAfterStop() = runTest {
        lateinit var finish: () -> Unit
        val fake = Fake(connectAction = { suspendCoroutine { c -> finish = { c.resume(info) } } })
        val owner = CameraConnectionOwner(backgroundScope, { fake })
        owner.start(); runCurrent(); owner.stop(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.STOPPING, owner.state.value.phase)
        assertFalse(owner.start()); assertEquals(0, fake.releases)
        finish(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase)
        assertEquals(1, fake.releases)
    }

    @Test fun lateErrorAfterStopDoesNotUndoAnIntentionalStop() = runTest {
        lateinit var fail: () -> Unit
        val fake = Fake(connectAction = { suspendCoroutine { c -> fail = { c.resumeWithException(IllegalStateException("Late USB failure")) } } })
        val owner = CameraConnectionOwner(backgroundScope, { fake })
        owner.start(); runCurrent(); owner.stop(); runCurrent()
        fail(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase)
        assertEquals(1, fake.releases)
    }

    @Test fun timeoutReleasesAndReportsFailure() = runTest {
        val fake = Fake(connectAction = { awaitCancellation() })
        val owner = CameraConnectionOwner(backgroundScope, { fake }, startupTimeoutMs = 100)
        owner.start(); runCurrent(); advanceTimeBy(101); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, owner.state.value.phase)
        assertNotNull(owner.state.value.error); assertEquals(1, fake.releases)
    }

    @Test fun connectionErrorIsNotAConnectedState() = runTest {
        val fake = Fake(connectAction = { error("USB setup failed") })
        val owner = CameraConnectionOwner(backgroundScope, { fake })
        owner.start(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, owner.state.value.phase)
        assertEquals("USB setup failed", owner.state.value.error); assertEquals(1, fake.releases)
    }

    @Test fun factoryErrorDoesNotStrandTheOwner() = runTest {
        val owner = CameraConnectionOwner(backgroundScope, { error("No USB camera") })
        owner.start(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, owner.state.value.phase)
        assertTrue(owner.start()); runCurrent()
    }

    @Test fun stopWaitsForCleanupInsteadOfAllowingAnotherStart() = runTest {
        val gate = CompletableDeferred<Unit>()
        val fake = Fake(releaseAction = { gate.await() })
        val owner = CameraConnectionOwner(backgroundScope, { fake })
        owner.start(); runCurrent(); owner.stop(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.STOPPING, owner.state.value.phase)
        assertFalse(owner.start())
        gate.complete(Unit); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase)
    }

    @Test fun failedReleaseRetainsOwnershipAndBlocksRestart() = runTest {
        val fake = Fake(releaseAction = { error("Native cleanup unresolved") })
        val owner = CameraConnectionOwner(backgroundScope, { fake })
        owner.start(); runCurrent(); owner.stop(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.RELEASE_FAILED, owner.state.value.phase)
        assertFalse(owner.start()); owner.stop(); assertFalse(owner.start())
        assertEquals(1, fake.releases)
    }

    @Test fun disconnectIsReportedWithoutImplicitReconnect() = runTest {
        val fake = Fake()
        val owner = CameraConnectionOwner(backgroundScope, { fake })
        owner.start(); runCurrent(); fake.listener!!(IllegalStateException("USB lost")); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, owner.state.value.phase)
        assertEquals("USB lost", owner.state.value.error)
        assertEquals(1, fake.connects); assertEquals(1, fake.releases)
    }

    @Test fun oldCallbacksCannotCancelANewerConnection() = runTest {
        val sessions = mutableListOf<Fake>()
        val owner = CameraConnectionOwner(backgroundScope, { Fake().also(sessions::add) })
        owner.start(); runCurrent(); val stale = sessions[0].listener!!
        owner.stop(); runCurrent(); owner.start(); runCurrent()
        stale(IllegalStateException("Old connection")); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.CONNECTED, owner.state.value.phase)
        assertEquals(0, sessions[1].releases)
    }

    @Test fun disconnectReasonSurvivesASecondaryCleanupFailure() = runTest {
        val fake = Fake(releaseAction = { error("preview cleanup failed") })
        val owner = CameraConnectionOwner(backgroundScope, { fake })
        owner.start(); runCurrent(); fake.listener!!(IllegalStateException("USB bus removed")); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.RELEASE_FAILED, owner.state.value.phase)
        assertTrue(owner.state.value.error!!.contains("USB bus removed"))
        assertTrue(owner.state.value.error!!.contains("preview cleanup failed"))
        assertFalse(owner.start())
    }

    @Test fun automaticUsbOnlyFactoryCannotFallThroughToWakeFactory() = runTest {
        val direct = Fake(); var wakes = 0
        val owner = CameraConnectionOwner(backgroundScope, { wakes++; Fake() })
        assertTrue(owner.start { direct }); runCurrent()
        assertEquals(1, direct.connects); assertEquals(0, wakes)
        assertFalse(owner.start { error("must not allocate competing SDK") })
        owner.stop(); runCurrent(); assertTrue(owner.start()); runCurrent(); assertEquals(1, wakes)
    }

    @Test fun unexpectedCameraIdentityIsRejected() = runTest {
        val fake = Fake()
        val owner = CameraConnectionOwner(backgroundScope, { fake }, expectedSerial = "different-camera")
        owner.start(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, owner.state.value.phase)
        assertEquals(1, fake.releases)
    }

    @Test fun scopeCancellationStillReleasesTheConnection() = runTest {
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        val fake = Fake()
        val owner = CameraConnectionOwner(scope, { fake })
        owner.start(); runCurrent(); scope.cancel(); runCurrent()
        assertEquals(1, fake.releases); assertFalse(owner.start())
    }

    @Test fun listenerRemovalErrorCannotSkipRelease() = runTest {
        val fake = Fake().apply { failListenerRemoval = true }
        val owner = CameraConnectionOwner(backgroundScope, { fake })
        owner.start(); runCurrent(); owner.stop(); runCurrent()
        assertEquals(1, fake.releases)
        assertEquals(CameraConnectionOwner.Phase.IDLE, owner.state.value.phase)
    }
}
