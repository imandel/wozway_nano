package com.wozway.camera

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.*
import java.security.MessageDigest

const val MASTER_CHUNK_BYTES = 4 * 1024 * 1024
data class MasterFile(val id: String, val path: String, val size: Long)
data class ArchiveProgress(val offset: Long, val complete: Boolean)
interface MasterSource {
    suspend fun size(path: String): Long
    suspend fun read(path: String, offset: Long, length: Int): ByteArray
}
interface MasterArchiveClient {
    suspend fun begin(manifest: String): Map<String, ArchiveProgress>
    suspend fun chunk(file: MasterFile, offset: Long, bytes: ByteArray, sha256: String)
    suspend fun complete(file: MasterFile, sha256: String)
}
/** One bounded chunk at a time. Resumes UPLOAD, rereading source prefixes to verify whole-file SHA. */
class MasterTransfer(private val source: MasterSource, private val archive: MasterArchiveClient,
    private val requireSafe: suspend () -> Unit) {
    suspend fun run(record: MasterRecording, progress: (Long, Long) -> Unit) {
        require(record.phase == "finalized" && record.files.isNotEmpty() && record.files.size <= 128)
        requireSafe()
        val files = record.files.map { path -> MasterFile(sha256(path.toByteArray()), path, source.size(path).also {
            check(it in 1..(256L * 1024 * 1024 * 1024)) { "Invalid or oversized master" }
        }) }
        val total = files.sumOf { it.size }; check(total <= 1024L * 1024 * 1024 * 1024)
        val manifest = buildJsonObject {
            put("record", Json.parseToJsonElement(RecordingJson.encode(record, false)))
            put("files", JsonArray(files.map { f -> buildJsonObject { put("id", f.id); put("path", f.path); put("size", f.size) } }))
        }.toString()
        requireSafe()
        val previous = archive.begin(manifest)
        var done = 0L
        for (file in files) {
            val saved = checkNotNull(previous[file.id]) { "Archive omitted a file" }
            check(saved.offset in 0..file.size && (saved.offset % MASTER_CHUNK_BYTES == 0L || saved.offset == file.size)) { "Invalid archive resume offset" }
            if (saved.complete) { check(saved.offset == file.size); done += file.size; progress(done, total); continue }
            val digest = MessageDigest.getInstance("SHA-256")
            var offset = 0L
            while (offset < file.size) {
                currentCoroutineContext().ensureActive(); requireSafe()
                val count = minOf(MASTER_CHUNK_BYTES.toLong(), file.size - offset).toInt()
                val bytes = source.read(file.path, offset, count)
                check(bytes.size == count) { "Short camera file read; archive remains partial" }
                digest.update(bytes)
                if (offset >= saved.offset) archive.chunk(file, offset, bytes, sha256(bytes))
                offset += count; progress(done + offset, total)
            }
            requireSafe()
            check(source.size(file.path) == file.size) { "Camera master changed during ingest" }
            archive.complete(file, hex(digest.digest()))
            done += file.size; progress(done, total)
        }
    }
    companion object {
        fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it.toInt() and 255) }
        fun sha256(bytes: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(bytes))
    }
}
