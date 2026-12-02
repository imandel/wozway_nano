package com.wozway.camera

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withTimeout
import java.util.UUID

/** Durable intent BEFORE capture; a disk record alone never grants permission to stop a camera. */
data class MasterRecording(
    val id: String, val serial: String, val firmware: String?, val streamId: String,
    val profile: String, val phase: String, val beforeFiles: List<String>, val files: List<String> = emptyList(),
    val start: ClockAnchor, val stop: ClockAnchor? = null, val publicationStartMs: Long? = null,
    val error: String? = null,
)
interface RecordingStore {
    fun all(): List<MasterRecording>
    /** Atomic, durable, throwing on failure. No SDK mutation is allowed before this succeeds. */
    fun save(record: MasterRecording)
    /** Drops app-private metadata only, after the camera confirmed the media itself is gone. */
    fun delete(id: String)
}
/**
 * Works with any camera. Identity is per recording, not per phone: each record keeps the serial of the
 * camera that made it, the capture lease is bound to that serial, and a different camera on the cable is
 * a continuity change (never stop or finalize authority). Files are only read or deleted on their own camera.
 */
class MasterRecordingController(private val store: RecordingStore) {
    data class State(val health: CameraHealth? = null, val ownedId: String? = null,
        val recordings: List<MasterRecording> = emptyList(), val error: String? = null)
    private data class Lease(val id: String, val serial: String, val connection: String, val generation: Long, val profile: RecordingProfile)
    @Volatile private var lease: Lease? = null
    private val records = store.all().also { items -> check(items.size <= 1000 && items.distinctBy { it.id }.size == items.size) { "Invalid/oversized recording journal" } }
        .map { r -> when (r.phase) {
            // The app process died while this recording ran (a crash, a kill). See [resumeInterrupted].
            "recording" -> r.copy(phase = "uncertain", error = INTERRUPTED).also(store::save)
            "preparing", "stopping" -> r.copy(phase = "uncertain", error = "Recovered journal; no continuous capture ownership").also(store::save)
            else -> r
        } }
        .associateBy { it.id }.toMutableMap()
    private val mutable = MutableStateFlow(State(recordings = summaries()))
    val state = mutable.asStateFlow()
    private fun summaries() = records.values.sortedByDescending { it.start.phoneBeforeMs }
    private fun save(record: MasterRecording) { store.save(record); records[record.id] = record; publish() }
    private fun publish(health: CameraHealth? = mutable.value.health, error: String? = null) {
        mutable.value = State(health, lease?.id, summaries(), error)
    }
    private fun identity(h: CameraHealth) {
        check(h.serial.isNotBlank()) { "Camera identity unavailable; SD operations refused" }
    }
    private fun idle(h: CameraHealth) { identity(h); check(h.capture == CaptureState.IDLE) { "Camera must be explicitly idle" } }
    /**
     * Positive evidence that the capture we own was replaced or stopped. An unreadable profile is
     * unknown, not a contradiction: revoking on it marked healthy masters uncertain mid-session.
     */
    private fun changed(h: CameraHealth, l: Lease): String? = when {
        h.serial != l.serial -> "a different camera is connected"
        h.connectionId != l.connection -> "connection changed"
        h.captureGeneration != l.generation -> "capture restarted on the camera"
        h.capture !in listOf(CaptureState.RECORDING, CaptureState.UNKNOWN) -> "camera reports ${h.capture.name.lowercase()}"
        h.profile != null && h.profile != l.profile -> "recording quality changed"
        else -> null
    }
    private fun continuous(h: CameraHealth, l: Lease) = h.capture == CaptureState.RECORDING && changed(h, l) == null

    /** A recording the previous app process was making when it died, not yet resumed or ruled out. */
    fun interrupted(): MasterRecording? =
        records.values.filter { it.phase == "uncertain" && it.error == INTERRUPTED }.maxByOrNull { it.start.phoneBeforeMs }

