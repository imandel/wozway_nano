package com.wozway.camera

import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine

@OptIn(ExperimentalCoroutinesApi::class)
class WakeThenUsbSessionTest {
    private val serial = "TESTCAM123456"
    private class Wake : WakeBroadcast {
        var starts = 0; var releases = 0
        var startAction: suspend () -> Unit = {}
        var releaseAction: suspend () -> Unit = {}
        override suspend fun start() { starts++; startAction() }
        override suspend fun release() { releases++; releaseAction() }
    }
    private class Usb(private val serial: String) : CameraSession {
        var connects = 0; var releases = 0
        override fun onDisconnected(listener: ((Throwable?) -> Unit)?) {}
        override suspend fun connect(): CameraInfo { connects++; return CameraInfo(serial, recording = true) }
        override suspend fun release() { releases++ }
    }
    private class Rig(val scope: CoroutineScope, expected: String? = "TESTCAM123456") {
        var ready = false; var creates = 0; var wakes = 0
        val wake = Wake(); val usb = Usb("TESTCAM123456")
        val owner = CameraConnectionOwner(scope, {
            WakeThenUsbSession(expected, { ready }, { wakes++; wake }, {
                assertTrue(wakes == 0 || wake.releases > 0)
                creates++; usb
            }, wakeTimeoutMs = 1000)
        }, expected, startupTimeoutMs = 2000)
    }

    @Test fun existingUsbNeverWakesOrRequiresBluetooth() = runTest {
        val r = Rig(backgroundScope); r.ready = true
        r.owner.start(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.CONNECTED, r.owner.state.value.phase)
        assertEquals(0, r.wakes); assertEquals(1, r.usb.connects)
        // Merely connect/read status: an existing unowned capture is not interrupted.
        assertTrue(r.owner.state.value.camera!!.recording)
        r.owner.stop(); runCurrent(); assertEquals(1, r.usb.releases)
    }

    @Test fun advertisingSuccessWaitsForUsbThenReleasesBleBeforeUsbCreation() = runTest {
        val r = Rig(backgroundScope); r.owner.start(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.WAKING, r.owner.state.value.phase)
        assertEquals(1, r.wake.starts); assertEquals(0, r.creates); assertFalse(r.owner.start())
        r.ready = true; advanceTimeBy(101); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.CONNECTED, r.owner.state.value.phase)
        assertEquals(1, r.wake.releases); assertEquals(1, r.usb.connects)
        r.owner.stop(); runCurrent(); assertEquals(1, r.wake.releases)
    }

    @Test fun stopDuringWakeStaysStoppedWhenUsbAppearsLater() = runTest {
        val r = Rig(backgroundScope); r.owner.start(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.WAKING, r.owner.stop()); runCurrent()
        r.ready = true; advanceTimeBy(2000); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.IDLE, r.owner.state.value.phase)
        assertEquals(1, r.wake.releases); assertEquals(0, r.creates)
        assertTrue(r.owner.start()); runCurrent()
        assertEquals(1, r.usb.connects); assertEquals(1, r.wakes)
        r.owner.stop(); runCurrent()
    }

    @Test fun cancellationWaitsForLateWakeStartBeforeReleasing() = runTest {
        val r = Rig(backgroundScope); lateinit var finish: () -> Unit
        r.wake.startAction = { suspendCoroutine { c -> finish = { c.resume(Unit) } } }
        r.owner.start(); runCurrent(); r.owner.stop(); runCurrent()
        assertEquals(0, r.wake.releases); assertFalse(r.owner.start())
        finish(); runCurrent()
        assertEquals(1, r.wake.releases); assertEquals(0, r.creates)
        assertEquals(CameraConnectionOwner.Phase.IDLE, r.owner.state.value.phase)
    }

    @Test fun timeoutDoesNotMistakeBroadcastForBoot() = runTest {
        val r = Rig(backgroundScope); r.owner.start(); runCurrent(); advanceTimeBy(1001); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, r.owner.state.value.phase)
        assertEquals(1, r.wake.releases); assertEquals(0, r.creates)
    }

    @Test fun wakeErrorDoesNotTryUsb() = runTest {
        val r = Rig(backgroundScope); r.wake.startAction = { error("advertising rejected") }
        r.owner.start(); runCurrent()
        assertEquals("advertising rejected", r.owner.state.value.error)
        assertEquals(1, r.wake.releases); assertEquals(0, r.creates)
    }

    @Test fun unresolvedWakeReleaseBlocksAnotherOwner() = runTest {
        val r = Rig(backgroundScope); r.wake.releaseAction = { error("advertiser stuck") }
        r.owner.start(); runCurrent(); r.owner.stop(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.RELEASE_FAILED, r.owner.state.value.phase)
        assertFalse(r.owner.start()); assertEquals(0, r.creates)
    }

    @Test fun missingIdentityNeverBroadcasts() = runTest {
        val r = Rig(backgroundScope, expected = null); r.owner.start(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, r.owner.state.value.phase)
        assertEquals(0, r.wakes); assertEquals(0, r.creates)
    }

    @Test fun wrongFullUsbIdentityIsReleasedAndRejected() = runTest {
        val r = Rig(backgroundScope, expected = "OTHERCAM123456"); r.ready = true
        r.owner.start(); runCurrent()
        assertEquals(CameraConnectionOwner.Phase.FAILED, r.owner.state.value.phase)
        assertEquals("Unexpected camera identity", r.owner.state.value.error)
        assertEquals(1, r.usb.releases)
    }

    @Test fun parentScopeCancellationStopsAdvertising() = runTest {
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val r = Rig(scope); r.owner.start(); runCurrent(); scope.cancel(); runCurrent()
        assertEquals(1, r.wake.releases); assertEquals(0, r.creates)
    }

    @Test fun wakeTargetUsesSerialSuffixNotFullBleDisplayName() {
        assertEquals("123456", WakeThenUsbSession.wakeName(serial))
    }

    @Test(expected = IllegalArgumentException::class) fun rejectsUnconfiguredDisplayName() {
        WakeThenUsbSession.wakeName("Insta360 X5")
    }
}
