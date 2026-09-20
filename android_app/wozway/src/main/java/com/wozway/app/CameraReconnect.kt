package com.wozway.app

import com.wozway.camera.CameraConnectionOwner.Phase

/**
 * Control connection recovery only. No wake, capture, publication or resource-reset operation.
 * Call from the service command monitor; reserve before starting the existing connection owner.
 * Three retries per fault episode. USB chatter does not replenish the budget; a connection must
 * stay established for 30s (or an explicit Connect must be accepted) to re-arm it.
 */
class CameraReconnect(
    private val stableUsbMs: Long = 2_000,
    private val stableConnectionMs: Long = 30_000,
    private val backoffMs: List<Long> = listOf(2_000, 5_000, 15_000),
) {
    data class Input(val enabled: Boolean, val blocked: Boolean, val usbPresent: Boolean,
        val phase: Phase, val mediaReleased: Boolean)
    init { require(stableUsbMs >= 0 && stableConnectionMs > 0 && backoffMs.isNotEmpty() && backoffMs.all { it > 0 }) }
    data class Decision(val connect: Boolean = false, val message: String? = null, val attempt: Int = 0,
        val keepAwake: Boolean = false)
    private var usbSince: Long? = null
    private var connectedSince: Long? = null
    private var attempts = 0
    private var inFlight = false
    private var notBefore = 0L

    fun reset() { usbSince = null; connectedSince = null; attempts = 0; inFlight = false; notBefore = 0 }
    fun usbChanged() { usbSince = null }
    fun rejected() { if (inFlight) { attempts--; inFlight = false } }

    fun tick(now: Long, input: Input): Decision {
        if (!input.enabled) { reset(); return Decision() }
        if (input.blocked) { usbSince = null; return Decision() }
        if (input.phase == Phase.CONNECTED) {
            inFlight = false
            if (connectedSince == null) connectedSince = now
            if (now - connectedSince!! >= stableConnectionMs) { attempts = 0; notBefore = 0 }
            return Decision()
        }
        if (connectedSince != null || inFlight && input.phase in setOf(Phase.IDLE, Phase.FAILED)) {
            connectedSince = null
            inFlight = false
            notBefore = now + backoffMs[attempts.coerceIn(0, backoffMs.lastIndex)]
        }
        if (!input.usbPresent) usbSince = null
        else if (usbSince == null) usbSince = now
        if (input.phase == Phase.RELEASE_FAILED)
            return Decision(message = "Camera cleanup failed; needs attention. Restart the app before reconnecting.")
        if (input.phase !in setOf(Phase.IDLE, Phase.FAILED))
            return Decision(message = if (input.phase == Phase.STOPPING) "Releasing camera connection…"
                else if (inFlight) "Reconnecting camera ($attempts/${backoffMs.size})…" else null,
                keepAwake = inFlight || input.phase == Phase.STOPPING)
        if (attempts >= backoffMs.size)
            return Decision(message = "Camera reconnect failed after $attempts attempts; needs attention. Check USB, then Connect camera.")
        if (!input.usbPresent) return Decision(message = "Waiting for camera USB; will reconnect automatically.")
        if (!input.mediaReleased)
            return Decision(message = "Media cleanup unresolved; needs attention before camera reconnection.")
        if (now - checkNotNull(usbSince) < stableUsbMs || now < notBefore)
            return Decision(message = "Waiting for stable USB before reconnecting camera…", keepAwake = true)
        attempts++
        inFlight = true
        return Decision(connect = true, message = "Reconnecting camera ($attempts/${backoffMs.size})…", attempt = attempts, keepAwake = true)
    }
}
