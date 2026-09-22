package com.wozway.app

import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.file.Files

class PhoneSessionLogsTest {
    private val recording = "11111111-2222-4333-8444-555555555555"
    private val root: File = Files.createTempDirectory("phone-logs").toFile().also { it.deleteOnExit() }
    private var clock = 1_795_880_000_000L
    private var free = Long.MAX_VALUE
    private fun logs() = PhoneSessionLogs(root, header = { JSONObject().put("app_version_code", 71) }, now = { clock }, elapsedNanos = { clock * 1000 }, freeBytes = { free })
    private fun lines(file: File) = file.readLines().map(::JSONObject)
    private fun dir(name: String) = File(root, name).listFiles().orEmpty().sortedBy { it.name }
    private fun sample(n: Int) = JSONObject().put("type", "sensor_update").put("data", JSONObject().put("n", n))

    @Test fun nothingIsWrittenOutsideARecording() {
        val logs = logs()
        logs.record(sample(1), sent = true); logs.recordingChanged(null); logs.flush()
        assertTrue(dir("open").isEmpty() && dir("ready").isEmpty())
    }

    @Test fun aRecordingKeepsEverySampleWhetherOrNotTheServerGotIt() {
        val logs = logs()
        logs.recordingChanged(recording)
        logs.record(sample(1), sent = true); logs.note("control_waiting"); logs.record(sample(2), sent = false)
        clock += 5000; logs.recordingChanged(null)
        val file = dir("ready").single()
        assertEquals("phone-log_${recording}_1795880000000.jsonl", file.name)
        val rows = lines(file)
        assertEquals(listOf("phone_log_header", "phone_log", "phone_event", "phone_log", "phone_log_end"), rows.map { it.getString("type") })
        assertEquals(recording, rows[0].getString("recording_id")); assertEquals(71, rows[0].getInt("app_version_code"))
        assertEquals(listOf(true, false), rows.filter { it.getString("type") == "phone_log" }.map { it.getBoolean("sent") })
        assertEquals(2, rows[3].getJSONObject("message").getJSONObject("data").getInt("n"))
        assertEquals("recording_ended", rows.last().getString("reason"))
        assertTrue(dir("open").isEmpty())
    }

    @Test fun aServiceRestartMidRecordingKeepsBothPartsAndStartsANewOne() {
        val first = logs(); first.recordingChanged(recording); first.record(sample(1), true); first.close()
        assertEquals(1, dir("open").size) // left open: the recording may continue
        clock += 60_000
        val second = logs(); second.recordingChanged(recording); second.record(sample(2), true); second.recordingChanged(null)
        val ready = dir("ready")
        assertEquals(2, ready.size)
        assertEquals(1, lines(ready[0]).count { it.getString("type") == "phone_log" })
        assertEquals(1, lines(ready[1]).count { it.getString("type") == "phone_log" })
    }

    @Test fun aStrayPartFromAnEndedRecordingIsClosedOnceTheJournalIsKnown() {
        logs().apply { recordingChanged(recording); record(sample(1), true); close() }
        logs().recordingChanged(null)
        assertEquals(1, dir("ready").size); assertTrue(dir("open").isEmpty())
    }

    @Test fun lowStorageStopsTheLogInsteadOfFillingThePhone() {
        val logs = logs(); logs.recordingChanged(recording)
        free = 0
        repeat(500) { logs.record(sample(it), true) }
        logs.recordingChanged(null)
        val rows = lines(dir("ready").single())
        assertTrue(rows.any { it.getString("type") == "phone_log_stopped" })
        assertTrue(rows.count { it.getString("type") == "phone_log" } < 200)
        assertNotNull(logs.lastError)
    }

    @Test fun uploadedLogsMoveAsideAndAreLaterPrunedButUnuploadedOnesNeverAre() = runTest {
        val logs = logs(); logs.recordingChanged(recording); logs.record(sample(1), true); logs.recordingChanged(null)
        val gateway = FakeGateway()
        gateway.failPutNumber = 1
        val upload = PhoneLogUpload(logs) { ArchiveUploader(gateway, "rig") }
        assertEquals(0, upload.run()); assertNotNull(upload.lastError); assertEquals(1, logs.pending().size)
        assertEquals(1, upload.run()); assertNull(upload.lastError)
        assertTrue(logs.pending().isEmpty()); assertEquals(1, dir("archived").size)
        val stored = gateway.imports.values.single()
        assertEquals(recording, stored.manifest.getString("recordingId")); assertEquals("phone", stored.manifest.getString("uploader"))
        // Another closed log waits; the archived one ages out after 30 days.
        logs.recordingChanged(recording); logs.recordingChanged(null)
        clock += 31L * 24 * 3600_000
        logs.prune()
        assertTrue(dir("archived").isEmpty()); assertEquals(1, logs.pending().size)
    }
}
