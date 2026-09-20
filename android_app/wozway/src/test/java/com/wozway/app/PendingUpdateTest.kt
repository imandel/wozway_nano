package com.wozway.app

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class PendingUpdateTest {
    private val pending = PendingUpdate("12345678-1234-1234-1234-123456789abc", 12, "com.wozway.app", 61, setOf("a".repeat(64)), 1000)
    private val installed = InstalledIdentity("com.wozway.app", 61, pending.signerPins)
    private fun result(p: PendingUpdate = pending, i: InstalledIdentity = installed, session: Boolean = false, now: Long = 2000) = PendingUpdatePolicy.outcome(p, i, session, now)

    @Test fun processReplacementRoundTripRetainsOnlyExpectedInstallIdentity() {
        val encoded = PendingUpdates.encode(pending).toString()
        assertEquals(pending, PendingUpdates.decode(JSONObject(encoded)))
        assertFalse(encoded.contains("camera")); assertFalse(encoded.contains("rigKey")); assertFalse(encoded.contains("serverUrl"))
        // Fresh process, no in-memory nonce, service, callback success, or camera authority needed.
        assertEquals(UpdateOutcome("completed", "installed_verified"), result(PendingUpdates.decode(JSONObject(encoded))))
    }
    @Test fun completionRequiresExactOwnPackageVersionAndCurrentSignerSet() {
        for (identity in listOf(installed.copy(packageName = "other.app"), installed.copy(version = 60), installed.copy(version = 62),
            installed.copy(signerPins = emptySet()), installed.copy(signerPins = setOf("b".repeat(64))), installed.copy(signerPins = pending.signerPins + "b".repeat(64)))) {
            assertEquals(UpdateOutcome("accepted", "install_outcome_unknown"), result(i = identity))
        }
    }
    @Test fun existingSessionIsPendingNotCompletionOrCommandReplay() {
        assertEquals(UpdateOutcome("accepted", "install_pending"), result(i = installed.copy(version = 60), session = true))
        assertEquals("completed", result(session = true).status) // installed identity is authoritative
    }
    @Test fun failureIsPersistedButCannotOverrideFreshVerifiedInstalledIdentity() {
        val failed = pending.copy(installerFailed = true)
        assertEquals(UpdateOutcome("failed", "installer_rejected"), result(failed, installed.copy(version = 60)))
        assertEquals("completed", result(failed).status)
    }
    @Test fun expiredOrFutureIntentCannotQualifyALaterUnrelatedInstall() {
        assertEquals("install_intent_expired", result(now = 999).code)
        assertEquals("install_intent_expired", result(now = 1001 + PendingUpdatePolicy.MAX_AGE_MS).code)
        assertEquals("completed", result(now = 1000 + PendingUpdatePolicy.MAX_AGE_MS).status)
    }
    @Test fun lateCallbacksCannotMatchAnotherNonceOrInstallerSession() {
        assertTrue(PendingUpdatePolicy.matchesCallback(pending, pending.nonce, pending.sessionId))
        assertFalse(PendingUpdatePolicy.matchesCallback(pending, null, pending.sessionId))
        assertFalse(PendingUpdatePolicy.matchesCallback(pending, "other", pending.sessionId))
        assertFalse(PendingUpdatePolicy.matchesCallback(pending, pending.nonce, pending.sessionId + 1))
    }
    @Test fun retryBudgetPersistsAcrossProcessesAndNewCompletionHasItsOwnBudget() {
        val unknown = result(i = installed.copy(version = 60))
        var p = pending
        repeat(3) { p = checkNotNull(PendingUpdatePolicy.reserveReport(PendingUpdates.decode(PendingUpdates.encode(p)), unknown)) }
        assertNull(PendingUpdatePolicy.reserveReport(p, unknown))
        val completed = result()
        p = checkNotNull(PendingUpdatePolicy.reserveReport(p, completed))
        assertEquals(1, p.reportAttempts)
        repeat(2) { p = checkNotNull(PendingUpdatePolicy.reserveReport(p, completed)) }
        assertNull(PendingUpdatePolicy.reserveReport(p, completed))
    }
    @Test fun malformedRecordsFailClosedWithoutReplayingAnyMutation() {
        for (invalid in listOf(pending.copy(sessionId = -1), pending.copy(packageName = "other.app"), pending.copy(expectedVersion = 0),
            pending.copy(signerPins = emptySet()), pending.copy(signerPins = setOf("not-a-pin")), pending.copy(nonce = "bad"),
            pending.copy(reportAttempts = 4), pending.copy(lastReport = "reboot_phone"))) {
            assertTrue(runCatching { PendingUpdatePolicy.validate(invalid) }.isFailure)
        }
        assertTrue(runCatching { PendingUpdates.decode(PendingUpdates.encode(pending).put("captureAuthority", true)) }.isFailure)
        assertTrue(runCatching { PendingUpdates.decode(PendingUpdates.encode(pending).put("expectedVersion", "61")) }.isFailure)
        assertTrue(runCatching { PendingUpdates.decode(PendingUpdates.encode(pending).put("sessionId", 12.5)) }.isFailure)
    }

    @Test fun connectionResumeIsOptInVerifiedExpiringAndOneShot() {
        assertNull(PendingUpdatePolicy.reserveConnectionResume(pending, installed, 2000))
        val requested = pending.copy(resumeConnection = true)
        val claimed = PendingUpdatePolicy.reserveConnectionResume(requested, installed, 2000)!!
        assertTrue(claimed.resumeClaimed)
        assertNull(PendingUpdatePolicy.reserveConnectionResume(PendingUpdates.decode(PendingUpdates.encode(claimed)), installed, 2001))
        assertNull(PendingUpdatePolicy.reserveConnectionResume(requested, installed.copy(version = 60), 2000))
        assertNull(PendingUpdatePolicy.reserveConnectionResume(requested, installed.copy(signerPins = setOf("b".repeat(64))), 2000))
        assertNull(PendingUpdatePolicy.reserveConnectionResume(requested, installed, 999))
        assertNull(PendingUpdatePolicy.reserveConnectionResume(requested, installed, 1001 + 15 * 60_000L))
    }
    @Test fun legacyRecordsNeverAcquireConnectionIntentAndInvalidFlagsFailClosed() {
        val old = PendingUpdates.encode(pending)
        old.remove("resumeConnection"); old.remove("resumeClaimed")
        assertFalse(PendingUpdates.decode(old).resumeConnection)
        assertNull(PendingUpdatePolicy.reserveConnectionResume(PendingUpdates.decode(old), installed, 2000))
        assertTrue(runCatching { PendingUpdates.decode(PendingUpdates.encode(pending).put("resumeConnection", "true")) }.isFailure)
        assertTrue(runCatching { PendingUpdates.decode(PendingUpdates.encode(pending).apply { remove("resumeClaimed") }) }.isFailure)
    }

    @Test fun explicitStopMissingUsbBusyOwnerOrUnreleasedMediaAllPreventResume() {
        for (bits in 0 until 64) {
            fun flag(n: Int) = bits and (1 shl n) != 0
            assertEquals(bits == 63, PendingUpdatePolicy.canResumeConnection(flag(0),flag(1),flag(2),flag(3),flag(4),flag(5)))
        }
    }
}
