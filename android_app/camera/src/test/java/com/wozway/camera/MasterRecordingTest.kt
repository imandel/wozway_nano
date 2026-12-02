package com.wozway.camera

import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test

internal class MemoryRecords : RecordingStore {
    val records = mutableMapOf<String, MasterRecording>()
    val events = mutableListOf<String>()
    var failPhase: String? = null
    override fun all() = records.values.toList()
    override fun save(record: MasterRecording) {
        events += "save:${record.phase}"
        check(record.phase != failPhase) { "Disk failure" }
        records[record.id] = record
    }
    override fun delete(id: String) { events += "delete"; records.remove(id) }
}
internal class FakeControls : CameraControls {
    override val captureGeneration: Long get() = h.captureGeneration
    var h = CameraHealth("test-camera", "test-fw", "connection", CaptureState.IDLE, 0, 0, 1000,
        80, false, "PASS", 20_000_000_000, "MIDDLE", RecordingProfile.MASTER_8K30, 100)
    var paths = listOf("/DCIM/old.insv")
    var starts = 0; var stops = 0; var profilesApplied = 0
    var healthAction: suspend () -> Unit = {}
    var startAction: suspend () -> Unit = {}
    var stopAction: suspend () -> Unit = {}
    var filesAction: suspend () -> Unit = {}
    override suspend fun health(): CameraHealth { healthAction(); return h }
    override suspend fun clock() = ClockAnchor(1000, 1001, 9007199254740993L)
    override suspend fun calibration() = CameraCalibration(null, null, null, null, null, null, null, null)
    override suspend fun files(): List<String> { filesAction(); return paths }
    override suspend fun profiles() = RecordingProfile.entries.toList()
    override suspend fun applyProfile(profile: RecordingProfile) { profilesApplied++; h = h.copy(profile = profile) }
    override suspend fun startRecording(): CameraHealth {
        starts++; h = h.copy(capture = CaptureState.RECORDING, captureGeneration = h.captureGeneration + 1, captureTime = 1)
        startAction(); return h
    }
    override suspend fun stopRecording(generation: Long) {
        check(generation == h.captureGeneration); stops++; stopAction()
        h = h.copy(capture = CaptureState.IDLE, captureGeneration = h.captureGeneration + 1)
        paths += listOf("/DCIM/new_00.insv", "/DCIM/new_10.insv", "/DCIM/LRV_new.mp4")
    }
    var deleted = mutableListOf<Set<String>>(); var formats = 0
    var deleteAction: suspend () -> Unit = {}
    override suspend fun deleteFiles(paths: Set<String>) {
        deleteAction(); deleted += paths; paths_(paths)
    }
    private fun paths_(removed: Set<String>) { paths = paths.filterNot(removed::contains) }
    override suspend fun formatStorage() { formats++; paths = emptyList() }
    var wifiDisabled = 0
    override suspend fun disableCameraWifi() { wifiDisabled++ }
    override fun fileUrl(path: String) = "http://127.0.0.1:9099$path"
}
@OptIn(ExperimentalCoroutinesApi::class)
class MasterRecordingTest {
    private suspend fun refuses(action: suspend () -> Unit) { assertTrue(runCatching { action() }.isFailure) }
    @Test fun durableIntentPrecedesStartAndOnlyNewMastersAreFinalized() = runTest {
        val store = MemoryRecords(); val camera = FakeControls(); val b = MasterRecordingController(store)
        camera.startAction = { assertEquals("preparing", store.all().single().phase); assertEquals(camera.paths, store.all().single().beforeFiles) }
        b.start(camera, "live/rig", 1234)
        assertNotNull(b.state.value.ownedId); assertEquals("recording", store.all().single().phase)
        b.stop(camera)
        val r = store.all().single()
        assertEquals("finalized", r.phase); assertEquals(listOf("/DCIM/new_00.insv", "/DCIM/new_10.insv"), r.files)
        assertTrue(r.beforeFiles.isEmpty()); assertEquals(1234L, r.publicationStartMs); assertNotNull(r.stop)
        assertNull(b.state.value.ownedId); assertEquals(1, camera.stops)
    }
    @Test fun refusesExternalAndUnknownCaptureWithoutMutation() = runTest {
        for (state in listOf(CaptureState.RECORDING, CaptureState.SAVING, CaptureState.UNKNOWN, CaptureState.BUSY)) {
            val c = FakeControls(); c.h = c.h.copy(capture = state)
            val b = MasterRecordingController(MemoryRecords())
            refuses { b.start(c, "live/rig", null) }; refuses { b.stop(c) }
            assertEquals(0, c.starts); assertEquals(0, c.stops)
        }
    }
    @Test fun identityStorageBatteryAndThermalGatesAreNonMutating() = runTest {
        val initial = FakeControls().h
        for (h in listOf(initial.copy(serial = ""), initial.copy(storageState = null), initial.copy(freeBytes = 100),
            initial.copy(batteryPercent = 5), initial.copy(temperature = "HIGH"), initial.copy(profile = null))) {
            val c = FakeControls(); c.h = h
            refuses { MasterRecordingController(MemoryRecords()).start(c, "live/rig", null) }
            assertEquals(0, c.starts)
        }
    }
    @Test fun journalFailureBeforeStartDoesNotStart() = runTest {
        val store = MemoryRecords().apply { failPhase = "preparing" }; val c = FakeControls()
        refuses { MasterRecordingController(store).start(c, "live/rig", null) }
        assertEquals(0, c.starts)
    }
    @Test fun acknowledgementOrPostStartJournalFailureNeverStopsAsCleanup() = runTest {
        for (storageFailure in listOf(false, true)) {
            val store = MemoryRecords(); if (storageFailure) store.failPhase = "recording"
            val c = FakeControls(); if (!storageFailure) c.startAction = { error("acknowledgement lost") }
            val b = MasterRecordingController(store)
            refuses { b.start(c, "live/rig", null) }
            assertEquals(1, c.starts); assertEquals(0, c.stops); assertEquals("uncertain", store.all().single().phase); assertNull(b.state.value.ownedId)
            refuses { b.stop(c) }
        }
    }
    @Test fun cancellationDuringStartLeavesPotentialCaptureUnownedAndRunning() = runTest {
        val store = MemoryRecords(); val c = FakeControls().apply { startAction = { awaitCancellation() } }; val b = MasterRecordingController(store)
        val job = launch { b.start(c, "live/rig", null) }; runCurrent(); job.cancelAndJoin()
        assertEquals("uncertain", store.all().single().phase); assertEquals(CaptureState.RECORDING, c.h.capture); assertEquals(0, c.stops)
    }
    @Test fun restartAndReconnectNeverAdoptPersistedOwnership() = runTest {
        val store = MemoryRecords(); val c = FakeControls(); val b = MasterRecordingController(store)
        b.start(c, "live/rig", null); b.disconnected(); refuses { b.stop(c) }
        val recovered = MasterRecordingController(store); recovered.refresh(c)
        assertNull(recovered.state.value.ownedId); assertEquals("uncertain", store.all().single().phase)
        refuses { recovered.stop(c) }; assertEquals(0, c.stops)
    }
    /** The app process dies 60 s into a recording; a new process and connection see the camera still recording. */
    private suspend fun crashedMidRecording(store: MemoryRecords, c: FakeControls): String {
        val b = MasterRecordingController(store); b.start(c, "live/rig", null)
        val id = checkNotNull(b.state.value.ownedId)
        c.h = c.h.copy(connectionId = "connection-2", captureGeneration = 0, sampledAt = 61_000, captureTime = 58)
        return id
    }
    @Test fun afterACrashTheSameRecordingIsTakenBackAndFinalizedOnTheCamerasProof() = runTest {
        val store = MemoryRecords(); val c = FakeControls(); val id = crashedMidRecording(store, c)
        // A fresh connection cannot read the quality of a recording in progress: unknown, not different.
        c.h = c.h.copy(profile = null)
        val restarted = MasterRecordingController(store)
        assertEquals(MasterRecordingController.INTERRUPTED, store.records.getValue(id).error)
        restarted.refresh(c); assertNull(restarted.state.value.ownedId) // Never by mere reconnection.
        assertEquals(id, restarted.interrupted()?.id)
        assertEquals(id, restarted.resumeInterrupted(c))
        assertEquals(id, restarted.state.value.ownedId); assertEquals("recording", store.records.getValue(id).phase)
        assertNull(restarted.interrupted()); assertTrue(restarted.recordingConfirmed(c, 61_000))
        restarted.stop(c)
        assertEquals("finalized", store.records.getValue(id).phase); assertEquals(1, c.stops)
        assertEquals(listOf("/DCIM/new_00.insv", "/DCIM/new_10.insv"), store.records.getValue(id).files)
    }
    @Test fun aRecordingThatCannotBeProvenTheSameStaysUnownedAndIsNotRetried() = runTest {
        val cases = mapOf<String, (CameraHealth) -> CameraHealth>(
            "different camera" to { it.copy(serial = "other-camera") },
            "stopped by hand" to { it.copy(capture = CaptureState.IDLE, captureTime = 0) },
            "being saved" to { it.copy(capture = CaptureState.SAVING) },
            "restarted by hand" to { it.copy(captureTime = 12) },
            "camera clock ahead" to { it.copy(captureTime = 75) },
            "other quality" to { it.copy(profile = RecordingProfile.MASTER_57K30) },
        )
        for ((name, change) in cases) {
            val store = MemoryRecords(); val c = FakeControls(); val id = crashedMidRecording(store, c)
            c.h = change(c.h)
            val restarted = MasterRecordingController(store)
            assertNull(name, restarted.resumeInterrupted(c)); assertNull(name, restarted.state.value.ownedId)
            assertEquals(name, "uncertain", store.records.getValue(id).phase)
            assertNull(name, restarted.interrupted()) // Ruled out: no retry on the next connection.
            refuses { restarted.stop(c) }; assertEquals(name, 0, c.stops)
        }
    }
    @Test fun anUnknownCaptureStateIsRetriedNotRuledOut() = runTest {
        val store = MemoryRecords(); val c = FakeControls(); val id = crashedMidRecording(store, c)
        val restarted = MasterRecordingController(store)
        c.h = c.h.copy(capture = CaptureState.UNKNOWN)
        assertNull(restarted.resumeInterrupted(c)); assertEquals(id, restarted.interrupted()?.id)
        c.h = c.h.copy(capture = CaptureState.RECORDING)
        assertEquals(id, restarted.resumeInterrupted(c))
    }
    @Test fun onlyARecordingThatWasRunningIsResumableNeverAStartOrStopInFlight() = runTest {
        for (phase in listOf("preparing", "stopping")) {
            val store = MemoryRecords(); val c = FakeControls(); val id = crashedMidRecording(store, c)
            store.records[id] = store.records.getValue(id).copy(phase = phase)
            val restarted = MasterRecordingController(store)
            assertNull(phase, restarted.interrupted()); assertNull(phase, restarted.resumeInterrupted(c)); assertEquals(0, c.stops)
        }
    }
    @Test fun aNewCaptureOrConnectionRevokesStopAuthority() = runTest {
        for (change in 0..2) {
            val c = FakeControls(); val b = MasterRecordingController(MemoryRecords()); b.start(c, "live/rig", null)
            c.h = when (change) {
                0 -> c.h.copy(captureGeneration = 99)
                1 -> c.h.copy(connectionId = "new")
                else -> c.h.copy(profile = RecordingProfile.MASTER_57K30)   // a different, readable quality
            }
            b.refresh(c); assertNull(b.state.value.ownedId); refuses { b.stop(c) }; assertEquals(0, c.stops)
        }
    }
    @Test fun failedHealthSuspendsAuthorityWithoutInventingAReplacementCapture() = runTest {
        val c = FakeControls(); val b = MasterRecordingController(MemoryRecords()); b.start(c, "live/rig", null)
        val owned = b.state.value.ownedId
        c.healthAction = { error("query failed") }; refuses { b.refresh(c) }
        assertEquals(owned, b.state.value.ownedId); assertNull(b.state.value.health)
        assertFalse(b.recordingConfirmed(c,1000)); refuses { b.stop(c) }; assertEquals(0, c.stops)
        c.healthAction = {}; c.h = c.h.copy(capture = CaptureState.UNKNOWN)
        b.refresh(c); assertEquals(owned,b.state.value.ownedId); assertFalse(b.recordingConfirmed(c,1000))
        refuses { b.stop(c) }; assertEquals(0,c.stops)
        c.h = c.h.copy(capture = CaptureState.RECORDING)
        b.refresh(c); assertTrue(b.recordingConfirmed(c,1000)); b.stop(c); assertEquals(1,c.stops)
    }
    @Test fun failedStopIntentDoesNotStopAndFailedStopAckNeverRetries() = runTest {
        val store = MemoryRecords(); val c = FakeControls(); val b = MasterRecordingController(store)
        b.start(c, "live/rig", null); store.failPhase = "stopping"
        refuses { b.stop(c) }; assertEquals(0, c.stops)
        store.failPhase = null; c.stopAction = { error("stop ack lost") }
        refuses { b.stop(c) }; assertEquals("uncertain", store.all().single().phase)
        refuses { b.stop(c) }; assertEquals(1, c.stops)
    }
    @Test fun externalCaptureDuringPreparationIsNotAdopted() = runTest {
        val c = FakeControls(); c.filesAction = { c.h = c.h.copy(captureGeneration = 9) }
        val b = MasterRecordingController(MemoryRecords())
        refuses { b.start(c, "live/rig", null) }; assertEquals(0, c.starts)
    }
    @Test fun externalCaptureDuringFinalizationRefusesAttribution() = runTest {
        val c = FakeControls(); val b = MasterRecordingController(MemoryRecords()); b.start(c, "live/rig", null)
        c.filesAction = { c.h = c.h.copy(captureGeneration = c.h.captureGeneration + 1) }
        refuses { b.stop(c) }; assertEquals("uncertain", b.state.value.recordings.single().phase)
        refuses { b.finalized(b.state.value.recordings.single().id) }
    }
    @Test fun profileRequiresExplicitIdle() = runTest {
        val c = FakeControls(); val b = MasterRecordingController(MemoryRecords())
        c.h = c.h.copy(capture = CaptureState.UNKNOWN); refuses { b.profile(c, RecordingProfile.MASTER_57K30) }; assertEquals(0, c.profilesApplied)
        c.h = c.h.copy(capture = CaptureState.IDLE); b.profile(c, RecordingProfile.MASTER_57K30); assertEquals(RecordingProfile.MASTER_57K30, b.state.value.health?.profile)
    }
    @Test fun journalRoundTripKeepsNativeClockPrecisionAndPublicManifestOmitsBaseline() = runTest {
        val store = MemoryRecords(); val c = FakeControls(); val b = MasterRecordingController(store); b.start(c, "live/rig", null)
        val r = store.all().single(); assertEquals(r, RecordingJson.decode(RecordingJson.encode(r)))
        val public = RecordingJson.encode(r, false); assertFalse(public.contains("beforeFiles")); assertTrue(public.contains("\"cameraMediaTime\":\"9007199254740993\""))
        assertTrue(runCatching { RecordingJson.decode(RecordingJson.encode(r).replace("\"version\":1", "\"version\":99")) }.isFailure)
    }
    @Test fun sessionPreparationConfirmsSdAndResumeDoesNotCreateAnotherMaster() = runTest {
        val c = FakeControls(); val store = MemoryRecords(); val b = MasterRecordingController(store)
        b.prepareSession(c, RecordingProfile.MASTER_57K30, "live/rig")
        val id = b.state.value.ownedId
        assertEquals(RecordingProfile.MASTER_57K30, c.h.profile); assertEquals(1, c.starts)
        assertTrue(b.recordingConfirmed(c, 1001))
        b.prepareSession(c, RecordingProfile.MASTER_8K30, "live/rig")
        assertEquals(id, b.state.value.ownedId); assertEquals(1, c.starts)
        assertEquals(RecordingProfile.MASTER_57K30, c.h.profile) // New preference is NEXT session only.
        b.endSession(c); assertEquals("finalized", store.all().single().phase)
    }
    @Test fun changedNativeCallbackOrStaleHealthImmediatelyBlocksPublication() = runTest {
        val c = FakeControls(); val b = MasterRecordingController(MemoryRecords())
        b.start(c, "live/rig", null); assertTrue(b.recordingConfirmed(c, 1001))
        assertFalse(b.recordingConfirmed(c, 16000))
        c.h = c.h.copy(captureGeneration = 9); assertFalse(b.recordingConfirmed(c, 1001))
    }
    @Test fun endSessionNeverStopsExternalCapture() = runTest {
        val c = FakeControls(); val b = MasterRecordingController(MemoryRecords())
        b.endSession(c); assertEquals(0, c.stops)
        c.h = c.h.copy(capture = CaptureState.RECORDING)
        refuses { b.endSession(c) }; refuses { b.prepareSession(c, RecordingProfile.MASTER_8K30, "live/rig") }
        assertEquals(0, c.stops); assertEquals(0, c.starts)
    }