    /** Why the camera's current capture cannot be [r], or null when it provably is. */
    private fun resumeRefusal(r: MasterRecording, h: CameraHealth): String? {
        val elapsed = (h.sampledAt - r.start.phoneBeforeMs) / 1000
        return when {
            h.serial != r.serial -> "a different camera is connected"
            h.capture != CaptureState.RECORDING -> "camera reports ${h.capture.name.lowercase()}"
            // Unreadable on a fresh connection while recording (the SDK needs a selected mode): unknown, not different.
            h.profile != null && h.profile.id != r.profile -> "recording quality differs"
            RecordingProfile.parse(r.profile) == null -> "recording quality unknown to this app"
            h.captureTime <= 0 || h.captureTime !in (elapsed - START_LAG_S)..(elapsed + START_LEAD_S) ->
                "camera has recorded ${h.captureTime}s, but this phone started its recording ${elapsed}s ago"
            else -> null
        }
    }

    /**
     * After the app process died mid-recording (a native crash in the media stack, a kill), take back
     * the recording it was making, on proof that the camera's current capture is that recording: same
     * camera, still recording at the recorded quality, and the camera's own elapsed recording time
     * matches the time since this phone started it. A capture stopped and restarted by hand, a swapped
     * camera or a stale record fails the proof and stays unowned, as before; an unknown capture state
     * is retried later. Returns the resumed recording's id, or null.
     */
    suspend fun resumeInterrupted(camera: CameraControls): String? {
        if (lease != null) return null
        val r = interrupted() ?: return null
        val h = camera.health(); identity(h)
        // Not provable yet (unknown state, or a capture callback moved during the check): retried, not ruled out.
        if (h.capture == CaptureState.UNKNOWN || camera.captureGeneration != h.captureGeneration) { publish(h); return null }
        resumeRefusal(r, h)?.let { reason ->
            save(r.copy(error = "Phone app restarted while recording; not resumed: $reason")); publish(h); return null
        }
        save(r.copy(phase = "recording", error = null))
        lease = Lease(r.id, h.serial, h.connectionId, h.captureGeneration, h.profile ?: checkNotNull(RecordingProfile.parse(r.profile)))
        publish(h)
        return r.id
    }

    /** Called on connection loss; never stop SD capture or adopt a recording after reconnect. */
    fun disconnected() { lease = null; mutable.value = mutable.value.copy(health = null, ownedId = null) }

    suspend fun refresh(camera: CameraControls) {
        try {
            if (lease == null) records.values.filter { it.phase in listOf("preparing", "recording", "stopping") }.toList().forEach {
                save(it.copy(phase = "uncertain", error = "Capture ownership lost; manual reconciliation required"))
            }
            val h = camera.health()
            lease?.let {
                val change = changed(h, it)
                if (change != null) { lease = null; save(records.getValue(it.id).copy(phase = "uncertain", error = "Capture continuity lost ($change); stop authority revoked")) }
            }
            identity(h)
            publish(h)
        } catch (e: Exception) {
            // Unknown health suspends all authority; it is not proof the capture was replaced.
            mutable.value = mutable.value.copy(health = null, ownedId = lease?.id, error = "Camera status unknown: ${e.message}")
            throw e
        }
    }

    /** Fast, fail-closed publication gate. Native callbacks revoke it without waiting for polling. */
    fun recordingConfirmed(camera: CameraControls, nowMs: Long = System.currentTimeMillis()): Boolean =
        confirmationFailure(camera, nowMs) == null

    /** Why SD capture cannot be confirmed right now, or null when it is. Wording reaches operators. */
    fun confirmationFailure(camera: CameraControls, nowMs: Long = System.currentTimeMillis()): String? {
        val owned = lease ?: return "no owned SD recording"
        val h = state.value.health ?: return "SD state unverified: no camera health"
        val age = nowMs - h.sampledAt
        if (age !in 0..14_999) return "SD state unverified: camera health is ${age / 1000}s old"
        // The live callback counter can move ahead of the last polled health sample.
        if (camera.captureGeneration != owned.generation) return "SD capture changed on the camera"
        if (h.capture == CaptureState.UNKNOWN) return "SD state unverified: capture status unknown"
        changed(h, owned)?.let { return if (h.capture != CaptureState.RECORDING) "SD recording stopped on the camera" else "SD recording continuity lost: $it" }
        return null
    }

    suspend fun prepareSession(camera: CameraControls, profile: RecordingProfile, streamId: String) {
        val resuming = lease != null
        refresh(camera)
        if (resuming) {
            check(lease != null) { "SD continuity lost; refusing to resume publication" }
            return // Network/media recovery reuses the continuously owned master.
        }
        profile(camera, profile)
        start(camera, streamId, null)
    }

