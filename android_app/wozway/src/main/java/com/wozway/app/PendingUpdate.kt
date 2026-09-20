package com.wozway.app

/** Durable installation identity and one-shot connection intent; never capture authority or credentials. */
data class PendingUpdate(
    val nonce: String, val sessionId: Int, val packageName: String, val expectedVersion: Long,
    val signerPins: Set<String>, val createdAt: Long, val installerFailed: Boolean = false,
    val lastReport: String = "", val reportAttempts: Int = 0,
    val resumeConnection: Boolean = false, val resumeClaimed: Boolean = false,
)
data class InstalledIdentity(val packageName: String, val version: Long, val signerPins: Set<String>)
data class UpdateOutcome(val status: String, val code: String)

object PendingUpdatePolicy {
    const val MAX_AGE_MS = 24 * 60 * 60_000L
    fun validate(p: PendingUpdate) {
        require(p.nonce.matches(Regex("[a-f0-9-]{36}")) && p.sessionId >= 0 && p.packageName == "com.wozway.app" &&
            p.expectedVersion > 0 && p.createdAt > 0 && p.signerPins.size in 1..4 &&
            p.signerPins.all { it.matches(Regex("[a-f0-9]{64}")) } && p.reportAttempts in 0..3 &&
            p.lastReport in setOf("", "installed_verified", "installer_rejected", "install_pending", "install_outcome_unknown", "install_intent_expired")) { "Invalid pending update intent" }
    }
    fun matchesCallback(p: PendingUpdate, nonce: String?, sessionId: Int) = p.nonce == nonce && p.sessionId == sessionId
    fun outcome(p: PendingUpdate, installed: InstalledIdentity, sessionExists: Boolean, now: Long): UpdateOutcome {
        validate(p)
        if (now - p.createdAt !in 0..MAX_AGE_MS) return UpdateOutcome("accepted", "install_intent_expired")
        if (installed.packageName == p.packageName && installed.version == p.expectedVersion && installed.signerPins == p.signerPins)
            return UpdateOutcome("completed", "installed_verified")
        if (p.installerFailed) return UpdateOutcome("failed", "installer_rejected")
        return UpdateOutcome("accepted", if (sessionExists) "install_pending" else "install_outcome_unknown")
    }
    fun canResumeConnection(claimed: Boolean, operatorEnabled: Boolean, usbPresent: Boolean,
        ownerIdle: Boolean, mediaReleased: Boolean, workflowIdle: Boolean) =
        claimed && operatorEnabled && usbPresent && ownerIdle && mediaReleased && workflowIdle

    /** A verified update may restore connection intent once, within 15 minutes. Never recording. */
    fun reserveConnectionResume(p: PendingUpdate, installed: InstalledIdentity, now: Long): PendingUpdate? {
        if (!p.resumeConnection || p.resumeClaimed || now - p.createdAt !in 0..15 * 60_000L ||
            outcome(p, installed, false, now).code != "installed_verified") return null
        return p.copy(resumeClaimed = true)
    }
    /** Retry reports only, never installation. A changed outcome has its own bounded delivery budget. */
    fun reserveReport(p: PendingUpdate, outcome: UpdateOutcome): PendingUpdate? {
        val used = if (p.lastReport == outcome.code) p.reportAttempts else 0
        if (used >= 3) return null
        return p.copy(lastReport = outcome.code, reportAttempts = used + 1)
    }
}
