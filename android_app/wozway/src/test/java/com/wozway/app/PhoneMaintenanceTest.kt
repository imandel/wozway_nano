package com.wozway.app

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class PhoneMaintenanceTest {
    @Test fun irreversibleActionOnlyAfterFreshChecksAndAllCleanup() = runTest {
        val trace = mutableListOf<String>()
        val safety = PhoneMaintenance({ trace += "idle" }, { trace += "fresh_camera" },
            { trace += "media_release" }, { trace += "camera_release" }, { trace += "ancillary_release" })
        safety.prepare()
        trace += "download_and_validate"
        safety.release()
        trace += "platform_action"
        assertEquals(listOf("idle", "fresh_camera", "download_and_validate", "idle", "fresh_camera",
            "media_release", "fresh_camera", "camera_release", "idle", "ancillary_release", "platform_action"), trace)
        assertFalse(trace.any { it.contains("stop_capture") || it.contains("wake") })
    }
    @Test fun everyFailureStopsBeforePlatformAction() = runTest {
        // Covers idle guards, fresh camera checks both before/after cleanup, media/camera cleanup,
        // post-release checks and ancillary cleanup; none may be swallowed into permission to reboot.
        for (failAt in 1..7) {
            var calls = 0
            var acted = false
            fun step() { calls++; check(calls != failAt) }
            val safety = PhoneMaintenance(::step, { step() }, { step() }, { step() }, ::step)
            assertTrue(runCatching { safety.release(); acted = true }.isFailure)
            assertFalse(acted)
            assertEquals(failAt, calls)
        }
    }
    @Test fun statusChangingWhileDownloadWaitsRequiresNewProof() = runTest {
        var freshIdle = true
        var released = false
        val safety = PhoneMaintenance({}, { check(freshIdle) }, { released = true }, {}, {})
        safety.prepare()
        freshIdle = false // callback, unexpected detach, recording/saving, or unknown state
        assertTrue(runCatching { safety.release() }.isFailure)
        assertFalse(released)
    }
    @Test fun busyReservationPersistsAcrossSuspendingCleanupAndRefusesStartOrSetup() = runTest {
        val reservation = ExclusiveBoundary()
        val barrier = CompletableDeferred<Unit>()
        var acted = false
        val safety = PhoneMaintenance({}, {}, { barrier.await() }, {}, {})
        assertTrue(reservation.enter())
        val job = launch { try { safety.release(); acted = true } finally { reservation.leave() } }
        runCurrent()
        assertFalse(reservation.enter())
        assertFalse(acted)
        barrier.complete(Unit); job.join()
        assertTrue(acted)
        assertTrue(reservation.enter())
    }
}