    suspend fun endSession(camera: CameraControls) {
        if (lease != null) stop(camera)
        else { val h = camera.health(); idle(h) } // Never stop recovered/external capture.
    }

    fun linkPublication(wallMs: Long) {
        val owned = lease ?: return
        val record = records.getValue(owned.id)
        if (record.publicationStartMs == null) save(record.copy(publicationStartMs = wallMs))
    }

    suspend fun profile(camera: CameraControls, profile: RecordingProfile) {
        idle(camera.health()); check(lease == null) { "Recording is owned; stop it first" }
        camera.applyProfile(profile); refresh(camera)
    }

    suspend fun start(camera: CameraControls, streamId: String, publicationStartMs: Long?) {
        check(lease == null) { "A recording is already owned" }
        check(records.size < 1000) { "Recording journal needs archival before further captures" }
        val h = camera.health(); idle(h)
        check(h.storageState == "PASS" && (h.freeBytes ?: 0) >= 2_000_000_000L) { "A ready SD card with at least 2 GB free is required; never format automatically" }
        check(h.temperature !in listOf("HIGH", "HIGH_SHUTDOWN", "ALERT")) { "Camera temperature unsafe" }
        check(h.batteryPercent == null || h.batteryPercent >= 10 || h.charging == true) { "Camera battery too low" }
        val profile = checkNotNull(h.profile) { "Apply a supported panoramic normal-video profile first" }
        val before = camera.files()
        val record = MasterRecording(UUID.randomUUID().toString(), h.serial, h.firmware, streamId, profile.id,
            "preparing", before, start = camera.clock(), publicationStartMs = publicationStartMs)
        save(record)
        // A durable intent is not stop authority. An ambiguous native start remains read-only.
        try {
            val ready = camera.health(); idle(ready)
            check(ready.serial == h.serial && ready.connectionId == h.connectionId && ready.captureGeneration == h.captureGeneration) { "Capture changed during start preparation" }
            currentCoroutineContext().ensureActive()
            val started = camera.startRecording(); identity(started)
            check(started.serial == h.serial && started.connectionId == h.connectionId && started.capture == CaptureState.RECORDING && started.profile == profile) { "SD start not confirmed on the expected camera/profile" }
            currentCoroutineContext().ensureActive()
            save(record.copy(phase = "recording"))
            lease = Lease(record.id, h.serial, started.connectionId, started.captureGeneration, profile)
            publish(started)
        } catch (e: Exception) {
            lease = null
            save(record.copy(phase = "uncertain", error = "Start outcome uncertain: ${e.message}"))
            throw e // Never "clean up" by stopping a potentially unowned capture.
        }
    }

    suspend fun stop(camera: CameraControls) {
        val owned = checkNotNull(lease) { "No continuously owned recording; refusing to stop an unowned/recovered capture" }
        val record = records.getValue(owned.id)
        try {
            val h = camera.health()
            changed(h, owned)?.let { reason ->
                lease = null
                save(record.copy(phase = "uncertain", error = "Capture continuity lost ($reason); stop authority revoked"))
            }
            identity(h)
            check(continuous(h, owned)) { "Recording continuity lost; stop refused" }
        } catch (e: Exception) {
            publish(health = null, error = "Stop refused: ${e.message}"); throw e
        }
        save(record.copy(phase = "stopping"))
        try {
            currentCoroutineContext().ensureActive()
            camera.stopRecording(owned.generation)
            lease = null
            val idleState = camera.health(); idle(idleState)
            check(idleState.serial == owned.serial) { "A different camera answered after stop; manual reconciliation required" }
            val stopped = camera.clock()
            // Finish callbacks can contain blank paths. Use a complete before/after delta, and
            // demand a stable idle inventory rather than guessing a filename or taking the latest file.
            val after = withTimeout(20_000) {
                var last = camera.files()
                while (true) {
                    delay(500)
                    val fresh = camera.health(); idle(fresh)
                    check(fresh.captureGeneration == idleState.captureGeneration && fresh.connectionId == idleState.connectionId) { "Another capture occurred during finalization" }
                    val next = camera.files()
                    if (next == last && next.any { it !in record.beforeFiles }) break
                    last = next
                }
                last
            }
            val delta = after.filter { it !in record.beforeFiles && isMasterFile(it) }
            check(delta.isNotEmpty() && delta.size <= 128) { "Finalized master inventory is empty or too large; manual reconciliation required" }
            save(record.copy(phase = "finalized", beforeFiles = emptyList(), files = delta, stop = stopped))
            publish(idleState)
        } catch (e: Exception) {
            lease = null; save(record.copy(phase = "uncertain", error = "Stop/finalization outcome uncertain: ${e.message}")); throw e
        }
    }

