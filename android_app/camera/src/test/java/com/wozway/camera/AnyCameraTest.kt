package com.wozway.camera

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

/** Any X5 may record; identity is per recording, and a swapped camera never inherits authority. */
@OptIn(ExperimentalCoroutinesApi::class)
class AnyCameraTest {
    private suspend fun refuses(action: suspend () -> Unit) { assertTrue(runCatching { action() }.isFailure) }

    @Test fun anyCameraRecordsAndEachRecordKeepsItsOwnSerial() = runTest {
        val store = MemoryRecords(); val b = MasterRecordingController(store)
        for (serial in listOf("IAHEA2501KSJW4", "IAHEA2511WE4TS")) {
            val c = FakeControls().apply { h = h.copy(serial = serial) }
            b.start(c, "live/rig", null); b.stop(c)
        }
        assertEquals(listOf("IAHEA2501KSJW4", "IAHEA2511WE4TS"), store.all().map { it.serial }.sorted())
        assertTrue(store.all().all { it.phase == "finalized" })
    }

    @Test fun aDifferentCameraDuringARecordingRevokesAuthorityAndIsNeverStopped() = runTest {
        val store = MemoryRecords(); val c = FakeControls().apply { h = h.copy(serial = "CAMERA-A") }
        val b = MasterRecordingController(store); b.start(c, "live/rig", null)
        // Same connection id and generation on purpose: only the serial reveals the swap.
        c.h = c.h.copy(serial = "CAMERA-B")
        b.refresh(c)
        assertFalse(b.recordingConfirmed(c, 1000))
        assertNull(b.state.value.ownedId)
        assertEquals("uncertain", store.all().single().phase)
        assertTrue(store.all().single().error!!.contains("different camera"))
        refuses { b.stop(c) }; assertEquals(0, c.stops)
        refuses { b.endSession(c) }; assertEquals(0, c.stops)
    }

    @Test fun recordingsAreDeletedOnlyFromTheCameraThatMadeThem() = runTest {
        val store = MemoryRecords(); val a = FakeControls().apply { h = h.copy(serial = "CAMERA-A") }
        val b = MasterRecordingController(store); b.start(a, "live/rig", null); b.stop(a)
        val id = store.all().single().id
        val other = FakeControls().apply { h = h.copy(serial = "CAMERA-B"); paths = a.paths }
        refuses { b.deleteRecordings(other, listOf(id)) }
        assertTrue(other.deleted.isEmpty()); assertEquals(1, store.all().size)
        assertEquals(2, b.deleteRecordings(a, listOf(id)))
    }

    @Test fun aBlankIdentityIsNeverEnoughToRecord() = runTest {
        val c = FakeControls().apply { h = h.copy(serial = "") }
        refuses { MasterRecordingController(MemoryRecords()).start(c, "live/rig", null) }
        assertEquals(0, c.starts)
    }
}
