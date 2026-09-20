package com.wozway.app

import com.wozway.camera.CameraConnectionOwner.Phase
import org.junit.Assert.*
import org.junit.Test

class CameraReconnectTest {
    private fun input(phase: Phase = Phase.FAILED, present: Boolean = true, enabled: Boolean = true,
        blocked: Boolean = false, media: Boolean = true) = CameraReconnect.Input(enabled, blocked, present, phase, media)

    @Test fun waitsForStableUsbAndNeverRequestsWakeWhenAbsent() {
        val r = CameraReconnect()
        assertFalse(r.tick(0, input(present = false)).connect)
        assertFalse(r.tick(50_000, input(present = false)).connect)
        assertFalse(r.tick(50_001, input(present = false)).keepAwake)
        assertFalse(r.tick(51_000, input()).connect)
        assertTrue(r.tick(51_001, input()).keepAwake)
        assertFalse(r.tick(52_999, input()).connect)
        assertTrue(r.tick(53_000, input()).connect)
        assertFalse(r.tick(53_001, input(Phase.CONNECTING)).connect)
    }

    @Test fun repeatedUsbEventsDoNotBypassStabilityOrRetryBudget() {
        val r = CameraReconnect()
        r.tick(0, input()); r.usbChanged()
        assertFalse(r.tick(2_000, input()).connect)
        assertTrue(r.tick(4_000, input()).connect)
        r.tick(5_000, input()); r.usbChanged()
        assertFalse(r.tick(6_000, input()).connect)
        assertFalse(r.tick(9_999, input()).connect)
        assertEquals(2, r.tick(10_000, input()).attempt)
    }

    @Test fun backsOffAfterEachFailedAttemptAndStopsAfterThree() {
        val r = CameraReconnect()
        r.tick(0, input()); assertEquals(1, r.tick(2_000, input()).attempt)
        assertFalse(r.tick(40_000, input(Phase.CONNECTING)).connect)
        assertFalse(r.tick(41_000, input()).connect)
        assertFalse(r.tick(45_999, input()).connect)
        assertEquals(2, r.tick(46_000, input()).attempt)
        r.tick(47_000, input()); assertFalse(r.tick(61_999, input()).connect)
        assertEquals(3, r.tick(62_000, input()).attempt)
        assertTrue(r.tick(63_000, input()).message!!.contains("needs attention"))
        assertFalse(r.tick(63_001, input()).keepAwake)
        r.usbChanged(); r.tick(70_000, input(present = false)); r.tick(71_000, input())
        assertFalse(r.tick(100_000, input()).connect)
    }

    @Test fun confirmedLongLivedConnectionRearmsButBriefSuccessDoesNot() {
        val r = CameraReconnect()
        r.tick(0, input()); r.tick(2_000, input())
        r.tick(3_000, input(Phase.CONNECTED)); r.tick(4_000, input())
        assertEquals(2, r.tick(9_000, input()).attempt)
        r.tick(10_000, input(Phase.CONNECTED)); r.tick(40_000, input(Phase.CONNECTED))
        r.tick(41_000, input()); assertEquals(1, r.tick(43_000, input()).attempt)
    }

    @Test fun disabledIntentAndMaintenanceNeverConnectAndRequireStabilityAgain() {
        val r = CameraReconnect()
        for (t in listOf(0L, 10_000L, 100_000L)) assertFalse(r.tick(t, input(enabled = false)).connect)
        r.tick(101_000, input()); r.tick(102_000, input(blocked = true))
        assertFalse(r.tick(105_000, input()).connect)
        assertTrue(r.tick(107_000, input()).connect)
        assertFalse(r.tick(200_000, input(enabled = false)).connect)
    }

    @Test fun unresolvedNativeOrMediaReleaseCannotBeResetByRetry() {
        for (p in Phase.entries.filter { it !in setOf(Phase.IDLE, Phase.FAILED) }) {
            val r = CameraReconnect()
            assertFalse(r.tick(0, input(p)).connect)
            assertFalse(r.tick(50_000, input(p)).connect)
        }
        val r = CameraReconnect()
        r.tick(0, input(media = false))
        assertFalse(r.tick(50_000, input(media = false)).connect)
        assertTrue(r.tick(50_001, input()).connect)
    }

    @Test fun acceptedManualConnectRearmsBudgetAndRejectedReservationDoesNotConsumeIt() {
        val r = CameraReconnect()
        r.tick(0, input()); assertEquals(1, r.tick(2_000, input()).attempt)
        r.rejected(); assertEquals(1, r.tick(2_001, input()).attempt)
        r.reset(); assertFalse(r.tick(3_000, input()).connect)
        assertEquals(1, r.tick(5_000, input()).attempt)
    }
}