    @Test fun unsafeSdkFilePathsAreRejected() {
        for (path in listOf("/DCIM/../secret", "/%2e%2e/secret", "/file.mp4?x=1", "/a\\b.mp4", "/")) assertTrue(runCatching { InstaCameraControls.sourcePath(path) }.isFailure)
        assertEquals("/DCIM/VID.insv", InstaCameraControls.sourcePath("http://127.0.0.1:9099/DCIM/VID.insv"))
    }

    /** A process restart drops the in-memory intent: recovered capture is never silently taken. */
    @Test fun aRestartedProcessStillRefusesToAdoptTheRecordingItLeftBehind() = runTest {
        val store = MemoryRecords(); val camera = FakeControls()
        val first = MasterRecordingController(store)
        camera.startAction = { throw kotlinx.coroutines.CancellationException("interrupted") }
        runCatching { first.start(camera, "live/rig", null) }
        val restarted = MasterRecordingController(store)
        runCatching { restarted.refresh(camera) }
        assertNull(restarted.state.value.ownedId)
        assertEquals("uncertain", store.all().single().phase)
        refuses { restarted.stop(camera) }
        assertEquals(0, camera.stops)
        assertEquals(CaptureState.RECORDING, camera.h.capture)
    }

    /** An outage makes health stale; that is not the same as a recording that stopped. */
    @Test fun confirmationFailureDistinguishesStaleHealthFromAStoppedRecording() = runTest {
        val store = MemoryRecords(); val camera = FakeControls()
        val b = MasterRecordingController(store)
        assertEquals("no owned SD recording", b.confirmationFailure(camera))
        b.start(camera, "live/rig", null)
        assertNull(b.confirmationFailure(camera, camera.h.sampledAt))
        assertTrue(b.recordingConfirmed(camera, camera.h.sampledAt))
        val stale = b.confirmationFailure(camera, camera.h.sampledAt + 20_000)
        assertEquals("SD state unverified: camera health is 20s old", stale)
        assertFalse(b.recordingConfirmed(camera, camera.h.sampledAt + 20_000))
        // A camera that really stopped says so, and never borrows the stale wording.
        camera.h = camera.h.copy(capture = CaptureState.IDLE, sampledAt = 1000)
        b.refresh(camera)
        val stopped = b.confirmationFailure(camera, 1000)
        assertTrue("got: $stopped", stopped == "SD recording stopped on the camera" || stopped == "no owned SD recording")
    }
}
class CaptureContinuityTest {
    /**
     * A long 8K record ticks sub-status and can momentarily fail to report its profile. Neither
     * means the recording stopped, and treating them as loss killed publication mid-session.
     */
    @Test fun ownershipSurvivesUnreadableProfileButNotARealChange() = runTest {
        val store = MemoryRecords(); val camera = FakeControls()
        val book = MasterRecordingController(store)
        book.start(camera, "live/rig", null)
        assertNull(book.confirmationFailure(camera, camera.h.sampledAt))

        // The camera cannot report its quality this poll: unknown, not a contradiction.
        camera.h = camera.h.copy(profile = null)
        book.refresh(camera)
        assertNotNull(book.state.value.ownedId)
        assertNull(book.confirmationFailure(camera, camera.h.sampledAt))

        // The capture clock advancing is ordinary progress, not a restart.
        camera.h = camera.h.copy(profile = RecordingProfile.MASTER_8K30, captureTime = camera.h.captureTime + 600)
        book.refresh(camera)
        assertNotNull(book.state.value.ownedId)

        // Observed on an 8K cellular run: the clock restarts at each auto-split segment while the
        // same recording continues. Only a new capture generation means a new capture.
        camera.h = camera.h.copy(captureTime = 0)
        book.refresh(camera)
        assertNotNull(book.state.value.ownedId)
        assertNull(book.confirmationFailure(camera, camera.h.sampledAt))

        // A genuinely different capture is still refused, and says which evidence convicted it.
        camera.h = camera.h.copy(captureGeneration = camera.h.captureGeneration + 1)
        val why = book.confirmationFailure(camera, camera.h.sampledAt)
        assertTrue(why!!, why.contains("changed on the camera") || why.contains("capture restarted"))
        book.refresh(camera)
        assertNull(book.state.value.ownedId)
        assertEquals("uncertain", store.all().single().phase)
    }
}
