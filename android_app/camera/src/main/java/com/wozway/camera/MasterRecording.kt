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
class MasterRecordingController(private val store: RecordingStore, private val expectedSerial: String?) {
    data class State(val health: CameraHealth? = null, val ownedId: String? = null,
        val recordings: List<MasterRecording> = emptyList(), val error: String? = null)
    private data class Lease(val id: String, val connection: String, val generation: Long, val time: Long, val profile: RecordingProfile)
    /**
     * What this process durably intended, before it asked the camera to record. A start that is
     * cancelled or interrupted can leave the camera recording with no lease; this is the proof that
     * lets the same connection take its own capture back instead of stranding it.
     */
    private data class Intent(val id: String, val connection: String, val generation: Long, val profile: RecordingProfile, val at: Long)
    @Volatile private var lease: Lease? = null
    @Volatile private var intent: Intent? = null
    private val records = store.all().also { items -> check(items.size <= 1000 && items.distinctBy { it.id }.size == items.size) { "Invalid/oversized recording journal" } }
        .map { r -> if (r.phase in listOf("preparing", "recording", "stopping")) r.copy(phase = "uncertain", error = "Recovered journal; no continuous capture ownership").also(store::save) else r }
        .associateBy { it.id }.toMutableMap()
    private val mutable = MutableStateFlow(State(recordings = summaries()))
    val state = mutable.asStateFlow()
    private fun summaries() = records.values.sortedByDescending { it.start.phoneBeforeMs }
    private fun save(record: MasterRecording) { store.save(record); records[record.id] = record; publish() }
    private fun publish(health: CameraHealth? = mutable.value.health, error: String? = null) {
        mutable.value = State(health, lease?.id, summaries(), error)
    }
    private fun identity(h: CameraHealth) {
        check(expectedSerial != null && h.serial == expectedSerial) { "Configure/verify the camera serial before SD operations" }
    }
    private fun idle(h: CameraHealth) { identity(h); check(h.capture == CaptureState.IDLE) { "Camera must be explicitly idle" } }
    /**
     * Positive evidence that the capture we own was replaced or stopped. An unreadable profile is
     * unknown, not a contradiction: revoking on it marked healthy masters uncertain mid-session.
     */
    private fun changed(h: CameraHealth, l: Lease): String? = when {
        h.connectionId != l.connection -> "connection changed"
        h.captureGeneration != l.generation -> "capture restarted on the camera"
        h.capture != CaptureState.RECORDING -> "camera reports ${h.capture.name.lowercase()}"
        h.profile != null && h.profile != l.profile -> "recording quality changed"
        else -> null
    }
    private fun continuous(h: CameraHealth, l: Lease) = changed(h, l) == null

    /** Called on connection loss; never stop SD capture or adopt a recording after reconnect. */
    fun disconnected() { lease = null; intent = null; mutable.value = mutable.value.copy(health = null, ownedId = null) }

    suspend fun refresh(camera: CameraControls) {
        try {
            if (lease == null && reclaim(camera)) return
            if (lease == null) records.values.filter { it.phase in listOf("preparing", "recording", "stopping") }.toList().forEach {
                save(it.copy(phase = "uncertain", error = "Capture ownership lost; manual reconciliation required"))
            }
            val h = camera.health(); identity(h)
            lease?.let {
                val change = changed(h, it)
                if (change != null) { lease = null; save(records.getValue(it.id).copy(phase = "uncertain", error = "Capture continuity lost ($change); stop authority revoked")) }
                else lease = it.copy(time = h.captureTime)   // informational: it restarts per segment
            }
            publish(h)
        } catch (e: Exception) {
            lease = null
            mutable.value = mutable.value.copy(health = null, ownedId = null, error = "Camera status unknown: ${e.message}")
            throw e
        }
    }

    /**
     * Takes back a capture this connection demonstrably started: same camera, same connection, a
     * generation at or after the recorded intent, and within [RECLAIM_WINDOW_MS]. This is not
     * adoption of a foreign or recovered recording; a process restart clears the intent, and no
     * other capture may have intervened.
     */
    private suspend fun reclaim(camera: CameraControls): Boolean {
        val pending = intent ?: return false
        val record = records[pending.id]?.takeIf { it.phase in listOf("preparing", "recording", "uncertain") } ?: return false
        if (System.currentTimeMillis() - pending.at > RECLAIM_WINDOW_MS) return false
        val h = camera.health(); identity(h)
        if (h.capture != CaptureState.RECORDING || h.connectionId != pending.connection ||
            h.captureGeneration < pending.generation || h.profile != pending.profile) return false
        lease = Lease(record.id, h.connectionId, h.captureGeneration, h.captureTime, pending.profile)
        intent = null
        save(record.copy(phase = "recording", error = "Reclaimed after an interrupted start on the same connection"))
        publish(h)
        return true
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
        // Recorded before the camera is asked to record, so an interrupted start stays reclaimable.
        intent = Intent(record.id, h.connectionId, h.captureGeneration, profile, System.currentTimeMillis())
        try {
            val ready = camera.health(); idle(ready)
            check(ready.connectionId == h.connectionId && ready.captureGeneration == h.captureGeneration) { "Capture changed during start preparation" }
            currentCoroutineContext().ensureActive()
            val started = camera.startRecording(); identity(started)
            check(started.connectionId == h.connectionId && started.capture == CaptureState.RECORDING && started.profile == profile) { "SD start not confirmed on the expected camera/profile" }
            currentCoroutineContext().ensureActive()
            save(record.copy(phase = "recording"))
            lease = Lease(record.id, started.connectionId, started.captureGeneration, started.captureTime, profile)
            intent = null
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
            val h = camera.health(); identity(h)
            check(continuous(h, owned)) { "Recording continuity lost; stop refused" }
        } catch (e: Exception) {
            lease = null; publish(health = null, error = "Stop authority revoked: ${e.message}"); throw e
        }
        save(record.copy(phase = "stopping"))
        try {
            currentCoroutineContext().ensureActive()
            camera.stopRecording(owned.generation)
            lease = null
            val idleState = camera.health(); idle(idleState)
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
        val dropped = records.keys.toList()
        for (id in dropped) { store.delete(id); records.remove(id) }
        publish(camera.health())
        return dropped.size
    }

    fun finalized(id: String): MasterRecording = checkNotNull(records[id]) { "Recording not found" }.also {
        check(it.phase == "finalized" && it.files.isNotEmpty()) { "Only confirmed finalized, app-owned masters can be ingested" }
        check(it.serial == expectedSerial) { "Recording belongs to a different camera" }
    }
    companion object {
        fun isMasterFile(path: String) = !path.substringAfterLast('/').startsWith("LRV", true) &&
            (path.endsWith(".insv", true) || path.endsWith(".mp4", true))

        /** An interrupted start is reclaimable only briefly, on the same connection. */
        const val RECLAIM_WINDOW_MS = 120_000L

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
