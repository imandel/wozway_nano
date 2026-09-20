package com.wozway.app

import java.io.File
import java.nio.file.Files
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class DiagnosticUploadTest {
    private fun entries(vararg pairs: Pair<Long, String>) = pairs.map { DiagnosticRing.Entry(1_790_000_000_000, it.second, it.first) }

    @Test fun onlyUnacknowledgedEntriesAreSentAndBatchesStayBounded() {
        val all = (1L..300L).map { DiagnosticRing.Entry(1_790_000_000_000 + it, "usb_attached", it) }
        val pending = pendingDiagnostics(all, acked = 120)
        assertEquals(DIAGNOSTIC_BATCH, pending.size)
        assertEquals(121L, pending.first().seq)
        assertEquals(248L, pending.last().seq)
        assertTrue(pendingDiagnostics(all, acked = 300).isEmpty())
        // Out-of-order input is ordered before sending, never dropped.
        assertEquals(listOf(4L, 7L), pendingDiagnostics(entries(7L to "usb_attached", 4L to "usb_detached"), acked = 3).map { it.seq })
    }
    @Test fun theBatchCarriesOnlySequenceTimeAndAllowlistedEventNames() {
        val body = JSONObject(diagnosticBatch("11111111-1111-4111-8111-111111111111", entries(9L to "discontinuity_camera_lost")))
        assertEquals("11111111-1111-4111-8111-111111111111", body.getString("ring"))
        val entry = body.getJSONArray("entries").getJSONObject(0)
        assertEquals(setOf("seq", "at", "event"), entry.keys().asSequence().toSet())
        assertEquals(9L, entry.getLong("seq"))
        assertEquals("discontinuity_camera_lost", entry.getString("event"))
    }
    @Test fun acknowledgementsOnlyAdvanceAndNeverPastWhatWasSent() {
        val sent = entries(4L to "usb_attached", 5L to "usb_detached")
        assertEquals(5L, acceptedSequence(3, """{"acked":5}""", sent))
        // A server claiming more than it was given, or less than before, cannot rewind or overreach.
        assertEquals(5L, acceptedSequence(3, """{"acked":9999}""", sent))
        assertEquals(3L, acceptedSequence(3, """{"acked":1}""", sent))
        assertEquals(3L, acceptedSequence(3, "not json", sent))
        assertEquals(3L, acceptedSequence(3, """{"acked":5}""", emptyList()))
    }
    @Test fun sequencesSurviveRestartsAndOlderRingFilesAreNumberedOnce() {
        val dir = Files.createTempDirectory("ring").toFile()
        try {
            val file = File(dir, "diagnostic-ring.log")
            // A file written by an earlier build carries no sequences.
            file.writeText("1790000000001 service_started\n1790000000002 usb_attached\n")
            val first = DiagnosticRing()
            first.persistTo(file)
            assertEquals(listOf(1L, 2L), first.snapshot().map { it.seq })
            first.add("usb_detached")
            assertEquals(3L, first.snapshot().last().seq)

            val restarted = DiagnosticRing()
            restarted.persistTo(file)
            assertEquals(listOf(1L, 2L, 3L), restarted.snapshot().map { it.seq })
            restarted.add("camera_reconnect_attempt")
            assertEquals(4L, restarted.snapshot().last().seq)
            assertTrue(file.readLines().first().matches(Regex("""\d+ 1 service_started""")))

            // Entries recorded before a store is attached keep their order and are not lost.
            val buffered = DiagnosticRing()
            buffered.add("service_started")
            buffered.persistTo(File(dir, "fresh.log"))
            assertEquals(listOf(1L), buffered.snapshot().map { it.seq })
        } finally { dir.deleteRecursively() }
    }
    @Test fun theRingKeepsEverythingEvenWhenTheServerNeverAcknowledges() {
        val ring = DiagnosticRing()
        repeat(200) { ring.add("usb_attached") }
        assertEquals(128, ring.snapshot().size)
        // The oldest surviving entry keeps its original sequence, so the server sees the gap.
        assertEquals(73L, ring.snapshot().first().seq)
        assertEquals(200L, ring.snapshot().last().seq)
        assertEquals(128, pendingDiagnostics(ring.snapshot(), acked = 0, limit = 512).size)
    }
}
