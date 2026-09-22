package com.wozway.app

import android.content.Context
import com.wozway.camera.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import okhttp3.*
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Follow Android routing, including VPN/cellular. Never pin archive sockets outside the VPN. */
internal fun archiveUploadClient(): OkHttpClient = OkHttpClient.Builder()
    .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
    // One 8 MiB part per call; generous enough for a slow mobile uplink.
    .writeTimeout(2, TimeUnit.MINUTES).readTimeout(2, TimeUnit.MINUTES).callTimeout(5, TimeUnit.MINUTES).build()

internal fun usbFileClient(): OkHttpClient = OkHttpClient.Builder().proxy(Proxy.NO_PROXY)
    .followRedirects(false).followSslRedirects(false).connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
    .retryOnConnectionFailure(false).callTimeout(90, TimeUnit.SECONDS).build()

internal fun cameraRangeRequest(url: String, offset: Long, length: Int): Request = Request.Builder().url(url)
    .header("Range", "bytes=$offset-${offset + length - 1}")
    // The SDK proxy can emit media beyond the declared range: discard this socket afterwards.
    .header("Connection", "close").header("Accept-Encoding", "identity").build()

/**
 * USB camera → R2, directly through the gateway's checksummed import protocol: no server disk in
 * between, so file size is not limited by the server. Each file is read once to build its per-part
 * checksums (saved, so an interruption does not repeat it), then only parts R2 lacks are sent.
 * SD files are never modified or deleted here.
 */
class MasterIngest(private val context: Context) {
    data class State(val phase: String = "idle", val recordingId: String? = null, val bytes: Long = 0, val total: Long = 0, val error: String? = null)
    private val mutable = MutableStateFlow(State())
    val state = mutable.asStateFlow()
    private val manifests = File(context.filesDir, "archive-manifests")

    fun alreadySynced() { mutable.value = State("complete") }

    suspend fun run(record: MasterRecording, camera: CameraControls, archiveOrigin: String, key: String, requireNetwork: () -> Unit) {
        mutable.value = State("running", record.id)
        val local = usbFileClient()
        val remote = OkHttpArchive(archiveOrigin, archiveUploadClient())
        try {
            require(record.phase == "finalized" && record.files.isNotEmpty() && record.files.size <= 128)
            val paths = camera.files().toSet()
            check(record.files.all { it in paths }) { "One or more finalized SD masters are missing" }
            val sizes = mutableMapOf<String, Long>()
            suspend fun range(path: String, offset: Long, length: Int): ByteArray {
                val reply = local.request(cameraRangeRequest(camera.fileUrl(path), offset, length), length)
                check(reply.code == 206) { "Camera file proxy must support bounded byte ranges (HTTP ${reply.code})" }
                val match = Regex("bytes ([0-9]+)-([0-9]+)/([0-9]+)").matchEntire(reply.headers["Content-Range"] ?: "") ?: error("Missing camera byte-range metadata")
                check(match.groupValues[1].toLong() == offset && match.groupValues[2].toLong() == offset + length - 1 && reply.bytes.size == length) { "Camera returned the wrong byte range" }
                val size = match.groupValues[3].toLong()
                check(sizes[path] == null || sizes[path] == size) { "Camera file size changed" }
                sizes[path] = size
                return reply.bytes
            }
            val requireSafe: suspend () -> Unit = {
                requireNetwork()
                val h = camera.health()
                check(h.serial == record.serial && h.capture == CaptureState.IDLE) { "Camera must remain idle and match the recording during ingest" }
            }
            requireSafe()
            val uploader = ArchiveUploader(remote, key, requireSafe)
            val sources = record.files.map { path ->
                range(path, 0, 1)
                val size = sizes.getValue(path)
                check(size in 1..(ARCHIVE_PART_BYTES.toLong() * 10_000)) { "Invalid or oversized master" }
                path to object : ArchiveSource {
                    override val size = size
                    // The camera proxy has only been exercised with 4 MiB ranges; assemble parts from those.
                    override suspend fun read(offset: Long, length: Int): ByteArray {
                        val out = java.io.ByteArrayOutputStream(length)
                        var at = 0
                        while (at < length) { val n = minOf(MASTER_CHUNK_BYTES, length - at); out.write(range(path, offset + at, n)); at += n }
                        return out.toByteArray()
                    }
                }
            }
            val total = sources.sumOf { it.second.size } * 2 // checksum pass + upload pass
            var done = 0L
            for ((path, source) in sources) {
                val name = path.substringAfterLast('/')
                val cache = File(manifests, "${sha256Hex("$archiveOrigin|${record.id}|$path".toByteArray())}.json")
                var manifest = runCatching { ArchiveManifest.fromJson(JSONObject(cache.readText())) }.getOrNull()
                    ?.takeIf { it.name == name && it.size == source.size && it.recordingId == record.id }
                if (manifest == null) {
                    val base = done
                    manifest = uploader.manifest(name, source, record.id) { b -> mutable.value = State("checksumming", record.id, base + b, total) }
                    manifests.mkdirs()
                    val temporary = File(manifests, "${cache.name}.tmp")
                    temporary.writeText(manifest.toJson().toString()); check(temporary.renameTo(cache)) { "Could not save checksum manifest" }
                }
                done += source.size
                val base = done
                try { uploader.upload(manifest, source) { b -> mutable.value = State("uploading", record.id, base + b, total) } }
                catch (e: ArchiveSourceChanged) { cache.delete(); throw e }
                done += source.size
                cache.delete()
                mutable.value = State("uploading", record.id, done, total)
            }
            mutable.value = State("complete", record.id, total, total)
        } catch (e: Exception) {
            mutable.value = mutable.value.copy(phase = if (e is CancellationException) "paused" else "error", error = e.message?.take(1500))
            throw e
        } finally {
            try { remote.shutdown() } finally {
                local.dispatcher.cancelAll(); local.connectionPool.evictAll(); local.dispatcher.executorService.shutdown()
            }
        }
    }

    private data class Reply(val code: Int, val headers: Headers, val bytes: ByteArray)
    private suspend fun OkHttpClient.request(request: Request, limit: Int): Reply = suspendCancellableCoroutine { c ->
        val call = newCall(request)
        c.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                // ProtocolException may contain raw media bytes, not a safe UI/log message.
                c.resumeWithException(IOException("Transfer HTTP failure (${e.javaClass.simpleName}); partial archive retained", e))
            }
            override fun onResponse(call: Call, response: Response) {
                try {
                    val reply = response.use {
                        val body = checkNotNull(it.body); check(body.contentLength() <= limit) { "HTTP response exceeds bounded transfer size" }
                        val source = body.source(); source.request(limit + 1L)
                        check(source.buffer.size <= limit) { "Chunked response exceeds bounded transfer size" }
                        Reply(it.code, it.headers, source.readByteArray())
                    }
                    c.resume(reply)
                } catch (e: Exception) {
                    c.resumeWithException(if (e is IOException) IOException("Transfer body read failed (${e.javaClass.simpleName}); partial archive retained", e) else e)
                }
            }
        })
    }
}
