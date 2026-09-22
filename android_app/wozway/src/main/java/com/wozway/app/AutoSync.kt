package com.wozway.app

/**
 * When the phone may start an SD sync on its own, and what Start session does about one. Kept
 * pure so every refusal is testable. Automatic sync never competes with a session: it needs an
 * idle rig and camera, a charging phone on an unmetered network, a quiet spell after the last
 * session, and it yields the moment a session is requested.
 */
object AutoSync {
    /** Long enough to wrap up or start the next run without a background upload holding the camera. */
    const val QUIET_AFTER_SESSION_MS = 10 * 60_000L

    data class Facts(
        val enabled: Boolean,
        /** Session workflow idle, media released, no disconnect, shutdown or phone management. */
        val rigIdle: Boolean,
        /** Camera connected, no operation running, fresh IDLE health, nothing owned or mid-transition. */
        val cameraIdle: Boolean,
        /** Finalized, unarchived recordings still on the card. */
        val pending: Int,
        val archiveConfigured: Boolean,
        val unmetered: Boolean,
        /** Reading a whole card over USB drains the phone, which also powers the camera. */
        val charging: Boolean,
        val msSinceSession: Long,
        val now: Long,
        val retryAt: Long,
    )
    fun shouldStart(f: Facts) = f.enabled && f.rigIdle && f.cameraIdle && f.pending > 0 && f.archiveConfigured && f.unmetered &&
        f.charging && f.msSinceSession >= QUIET_AFTER_SESSION_MS && f.now >= f.retryAt

    /** What the phone screen says while nothing is uploading. */
    fun waitingFor(f: Facts): String = when {
        f.pending == 0 -> "nothing to upload"
        !f.enabled -> "automatic upload off"
        !f.archiveConfigured -> "archive unknown until the server connects"
        !f.rigIdle || f.msSinceSession < QUIET_AFTER_SESSION_MS -> "waiting until 10 min after the session"
        !f.unmetered -> "waiting for Wi-Fi"
        !f.charging -> "waiting for the phone to charge"
        !f.cameraIdle -> "waiting for an idle connected camera"
        f.now < f.retryAt -> "retrying later"
        else -> "starting"
    }

    /** 5 min, doubling, at most 2 h between automatic attempts after failures. */
    fun retryDelayMs(failures: Int): Long = if (failures <= 0) 0 else minOf(2 * 3600_000L, 5 * 60_000L shl minOf(failures - 1, 5))

    enum class StartDecision { START, PAUSE_AUTO_SYNC_FIRST, REFUSE_MANUAL_SYNC }
    /** A manual sync is the operator's choice and must be paused explicitly; an automatic one yields. */
    fun startDecision(operation: String?, autoSyncRunning: Boolean) = when {
        operation != "sync_recordings" -> StartDecision.START
        autoSyncRunning -> StartDecision.PAUSE_AUTO_SYNC_FIRST
        else -> StartDecision.REFUSE_MANUAL_SYNC
    }
}
