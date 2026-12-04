package com.wozway.app

import android.content.Context
import com.wozway.camera.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** Thin command adapter. All SDK work, including ingest, runs on the existing camera owner. */
class CameraOperations(private val context: Context, private val scope: CoroutineScope,
    private val owner: CameraConnectionOwner, private val stream: () -> Streaming.State,
    private val requireMediaReleased: () -> Unit, private val send: (JSONObject) -> Unit,
    private val unmetered: () -> Boolean = { false }) {
    /** The owned SD recording, once the journal is known; before that the phone log must not guess. */
    data class OwnedRecording(val known: Boolean, val id: String?)
    private val owned = MutableStateFlow(OwnedRecording(false, null))
    val ownedRecording = owned.asStateFlow()
    /** True while a sync this phone started on its own is running; Start session pauses it. */
    @Volatile var autoSyncRunning = false
        private set
    @Volatile private var book: MasterRecordingController? = null
    private val ingest = MasterIngest(context)
    @Volatile private var inventory: JSONObject? = null
    @Volatile private var recordOffset = 0
    @Volatile private var clock: JSONObject? = null
    @Volatile private var calibration: JSONObject? = null
    @Volatile private var imaging: Map<String, String>? = null
    @Volatile private var error: String? = "Recording journal loading"
    private val sentRecords = mutableMapOf<String, String>()
    private val mutable = MutableStateFlow("{}")
    val state = mutable.asStateFlow()
    fun start() {
        scope.launch {
            try {
                val b = MasterRecordingController(RecordingJournal(File(context.filesDir, "master-journal")))
                book = b; error = null
                b.state.collect { owned.value = OwnedRecording(true, it.ownedId); publish() }
            } catch (e: Exception) { error = "Recording journal unavailable; SD operations disabled: ${e.message}"; publish() }
        }
        scope.launch { ingest.state.collect { publish() } }
        scope.launch {
            owner.state.collect {
                if (it.phase !in listOf(CameraConnectionOwner.Phase.CONNECTED, CameraConnectionOwner.Phase.SHUTTING_DOWN)) {
                    connectionLost()
                }
                publish()
            }
        }
        scope.launch {
            while (isActive) {
                delay(5_000)
                book?.let { b -> owner.execute("refresh_camera", 15_000) {
                    b.refresh(it.controls)
                    stream().startedAt?.let(b::linkPublication)
                } }
            }
        }
    }
    /** Also called synchronously BEFORE allocating a replacement SDK, not just via conflating state flows. */
    fun connectionLost() {
        book?.disconnected(); inventory = null; clock = null; calibration = null; imaging = null
    }

    fun managementJournalSafe(): Boolean = book?.state?.value?.let { b ->
        b.ownedId == null && b.error == null && b.recordings.all { it.phase == "finalized" }
    } == true

    /** Read-only, serialized fresh identity/capture proof. No SD stop, adoption or wake. */
    suspend fun requireManagementIdle() {
        check(managementJournalSafe()) { "Journal unresolved or capture owned" }
        owner.perform("management_idle", 15_000) { session ->
            val b = checkNotNull(book)
            b.refresh(session.controls)
            val h = checkNotNull(b.state.value.health)
            check(managementJournalSafe() && h.capture == CaptureState.IDLE &&
                h.captureGeneration == session.controls.captureGeneration &&
                System.currentTimeMillis() - h.sampledAt in 0..4999) { "Fresh camera IDLE required" }
        }
    }

    /** Network republishing is allowed only while capture ownership remains continuous. */
    fun continuityFailure(): String? = when {
        owner.state.value.phase != CameraConnectionOwner.Phase.CONNECTED ->
            "Camera connection interrupted; SD recording state needs checking after reconnect."
        book?.state?.value?.ownedId == null ->
            "SD recording ownership lost; check the camera before starting another session."
        else -> null
    }

    fun recordingConfirmed(): Boolean {
        val camera = owner.connectedSession()?.controls ?: return false
        return book?.recordingConfirmed(camera) == true
    }
    /** Raw thermal state as last reported by the camera, or null if it never has. */
    fun cameraThermalState(): String? = book?.state?.value?.health?.temperature

    /** Camera thermal state for failure messages: an X5 that throttles explains a dead preview. */
    fun thermalNote(): String? = book?.state?.value?.health?.let { h ->
        val state = h.temperature ?: return@let null
        if (state.uppercase() in listOf("LOW", "NORMAL")) null else "camera temperature $state"
    }

    /** Null when SD capture is confirmed; otherwise why, distinguishing unverified from stopped. */
    fun recordingFailure(): String? {
        val camera = owner.connectedSession()?.controls ?: return "SD state unverified: camera not connected"
        val journal = book ?: return "SD state unverified: recording journal not ready"
        return journal.confirmationFailure(camera)
    }
    suspend fun prepareSession() {
        val b = checkNotNull(book) { "Recording journal not ready" }
        val profile = Prefs.recordingProfile(context)
        owner.perform("start_session", 70_000) { b.prepareSession(it.controls, profile, Prefs.streamPath(context)) }
    }
    /** Null while the journal loads; then whether a recording interrupted by an app restart awaits its proof. */
    fun interruptedPending(): Boolean? = book?.state?.value?.recordings?.any {
        it.phase == "uncertain" && it.error == MasterRecordingController.INTERRUPTED }
    /** Takes back the recording the previous app process was making, on the camera's proof. True when owned again. */
    suspend fun resumeInterrupted(): Boolean {
        val b = book ?: return false
        var id: String? = null
        owner.perform("resume_recording", 20_000) { id = b.resumeInterrupted(it.controls) }
        if (id != null) android.util.Log.i("CameraOperations", "Took back recording ${id?.take(8)} after an app restart")
        return id != null
    }
    /**
     * Live-only (demo) start: no SD recording, so no card is needed. Puts the camera on the rig settings
     * when it is idle; a refusal never blocks the demo. Never starts, stops or adopts a recording.
     */
    suspend fun prepareLiveOnly() {
        owner.perform("start_live_only", 40_000) { s ->
            checkNotNull(book) { "Recording journal not ready" }.refresh(s.controls)
            runCatching { s.controls.applyAutoImaging() }.onSuccess { imaging = it }
                .onFailure { android.util.Log.w("CameraOperations", "Live-only: camera settings not applied: ${it.message}") }
        }
    }
    /** Live-only sessions need only the camera link. */
    fun cameraLinkFailure(): String? = if (owner.state.value.phase != CameraConnectionOwner.Phase.CONNECTED)
        "Camera connection interrupted; reconnecting." else null
    suspend fun endSession() {
        val b = checkNotNull(book) { "Recording journal not ready" }
        owner.perform("end_session", 90_000) { b.endSession(it.controls) }
    }
    fun linkPublication(wallMs: Long) {
        owner.execute("link_publication") { book?.linkPublication(wallMs) }
    }
    /** Receipts are per archive: a recording counts as archived only where the phone verified it. Any camera. */
    private fun pending(): List<MasterRecording> {
        val archive = Prefs.archiveUrl(context)
        return book?.state?.value?.recordings.orEmpty().filter { it.phase == "finalized" &&
            (archive == null || !Prefs.masterSynced(context, archive, it.id)) }
    }
    /** Serial of the camera connected right now (fresh health), or null. Files are read only from their own camera. */
    private fun connectedSerial(): String? = book?.state?.value?.health?.serial?.takeIf { it.isNotBlank() }
    fun pendingSyncCount() = pending().size
    /** Finalized recordings whose files were not on the card at the last sync; automatic sync skips them. */
    @Volatile private var notOnCard: Set<String> = emptySet()
    /** Unarchived recordings this camera can supply: made by it and not known to be missing from its card. */
    fun autoSyncCandidates(): Int {
        val serial = connectedSerial() ?: return 0
        return pending().count { it.serial == serial && it.id !in notOnCard }
    }
    fun lastIngestPhase() = ingest.state.value.phase
    fun syncRunning() = owner.state.value.operation == "sync_recordings"
    fun cancelSync() = owner.cancelOperation("sync_recordings")
    /**
     * Connected, nothing running, fresh IDLE capture, nothing owned, no recording mid-transition.
     * Historical "uncertain" journal entries do not block reading finalized files (the manual sync
     * never required that either); they still block phone updates and reboots.
     */
    fun cameraIdleForSync(): Boolean {
        val b = book?.state?.value ?: return false
        val h = b.health ?: return false
        return b.ownedId == null && b.error == null && b.recordings.none { it.phase in listOf("preparing", "recording", "stopping") } &&
            owner.state.value.phase == CameraConnectionOwner.Phase.CONNECTED && owner.state.value.operation == null &&
            h.capture == CaptureState.IDLE && System.currentTimeMillis() - h.sampledAt in 0..14_999
    }
    /** Starts the same guarded sync as the operator's button, marked automatic: unmetered network only. */
    fun startAutoSync(): Boolean = handle(Command.SyncRecordings, auto = true)
    @Synchronized fun connected() { sentRecords.clear(); publish() }
    @Synchronized fun reject(message: String) { error = message; publish() }
    private companion object { const val TRANSIENT_REFUSAL = ": camera disconnected or busy" }
    private fun idleMedia() = requireMediaReleased()
    /** [auto] marks a sync the phone started itself (unmetered network only). True when accepted. */
    fun handle(command: Command, auto: Boolean = false): Boolean {
        if (command == Command.CancelIngest) {
            val cancelled = owner.cancelOperation("sync_recordings")
            if (!cancelled) reject("No sync is running")
            return cancelled
        }
        if (command is Command.SetRecordingProfile) {
            try {
                idleMedia()
                val h = checkNotNull(book?.state?.value?.health) { "Fresh camera idle required" }
                check(owner.state.value.phase == CameraConnectionOwner.Phase.CONNECTED && owner.state.value.operation == null &&
                    h.capture == CaptureState.IDLE && book?.state?.value?.ownedId == null &&
                    System.currentTimeMillis() - h.sampledAt in 0..14_999) { "Change quality only while the camera is idle" }
                Prefs.setRecordingProfile(context, command.profile); error = null; publish()
            }
            catch (e: Exception) { reject(e.message ?: "Could not save quality"); return false }
            return true // Idle-only preference; never mutates the active capture.
        }
        val b = book ?: run { publish(); return false }
        if (command is Command.ListRecordings) { recordOffset = command.offset; publish(); return true }
        // Marked before submission so Start session can never mistake a queued automatic sync for a manual one.
        if (command == Command.SyncRecordings && auto) autoSyncRunning = true
        val accepted = owner.execute(command.action, if (command == Command.SyncRecordings) 24 * 60 * 60_000L else 45_000L) { session ->
            val camera = session.controls
            when (command) {
                Command.RefreshCamera -> b.refresh(camera)
                Command.ReadCameraCalibration -> {
                    val c = camera.calibration()
                    // Opaque to us: recorded verbatim so the browser's projection can stop guessing.
                    calibration = JSONObject()
                        .put("mediaOffset", c.mediaOffset ?: JSONObject.NULL)
                        .put("mediaOffsetV2", c.mediaOffsetV2 ?: JSONObject.NULL)
                        .put("mediaOffsetV3", c.mediaOffsetV3 ?: JSONObject.NULL)
                        .put("mediaOffsetV6", c.mediaOffsetV6 ?: JSONObject.NULL)
                        .put("originOffset", c.originOffset ?: JSONObject.NULL)
                        .put("originOffsetV2", c.originOffsetV2 ?: JSONObject.NULL)
                        .put("originOffsetV3", c.originOffsetV3 ?: JSONObject.NULL)
                        .put("rollingShutterMs", c.rollingShutterMs ?: JSONObject.NULL)
                    publish()
                }
                Command.ReadCameraSettings, Command.ApplyCameraAuto -> {
                    idleMedia()
                    b.refresh(camera)
                    check(b.state.value.ownedId == null && b.state.value.health?.capture == CaptureState.IDLE) { "Camera settings change only while idle" }
                    imaging = if (command == Command.ApplyCameraAuto) camera.applyAutoImaging() else camera.imaging()
                    publish()
                }
                Command.ReadCameraClock -> {
                    b.refresh(camera)
                    val a = camera.clock()
                    clock = JSONObject().put("phoneBeforeMs", a.phoneBeforeMs).put("phoneAfterMs", a.phoneAfterMs)
                        .put("cameraMediaTime", a.cameraMediaTime.toString()).put("cameraTimeUnit", "sdk-native")
                    publish()
                }
                is Command.ListCameraFiles -> {
                    b.refresh(camera)
                    val paths = camera.files()
                    inventory = JSONObject().put("total", paths.size).put("offset", command.offset)
                        .put("paths", JSONArray(paths.drop(command.offset).take(50)))
                    publish()
                }
                Command.DeleteArchivedRecordings -> {
                    idleMedia()
                    b.refresh(camera)
                    check(b.state.value.ownedId == null) { "End the session before deleting recordings" }
                    val archive = Prefs.archiveUrl(context) ?: error("Archive not configured")
                    val archived = b.state.value.recordings.filter {
                        it.phase == "finalized" && it.serial == b.state.value.health?.serial &&
                            Prefs.masterSynced(context, archive, it.id)
                    }
                    check(archived.isNotEmpty()) { "No verified archived recordings to delete; sync them first" }
                    b.deleteRecordings(camera, archived.map { it.id })
                }
                is Command.FormatStorage -> {
                    idleMedia()
                    b.refresh(camera)
                    check(b.state.value.ownedId == null) { "End the session before formatting the card" }
                    // Confirmed with the serial of the camera actually connected: its card is what gets erased.
                    val serial = b.state.value.health?.serial?.takeIf { it.isNotBlank() } ?: error("Camera identity unavailable; refresh and retry")
                    check(command.confirm == serial) { "Type the connected camera's exact serial to confirm formatting" }
                    b.formatStorage(camera)
                }
                Command.SyncRecordings -> {
                    autoSyncRunning = auto
                    try {
                        idleMedia()
                        b.refresh(camera)
                        check(b.state.value.ownedId == null && b.state.value.health?.capture == CaptureState.IDLE) { "End the session before syncing" }
                        val archive = Prefs.archiveUrl(context) ?: error("Archive not configured; connect to the rig server once so the phone learns it")
                        val key = Prefs.sharedSecret(context) ?: error("Rig key not configured")
                        // Automatic syncs never spend mobile data; a manual one follows Android's routing.
                        val network = { if (auto) check(unmetered()) { "Waiting for unmetered Wi-Fi; automatic sync paused" } }
                        val records = pending()
                        // A finalized recording whose files are gone from the card (deleted, formatted) cannot be
                        // archived from here; skip it instead of stopping every sync behind it. Never marked archived.
                        // Recordings made by another camera are on that camera's card, not this one.
                        val onCard = camera.files().toSet()
                        val here = b.state.value.health?.serial
                        val missing = records.filter { r -> r.serial != here || !r.files.all { it in onCard } }.map { it.id }.toSet()
                        notOnCard = missing
                        for (record in records) {
                            if (record.id in missing) continue
                            ingest.run(b.finalized(record.id), camera, archive, key, network)
                            Prefs.markMasterSynced(context, archive, record.id)
                            publish()
                        }
                        if (records.size == missing.size) ingest.alreadySynced()
                        if (missing.isNotEmpty()) error = "${missing.size} finalized recording(s) are not on this camera's SD card (another camera, or deleted) and were not archived"
                    } finally { autoSyncRunning = false }
                }
                else -> error("Not a camera operation")
            }
        }
        if (!accepted && command == Command.SyncRecordings && auto) autoSyncRunning = false
        // A declined automatic attempt is not an operator-visible error; it simply waits.
        if (!accepted) { if (!auto) reject("${command.action}$TRANSIENT_REFUSAL") } else { error = null; publish() }
        return accepted
    }

    @Synchronized private fun publish() {
        val b = book?.state?.value
        val h = b?.health
        if (error?.endsWith(TRANSIENT_REFUSAL) == true && h != null && System.currentTimeMillis() - h.sampledAt < 15_000) error = null
        val health = h?.let { JSONObject().put("serial", it.serial).put("firmware", it.firmware)
            .put("capture", it.capture.name).put("sampledAt", it.sampledAt).put("batteryPercent", it.batteryPercent)
            .put("charging", it.charging).put("storageState", it.storageState).put("freeBytes", it.freeBytes)
            // "not reported" is the truth when the camera has sent no thermal update on this connection.
            .put("temperature", it.temperature ?: "not reported")
            .put("temperatureAgeMs", it.temperatureAt?.let { at -> System.currentTimeMillis() - at } ?: JSONObject.NULL)
            .put("profile", it.profile?.id).put("remainingSeconds", it.remainingSeconds) }
        val records = b?.recordings.orEmpty().drop(recordOffset).take(20)
        val summaries = JSONArray(records.map { JSONObject().put("id", it.id).put("phase", it.phase).put("profile", it.profile)
            .put("startedAt", it.start.phoneBeforeMs).put("fileCount", it.files.size) })
        val i = ingest.state.value
        val message = JSONObject().put("type", "camera_status").put("timestamp", System.currentTimeMillis())
            .put("health", health ?: JSONObject.NULL).put("ownedId", b?.ownedId ?: JSONObject.NULL)
            .put("operation", owner.state.value.operation ?: JSONObject.NULL).put("recordings", summaries)
            .put("recordOffset", recordOffset).put("recordTotal", b?.recordings?.size ?: 0)
            .put("configuredProfile", Prefs.recordingProfile(context).id)
            .put("liveResolution", if (Prefs.liveResolutionFull(context)) "full" else "standard")
            .put("calibration", calibration ?: JSONObject.NULL)
            // The latest read-back, including the one at session start; the command's result before any.
            .put("imaging", (owner.connectedSession()?.controls?.lastImaging ?: imaging)?.let { JSONObject(it) } ?: JSONObject.NULL)
            .put("imagingSummary", (owner.connectedSession()?.controls?.lastImaging ?: imaging)?.let { AutoImaging.summary(it) } ?: JSONObject.NULL)
            .put("imagingWarning", owner.connectedSession()?.controls?.imagingWarning ?: JSONObject.NULL)
            .put("pendingSync", pending().size).put("notOnCard", notOnCard.size)
            .put("archivedCount", b?.recordings.orEmpty().count { it.phase == "finalized" &&
                Prefs.archiveUrl(context)?.let { archive -> Prefs.masterSynced(context, archive, it.id) } == true })
            .put("inventory", inventory ?: JSONObject.NULL).put("clock", clock ?: JSONObject.NULL)
            .put("error", (owner.state.value.error ?: error ?: b?.error)?.take(1500) ?: JSONObject.NULL)
            .put("ingest", JSONObject().put("phase", i.phase).put("auto", autoSyncRunning).put("recordingId", i.recordingId ?: JSONObject.NULL)
                .put("bytes", i.bytes).put("total", i.total).put("error", i.error ?: JSONObject.NULL))
        mutable.value = message.toString(); send(message)
        for (record in (records + b?.recordings.orEmpty().take(1)).distinctBy { it.id }) {
            val json = RecordingJson.encode(record, privateJournal = false)
            if (sentRecords[record.id] != json) {
                send(JSONObject().put("type", "recording_manifest").put("record", JSONObject(json)))
                sentRecords[record.id] = json
            }
        }
    }
}
