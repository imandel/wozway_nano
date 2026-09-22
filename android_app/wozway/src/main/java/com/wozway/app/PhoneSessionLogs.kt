package com.wozway.app

import org.json.JSONObject
import java.io.BufferedWriter
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStreamWriter

/**
 * The phone's own copy of what it reports during an SD recording: every sensor sample and speech
 * event (and whether the control link took it), plus connection and session markers. Written
 * whether or not the server hears it, so a dropped connection or a lost server no longer costs a
 * session's sensor record. Closed logs are uploaded straight to R2 afterwards.
 *
 * Under [root]: `open/` is being written, `ready/` is closed and awaiting upload, `archived/` is
 * verified in R2 and kept [keepArchivedMs] more. One file per service run within a recording, named
 * `phone-log_<recording id>_<opened ms>.jsonl`. Unuploaded logs are never deleted.
 */
class PhoneSessionLogs(private val root: File,
    private val header: () -> JSONObject = { JSONObject() },
    private val now: () -> Long = System::currentTimeMillis,
    private val elapsedNanos: () -> Long = System::nanoTime,
    private val freeBytes: (File) -> Long = { it.usableSpace },
    private val keepArchivedMs: Long = 30L * 24 * 3600_000,
    private val minFreeBytes: Long = 512L * 1024 * 1024) {
    companion object {
        val NAME = Regex("^phone-log_([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})_(\\d{13})\\.jsonl$")
        private const val STORAGE_CHECK_EVERY = 200
    }
    private val open = File(root, "open")
    private val ready = File(root, "ready")
    private val archived = File(root, "archived")
    private class Current(val id: String, val file: File, val out: BufferedWriter) { var lines = 0L }
    private var current: Current? = null
    private var swept = false   // leftovers from a previous service run are closed on the first known state
    private var stopped = false // storage low: stop writing rather than fill the phone
    @Volatile var lastError: String? = null
        private set

    val recordingId: String? @Synchronized get() = current?.id

    /** Called with the owned SD recording once the journal is known (null = none). */
    @Synchronized fun recordingChanged(id: String?) {
        if (swept && current?.id == id) return
        finish("recording_ended")
        // Parts left open by a previous service run (crash, restart, update) are complete as they are.
        for (stray in open.listFiles().orEmpty()) if (NAME.matches(stray.name)) moveTo(stray, ready)
        swept = true
        if (id == null) return
        try {
            open.mkdirs(); ready.mkdirs()
            var opened = now()
            var file = File(open, "phone-log_${id}_$opened.jsonl")
            while (file.exists() || File(ready, file.name).exists() || File(archived, file.name).exists()) { opened++; file = File(open, "phone-log_${id}_$opened.jsonl") }
            val out = BufferedWriter(OutputStreamWriter(FileOutputStream(file, true), Charsets.UTF_8), 64 * 1024)
            current = Current(id, file, out).also { stopped = false; lastError = null }
            line(JSONObject(header().toString()).put("type", "phone_log_header").put("recording_id", id)
                .put("opened_at_ms", opened).put("elapsed_ns", elapsedNanos()))
            out.flush()
        } catch (e: Exception) { current = null; lastError = "Phone log unavailable: ${e.javaClass.simpleName}" }
    }

    /** A message the phone produced; [sent] is whether the control socket accepted it, not server receipt. */
    @Synchronized fun record(message: JSONObject, sent: Boolean) {
        val c = current ?: return
        if (stopped) return
        if (c.lines % STORAGE_CHECK_EVERY == 0L && freeBytes(root) < minFreeBytes) {
            line(JSONObject().put("type", "phone_log_stopped").put("reason", "storage_low").put("logged_at_ms", now()))
            stopped = true; lastError = "Phone storage low: session log paused"; flush(); return
        }
        line(JSONObject().put("type", "phone_log").put("logged_at_ms", now()).put("elapsed_ns", elapsedNanos())
            .put("sent", sent).put("message", message))
    }
    /** Connection and workflow transitions: they explain gaps in what the server received. */
    @Synchronized fun note(event: String, detail: String? = null) {
        if (current == null || stopped) return
        line(JSONObject().put("type", "phone_event").put("event", event).put("detail", detail ?: JSONObject.NULL)
            .put("logged_at_ms", now()).put("elapsed_ns", elapsedNanos()))
    }
    @Synchronized fun flush() {
        try { current?.out?.flush() } catch (e: Exception) { lastError = "Phone log write failed: ${e.javaClass.simpleName}" }
    }
    /** Service stopping: keep the part in open/ — the recording may continue under the next service run. */
    @Synchronized fun close() {
        val c = current ?: return
        try { c.out.flush(); c.out.close() } catch (_: Exception) {}
        current = null
    }

    fun pending(): List<File> = ready.listFiles().orEmpty().filter { NAME.matches(it.name) }.sortedBy { it.name }
    fun archive(file: File) { if (moveTo(file, archived)) File(archived, file.name).setLastModified(now()) }
    fun prune() {
        for (f in archived.listFiles().orEmpty()) if (NAME.matches(f.name) && now() - f.lastModified() > keepArchivedMs) f.delete()
    }
    fun summary(): String = when {
        lastError != null -> lastError!!
        current != null -> "recording ${current!!.id.take(8)}; ${pending().size} awaiting upload"
        else -> "${pending().size} awaiting upload"
    }

    private fun finish(reason: String) {
        val c = current ?: return
        try {
            line(JSONObject().put("type", "phone_log_end").put("reason", reason).put("closed_at_ms", now()).put("lines", c.lines))
            c.out.flush(); c.out.close()
        } catch (_: Exception) {}
        current = null
        moveTo(c.file, ready)
    }
    private fun line(value: JSONObject) {
        val c = current ?: return
        try { c.out.write(value.toString()); c.out.write("\n"); c.lines++ }
        catch (e: Exception) { lastError = "Phone log write failed: ${e.javaClass.simpleName}" }
    }
    private fun moveTo(file: File, dir: File): Boolean {
        dir.mkdirs()
        return file.renameTo(File(dir, file.name)).also { if (!it) lastError = "Could not move ${file.name}" }
    }
}

/** A closed local file as an upload source. */
class FileArchiveSource(private val file: File) : ArchiveSource {
    override val size: Long = file.length()
    override suspend fun read(offset: Long, length: Int): ByteArray = java.io.RandomAccessFile(file, "r").use { f ->
        val bytes = ByteArray(length); f.seek(offset)
        var read = 0
        while (read < length) { val n = f.read(bytes, read, length - read); if (n < 0) break; read += n }
        if (read == length) bytes else bytes.copyOf(read)
    }
}

/** Closed phone logs go straight to R2 on any network (they are small); stops at the first failure. */
class PhoneLogUpload(private val logs: PhoneSessionLogs, private val uploader: () -> ArchiveUploader?) {
    @Volatile var lastError: String? = null
        private set
    suspend fun run(): Int {
        val u = uploader() ?: return 0
        var uploaded = 0
        try {
            for (file in logs.pending()) {
                val id = PhoneSessionLogs.NAME.matchEntire(file.name)!!.groupValues[1]
                val source = FileArchiveSource(file)
                u.upload(u.manifest(file.name, source, id), source)
                logs.archive(file); uploaded++
            }
            lastError = null
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            lastError = "Phone log upload pending: ${e.message?.take(200)}"
        }
        logs.prune()
        return uploaded
    }
}
