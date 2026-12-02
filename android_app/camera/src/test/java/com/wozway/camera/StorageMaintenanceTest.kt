package com.wozway.camera

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

/** Deleting or formatting is remote housekeeping, never a way around capture ownership. */
@OptIn(ExperimentalCoroutinesApi::class)
class StorageMaintenanceTest {
    private suspend fun refuses(action: suspend () -> Unit) { assertTrue(runCatching { action() }.isFailure) }
    private suspend fun finalizedRig(): Triple<MemoryRecords, FakeControls, MasterRecordingController> {
        val store = MemoryRecords(); val camera = FakeControls()
        val book = MasterRecordingController(store)
        book.start(camera, "live/rig", 1234); book.stop(camera)
        return Triple(store, camera, book)
    }

    @Test fun deletionRemovesOnlyTheNamedMasterItsProxiesAndItsJournalEntry() = runTest {
        val (store, camera, book) = finalizedRig()
        camera.paths = camera.paths + listOf("/DCIM/Camera01/VID_20260916_153711_00_029.insv",
            "/DCIM/Camera01/LRV_20260916_153711_01_029.lrv", "/DCIM/Camera01/VID_20260916_160000_00_030.insv")
        val id = store.all().single().id
        val removed = book.deleteRecordings(camera, listOf(id))
        assertEquals(2, removed)
        assertEquals(setOf("/DCIM/new_00.insv", "/DCIM/new_10.insv"), camera.deleted.single())
        assertTrue(store.all().isEmpty())
        assertTrue(camera.paths.containsAll(listOf("/DCIM/old.insv", "/DCIM/Camera01/VID_20260916_160000_00_030.insv")))
    }

    @Test fun proxiesMatchOnlyTheSameClipAndNeverUnrelatedOrUnnamedFiles() {
        val masters = setOf("/DCIM/Camera01/VID_20260916_153711_00_029.insv")
        val inventory = listOf("/DCIM/Camera01/VID_20260916_153711_00_029.insv",
            "/DCIM/Camera01/LRV_20260916_153711_01_029.lrv", "/DCIM/Camera01/LRV_20260916_153711_01_030.lrv",
            "/DCIM/Camera02/LRV_20260916_153711_01_029.lrv", "/DCIM/Camera01/LRV_20260916_160000_01_029.lrv",
            "/DCIM/Camera01/notes.txt")
        assertEquals(setOf("/DCIM/Camera01/LRV_20260916_153711_01_029.lrv"),
            MasterRecordingController.proxyPaths(masters, inventory))
        assertEquals(emptySet<String>(), MasterRecordingController.proxyPaths(setOf("/DCIM/handmade.insv"), inventory))
    }

    @Test fun deletionRefusesOwnedCaptureForeignSerialUnknownStateAndMissingMedia() = runTest {
        val (store, camera, book) = finalizedRig()
        val id = store.all().single().id
        book.start(camera, "live/rig", null)
        refuses { book.deleteRecordings(camera, listOf(id)) }   // a live lease
        book.disconnected()                                     // losing USB clears the lease, not the media
        for (state in listOf(CaptureState.RECORDING, CaptureState.SAVING, CaptureState.UNKNOWN, CaptureState.BUSY)) {
            val busy = FakeControls(); busy.h = busy.h.copy(capture = state)
            refuses { book.deleteRecordings(busy, listOf(id)) }
        }
        val foreign = FakeControls(); foreign.h = foreign.h.copy(serial = "other-camera")
        refuses { book.deleteRecordings(foreign, listOf(id)) }
        refuses { book.deleteRecordings(camera, emptyList()) }
        refuses { book.deleteRecordings(camera, listOf("00000000-0000-0000-0000-000000000000")) }
        val gone = FakeControls(); gone.paths = listOf("/DCIM/unrelated.insv")
        refuses { book.deleteRecordings(gone, listOf(id)) }
        assertTrue(camera.deleted.isEmpty())
        assertEquals(2, store.all().size)   // both finalized runs are still journaled
    }

    @Test fun formattingClearsTheJournalOnlyAfterTheCameraConfirmsAnEmptyCard() = runTest {
        val (store, camera, book) = finalizedRig()
        assertEquals(1, book.formatStorage(camera))
        assertEquals(1, camera.formats)
        assertTrue(store.all().isEmpty())
        assertTrue(camera.paths.isEmpty())
    }

    @Test fun formattingRefusesWhileCaptureIsOwnedOrTheCameraIsNotVerifiedIdle() = runTest {
        val (_, camera, book) = finalizedRig()
        book.start(camera, "live/rig", null)
        refuses { book.formatStorage(camera) }
        book.disconnected()
        val busy = FakeControls(); busy.h = busy.h.copy(capture = CaptureState.RECORDING)
        refuses { book.formatStorage(busy) }
        assertEquals(0, busy.formats)
    }

    @Test fun formattingOneCameraKeepsOtherCamerasRecordings() = runTest {
        val store = MemoryRecords(); val book = MasterRecordingController(store)
        val a = FakeControls().apply { h = h.copy(serial = "CAMERA-A") }; book.start(a, "live/rig", null); book.stop(a)
        val b = FakeControls().apply { h = h.copy(serial = "CAMERA-B") }; book.start(b, "live/rig", null); book.stop(b)
        assertEquals(1, book.formatStorage(b))
        assertEquals(1, b.formats); assertEquals(listOf("CAMERA-A"), store.all().map { it.serial })
    }

    @Test fun aFailedCameraDeletionKeepsTheJournalEntry() = runTest {
        val (store, camera, book) = finalizedRig()
        camera.deleteAction = { error("camera refused") }
        refuses { book.deleteRecordings(camera, listOf(store.all().single().id)) }
        assertEquals(1, store.all().size)
    }
}

class ThermalReportingTest {
    /** The SDK reports thermal changes only; absence must never be read as "cool". */
    @Test fun thermalStateCarriesItsOwnTimestampSoSilenceIsVisible() {
        val never = CameraHealth("S", null, "c", CaptureState.IDLE, 1, 0, 100, null, null, null, null, null, null)
        assertNull(never.temperature)
        assertNull(never.temperatureAt)
        val reported = never.copy(temperature = "HIGH", temperatureAt = 9_000)
        assertEquals("HIGH", reported.temperature)
        assertEquals(9_000L, reported.temperatureAt)
    }
}
