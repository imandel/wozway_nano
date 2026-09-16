package com.wozway.app

import android.util.AtomicFile
import com.wozway.camera.MasterRecording
import com.wozway.camera.RecordingJson
import com.wozway.camera.RecordingStore
import java.io.File

/** App-private metadata only. Camera SD files are never modified by the journal or ingest. */
class RecordingJournal(private val directory: File) : RecordingStore {
    init { check(directory.mkdirs() || directory.isDirectory) }
    override fun all(): List<MasterRecording> {
        val files = checkNotNull(directory.listFiles()).mapNotNull {
            when { it.name.endsWith(".json.bak") -> File(directory, it.name.removeSuffix(".bak")); it.extension == "json" -> it; else -> null }
        }.distinct()
        check(files.size <= 1000) { "Recording journal needs archival before further SD control" }
        // Corruption is an error, never silently reset into permission to start/stop capture.
        return files.map { file -> AtomicFile(file).openRead().use {
            check(it.channel.size() <= 4 * 1024 * 1024) { "Oversized recording journal" }
            RecordingJson.decode(it.readBytes().toString(Charsets.UTF_8))
        } }
    }
    override fun delete(id: String) {
        require(id.matches(Regex("[a-f0-9-]{36}")))
        AtomicFile(File(directory, "$id.json")).delete()
        check(!File(directory, "$id.json").exists()) { "Recording metadata could not be removed" }
    }
    override fun save(record: MasterRecording) {
        require(record.id.matches(Regex("[a-f0-9-]{36}")))
        val file = AtomicFile(File(directory, "${record.id}.json"))
        val stream = file.startWrite()
        try { stream.write(RecordingJson.encode(record).toByteArray()); file.finishWrite(stream) }
        catch (e: Throwable) { file.failWrite(stream); throw e }
    }
}