    /**
     * Deletes the named finalized masters and their proxy files from the card. Ownership rules are
     * unchanged: a live lease, an unverified identity or any non-idle capture refuses the whole
     * request, and journal entries are dropped only after the camera stops listing the media.
     */
    suspend fun deleteRecordings(camera: CameraControls, ids: List<String>): Int {
        check(lease == null) { "End the session before deleting recordings" }
        require(ids.isNotEmpty() && ids.size <= 128) { "Select between 1 and 128 recordings to delete" }
        val targets = ids.distinct().map(::finalized)
        val before = camera.health()
        idle(before); publish(before)
        check(targets.all { it.serial == before.serial }) { "Recording was made by a different camera; nothing deleted" }
        val inventory = camera.files()
        val paths = targets.flatMap { it.files }.toSet()
        check(paths.isNotEmpty()) { "Recording has no confirmed files; refusing deletion" }
        val missing = paths - inventory.toSet()
        check(missing.isEmpty()) { "Camera no longer lists ${missing.size} recorded file(s); nothing deleted" }
        val doomed = paths + proxyPaths(paths, inventory)
        check(before.captureGeneration == camera.captureGeneration) { "Capture changed during deletion preparation" }
        camera.deleteFiles(doomed)
        for (record in targets) { store.delete(record.id); records.remove(record.id) }
        publish(camera.health())
        return doomed.size
    }

    /** Erases the whole card. Everything on it is lost, including media this app never recorded. */
    suspend fun formatStorage(camera: CameraControls): Int {
        check(lease == null) { "End the session before formatting the card" }
        val before = camera.health()
        idle(before); publish(before)
        check(before.captureGeneration == camera.captureGeneration) { "Capture changed during format preparation" }
        camera.formatStorage()
        // Only this camera's card was erased: other cameras' recordings are still on their own cards.
        val dropped = records.values.filter { it.serial == before.serial }.map { it.id }
        for (id in dropped) { store.delete(id); records.remove(id) }
        publish(camera.health())
        return dropped.size
    }

    fun finalized(id: String): MasterRecording = checkNotNull(records[id]) { "Recording not found" }.also {
        check(it.phase == "finalized" && it.files.isNotEmpty()) { "Only confirmed finalized, app-owned masters can be ingested" }
        // Callers read or delete files only while the connected camera reports this record's serial.
    }
    companion object {
        const val INTERRUPTED = "Interrupted: the phone app restarted while recording"
        /** Seconds the camera may lag the phone's start anchor (start handshake), and lead it (clock granularity). */
        const val START_LAG_S = 20L; const val START_LEAD_S = 2L
        fun isMasterFile(path: String) = !path.substringAfterLast('/').startsWith("LRV", true) &&
            (path.endsWith(".insv", true) || path.endsWith(".mp4", true))

        private val NAME = Regex("^(?:VID|LRV)_(\\d{8}_\\d{6})_\\d{2}_(\\d{3,6})\\.[A-Za-z0-9]{2,5}$")
        private fun clip(path: String): String? = NAME.find(path.substringAfterLast('/'))
            ?.let { "${path.substringBeforeLast('/')}|${it.groupValues[1]}|${it.groupValues[2]}" }

        /**
         * Low-resolution proxies the camera writes beside a master, matched by directory, capture
         * timestamp and sequence. Unrecognized names match nothing, so no unrelated file is deleted.
         */
        fun proxyPaths(masters: Set<String>, inventory: List<String>): Set<String> {
            val clips = masters.mapNotNull(::clip).toSet()
            return inventory.filter { !isMasterFile(it) && clip(it) in clips }.toSet()
        }
    }
}
