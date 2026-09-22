package com.wozway.app

import org.junit.Assert.*
import org.junit.Test

class AutoSyncTest {
    private val ready = AutoSync.Facts(enabled = true, rigIdle = true, cameraIdle = true, pending = 2, archiveConfigured = true,
        unmetered = true, charging = true, msSinceSession = AutoSync.QUIET_AFTER_SESSION_MS, now = 10_000, retryAt = 0)

    @Test fun startsOnlyWhenEverythingIsIdleChargingAndOnUnmeteredWifi() {
        assertTrue(AutoSync.shouldStart(ready))
        assertEquals("starting", AutoSync.waitingFor(ready))
        val blocked = mapOf(
            ready.copy(enabled = false) to "automatic upload off",
            ready.copy(rigIdle = false) to "waiting until 10 min after the session",
            ready.copy(msSinceSession = AutoSync.QUIET_AFTER_SESSION_MS - 1) to "waiting until 10 min after the session",
            ready.copy(cameraIdle = false) to "waiting for an idle connected camera",
            ready.copy(pending = 0) to "nothing to upload",
            ready.copy(archiveConfigured = false) to "archive unknown until the server connects",
            ready.copy(unmetered = false) to "waiting for Wi-Fi",
            ready.copy(charging = false) to "waiting for the phone to charge",
            ready.copy(retryAt = 10_001) to "retrying later")
        for ((facts, reason) in blocked) {
            assertFalse(facts.toString(), AutoSync.shouldStart(facts))
            assertEquals(facts.toString(), reason, AutoSync.waitingFor(facts))
        }
    }

    @Test fun failuresBackOffToAtMostTwoHours() {
        assertEquals(0L, AutoSync.retryDelayMs(0))
        assertEquals(listOf(5L, 10L, 20L, 40L, 80L, 120L, 120L), (1..7).map { AutoSync.retryDelayMs(it) / 60_000 })
    }

    @Test fun startSessionPausesAnAutomaticSyncButNotTheOperatorsOwn() {
        assertEquals(AutoSync.StartDecision.START, AutoSync.startDecision(null, false))
        assertEquals(AutoSync.StartDecision.START, AutoSync.startDecision("refresh_camera", false))
        assertEquals(AutoSync.StartDecision.PAUSE_AUTO_SYNC_FIRST, AutoSync.startDecision("sync_recordings", true))
        assertEquals(AutoSync.StartDecision.REFUSE_MANUAL_SYNC, AutoSync.startDecision("sync_recordings", false))
    }
}
