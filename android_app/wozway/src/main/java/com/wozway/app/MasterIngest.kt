package com.wozway.app

import android.content.Context
import android.net.*
import com.wozway.camera.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Follow Android routing, including VPN/cellular. Never pin archive sockets outside the VPN. */
internal fun archiveHttpClient(): OkHttpClient = OkHttpClient.Builder()
    .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
    .readTimeout(30, TimeUnit.MINUTES).callTimeout(90, TimeUnit.SECONDS).build()

internal fun usbFileClient(): OkHttpClient = OkHttpClient.Builder().proxy(Proxy.NO_PROXY)
    .followRedirects(false).followSslRedirects(false).connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
    .retryOnConnectionFailure(false).callTimeout(90, TimeUnit.SECONDS).build()

internal fun cameraRangeRequest(url: String, offset: Long, length: Int): Request = Request.Builder().url(url)
    .header("Range", "bytes=$offset-${offset + length - 1}")
    // The SDK proxy can emit media beyond the declared range: discard this socket afterwards.
    .header("Connection", "close").header("Accept-Encoding", "identity").build()

/** Explicit USB-camera → archive transfer over Android normal routing. Metered data is allowed. */
class MasterIngest(private val context: Context) {
    data class State(val phase: String = "idle", val recordingId: String? = null, val bytes: Long = 0, val total: Long = 0, val error: String? = null)
    private val mutable = MutableStateFlow(State())
    val state = mutable.asStateFlow()

    fun alreadySynced() { mutable.value = State("complete") }

    suspend fun run(record: MasterRecording, camera: CameraControls, base: String, key: String) {
        mutable.value = State("running", record.id)
        val remote = archiveHttpClient()
        val connectivity = context.getSystemService(ConnectivityManager::class.java)
        val local = usbFileClient()
        try {
            val archiveUrl = "$base/api/masters/${record.id}"
            val paths = camera.files().toSet()
            check(record.files.all { it in paths }) { "One or more finalized SD masters are missing" }
            val sizes = mutableMapOf<String, Long>()
            suspend fun range(path: String, offset: Long, length: Int): Reply {
                val url = camera.fileUrl(path)
                val reply = local.request(cameraRangeRequest(url, offset, length), length)
                check(reply.code == 206) { "Camera file proxy must support bounded byte ranges (HTTP ${reply.code})" }
                val match = Regex("bytes ([0-9]+)-([0-9]+)/([0-9]+)").matchEntire(reply.headers["Content-Range"] ?: "") ?: error("Missing camera byte-range metadata")
                check(match.groupValues[1].toLong() == offset && match.groupValues[2].toLong() == offset + length - 1 && reply.bytes.size == length) { "Camera returned the wrong byte range" }
                val size = match.groupValues[3].toLong()
                check(sizes[path] == null || sizes[path] == size) { "Camera file size changed" }
                sizes[path] = size
                return reply
            }
            val source = object : MasterSource {
                override suspend fun size(path: String): Long { range(path, 0, 1); return sizes.getValue(path) }
                override suspend fun read(path: String, offset: Long, length: Int) = range(path, offset, length).bytes
            }
            suspend fun api(url: String, method: String, body: ByteArray? = null, headers: Map<String, String> = emptyMap()): JSONObject {
                check(connectivity.activeNetwork != null) { "No network available; partial progress retained, retry to resume" }
                val builder = Request.Builder().url(url).header("Authorization", "Bearer $key")
                headers.forEach { (k, v) -> builder.header(k, v) }
                val media = if (method == "PUT") "application/octet-stream" else "application/json"
                val request = builder.method(method, body?.toRequestBody(media.toMediaType())).build()
                val response = remote.request(request, 128 * 1024, verifying = url.endsWith("/complete"))
                check(response.code in 200..299) { "Archive HTTP ${response.code}; partial progress retained, retry to resume" }
                return JSONObject(response.bytes.toString(Charsets.UTF_8))
            }
            val archive = object : MasterArchiveClient {
                override suspend fun begin(manifest: String): Map<String, ArchiveProgress> {
                    val files = api(archiveUrl, "POST", manifest.toByteArray()).getJSONObject("files")
                    return files.keys().asSequence().associateWith { id -> files.getJSONObject(id).let { ArchiveProgress(it.getLong("offset"), it.getBoolean("complete")) } }
                }
                override suspend fun chunk(file: MasterFile, offset: Long, bytes: ByteArray, sha256: String) {
                    val ack = api("$archiveUrl/files/${file.id}", "PUT", bytes, mapOf("X-Upload-Offset" to offset.toString(), "X-Chunk-Sha256" to sha256))
                    check(ack.getLong("offset") == offset + bytes.size) { "Archive offset acknowledgement mismatch" }
                }
                override suspend fun complete(file: MasterFile, sha256: String) {
                    val ack = api("$archiveUrl/files/${file.id}/complete", "POST", JSONObject().put("sha256", sha256).toString().toByteArray())
                    check(ack.getBoolean("complete") && ack.getString("sha256") == sha256) { "Master checksum acknowledgement missing" }
                }
            }
            MasterTransfer(source, archive) {
                check(connectivity.activeNetwork != null) { "No network available; partial progress retained, retry to resume" }
                val h = camera.health()
                check(h.serial == record.serial && h.capture == CaptureState.IDLE) { "Camera must remain idle and match the recording during ingest" }
            }.run(record) { bytes, total -> mutable.value = State("running", record.id, bytes, total) }
            mutable.value = mutable.value.copy(phase = "complete")
        } catch (e: Exception) {
            mutable.value = mutable.value.copy(phase = if (e is CancellationException) "paused" else "error", error = e.message?.take(1500))
            throw e
        } finally {
            try {
                remote.dispatcher.cancelAll(); remote.connectionPool.evictAll(); remote.dispatcher.executorService.shutdown()
            } finally {
                local.dispatcher.cancelAll(); local.connectionPool.evictAll(); local.dispatcher.executorService.shutdown()
            }
        }
    }

    private data class Reply(val code: Int, val headers: Headers, val bytes: ByteArray)
    private suspend fun OkHttpClient.request(request: Request, limit: Int, verifying: Boolean = false): Reply = suspendCancellableCoroutine { c ->
        val call = newCall(request)
        if (verifying) call.timeout().timeout(30, TimeUnit.MINUTES)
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
