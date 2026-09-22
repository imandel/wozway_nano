package com.wozway.app

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Fixed by the gateway (server/r2-worker/browser-uploads.js PART_SIZE). */
const val ARCHIVE_PART_BYTES = 8 * 1024 * 1024

/** One request to the R2 gateway. [auth] is the rig key or a short-lived upload capability. */
fun interface ArchiveHttp { suspend fun call(method: String, path: String, auth: String, body: ByteArray?): ArchiveReply }
data class ArchiveReply(val status: Int, val body: String)
interface ArchiveSource { val size: Long; suspend fun read(offset: Long, length: Int): ByteArray }
data class ArchiveReceipt(val id: String, val name: String, val size: Long, val sha256: String)

/** The bytes no longer match the manifest: hash again before retrying. Never a reason to retry blindly. */
class ArchiveSourceChanged(message: String) : IllegalStateException(message)

internal fun sha256Hex(bytes: ByteArray): String = hexOf(MessageDigest.getInstance("SHA-256").digest(bytes))
internal fun hexOf(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it.toInt() and 255) }

data class ArchiveManifest(val name: String, val size: Long, val sha256: String, val hashes: List<String>, val recordingId: String?) {
    /** The gateway's import id: SHA-256 of exactly this JSON. Valid names never need escaping. */
    val importId: String get() = sha256Hex("{\"name\":\"$name\",\"size\":$size,\"sha256\":\"$sha256\"}".toByteArray())
    fun toJson(): JSONObject = JSONObject().put("name", name).put("size", size).put("sha256", sha256)
        .put("hashes", JSONArray(hashes)).put("recordingId", recordingId ?: JSONObject.NULL).put("uploader", "phone")
    companion object {
        fun fromJson(v: JSONObject): ArchiveManifest {
            val hashes = v.getJSONArray("hashes").let { a -> (0 until a.length()).map { a.getString(it) } }
            return ArchiveManifest(v.getString("name"), v.getLong("size"), v.getString("sha256"), hashes,
                if (v.isNull("recordingId")) null else v.getString("recordingId"))
        }
    }
}

/**
 * The phone's client for the gateway's checksummed import protocol, the same one the laptop upload
 * page uses: files go straight to R2, verified part by part, resumable from R2's own state, with
 * no server disk in between. Used for SD originals and for the phone's own session logs.
 */
class ArchiveUploader(private val http: ArchiveHttp, private val rigKey: String, private val requireSafe: suspend () -> Unit = {}) {
    companion object {
        val NAME = Regex("^[A-Za-z0-9][A-Za-z0-9_. -]{0,159}\\.(insv|lrv|mp4|mov|webm|wav|jsonl)$", RegexOption.IGNORE_CASE)
        private val UUID = Regex("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")
        private const val MAX_ROUNDS = 4
    }

    /** One full read of the source: the per-part checksums the gateway verifies every part against. */
    suspend fun manifest(name: String, source: ArchiveSource, recordingId: String?, progress: (Long) -> Unit = {}): ArchiveManifest {
        require(NAME.matches(name)) { "Archive does not accept the name $name" }
        require(recordingId == null || UUID.matches(recordingId)) { "Invalid recording id" }
        val size = source.size
        require(size in 1..ARCHIVE_PART_BYTES.toLong() * 10_000) { "File size not accepted by the archive" }
        val whole = MessageDigest.getInstance("SHA-256")
        val hashes = ArrayList<String>()
        var offset = 0L
        while (offset < size) {
            currentCoroutineContext().ensureActive(); requireSafe()
            val length = minOf(ARCHIVE_PART_BYTES.toLong(), size - offset).toInt()
            val bytes = source.read(offset, length)
            if (bytes.size != length) throw ArchiveSourceChanged("Short read while checksumming")
            whole.update(bytes); hashes += sha256Hex(bytes)
            offset += length; progress(offset)
        }
        return ArchiveManifest(name, size, hexOf(whole.digest()), hashes, recordingId)
    }

    /** Sends only parts R2 lacks, then confirms completion. A finished import just returns its receipt. */
    suspend fun upload(manifest: ArchiveManifest, source: ArchiveSource, progress: (Long) -> Unit = {}): ArchiveReceipt {
        if (source.size != manifest.size) throw ArchiveSourceChanged("File size changed since checksumming")
        var state = begin(manifest)
        repeat(MAX_ROUNDS) {
            if (state.optBoolean("complete")) return receipt(state, manifest)
            check(state.optString("id") == manifest.importId) { "Archive answered for a different file" }
            var token = state.getString("token")
            val stored = state.getJSONArray("uploaded").let { a -> (0 until a.length()).map { a.getInt(it) }.toSet() }
            var sent = stored.sumOf { partLength(manifest, it) }
            progress(sent)
            for (n in 1..manifest.hashes.size) {
                if (n in stored) continue
                currentCoroutineContext().ensureActive(); requireSafe()
                val length = partLength(manifest, n).toInt()
                val bytes = source.read((n - 1).toLong() * ARCHIVE_PART_BYTES, length)
                if (bytes.size != length || sha256Hex(bytes) != manifest.hashes[n - 1])
                    throw ArchiveSourceChanged("File content changed since checksumming; nothing sent for part $n")
                var reply = http.call("PUT", "/browser/uploads/${manifest.importId}/parts/$n", token, bytes)
                if (reply.status == 401) { // the capability lasts an hour; renew it with the rig key
                    state = status(manifest.importId)
                    if (state.optBoolean("complete")) return receipt(state, manifest)
                    token = state.getString("token")
                    reply = http.call("PUT", "/browser/uploads/${manifest.importId}/parts/$n", token, bytes)
                }
                if (reply.status == 409) { state = status(manifest.importId); if (state.optBoolean("complete")) return receipt(state, manifest) }
                if (reply.status == 422) throw ArchiveSourceChanged("Archive rejected part $n: checksum mismatch")
                check(reply.status == 200 && JSONObject(reply.body).optInt("partNumber") == n) { "Archive did not acknowledge part $n (HTTP ${reply.status})" }
                sent += length; progress(sent)
            }
            val done = http.call("POST", "/browser/uploads/${manifest.importId}/complete", token, null)
            if (done.status == 200) return receipt(JSONObject(done.body), manifest)
            // Expired capability or a part R2 does not have: refresh what R2 holds and go round again.
            check(done.status == 401 || done.status == 409) { "Archive completion failed (HTTP ${done.status})" }
            state = status(manifest.importId)
        }
        error("Archive upload did not converge; progress is kept in R2, retry later")
    }

    private suspend fun begin(m: ArchiveManifest): JSONObject {
        val reply = http.call("POST", "/browser/uploads", rigKey, m.toJson().toString().toByteArray())
        // Same bytes already imported under another association (e.g. from a laptop): same id, same file.
        if (reply.status == 409) return status(m.importId)
        check(reply.status == 200 || reply.status == 201) { "Archive refused the upload (HTTP ${reply.status})" }
        return JSONObject(reply.body)
    }
    private suspend fun status(id: String): JSONObject {
        val reply = http.call("GET", "/browser/uploads/$id", rigKey, null)
        check(reply.status == 200) { "Archive upload status unavailable (HTTP ${reply.status})" }
        return JSONObject(reply.body)
    }
    private fun receipt(state: JSONObject, m: ArchiveManifest): ArchiveReceipt {
        val r = state.getJSONObject("receipt")
        check(r.getString("name") == m.name && r.getLong("size") == m.size && r.getString("sha256") == m.sha256) { "Archive receipt does not match this file" }
        return ArchiveReceipt(r.getString("id"), m.name, m.size, m.sha256)
    }
    private fun partLength(m: ArchiveManifest, n: Int) = minOf(ARCHIVE_PART_BYTES.toLong(), m.size - (n - 1).toLong() * ARCHIVE_PART_BYTES)
}

/** OkHttp transport following Android's normal routing; replies are small JSON and bounded. */
class OkHttpArchive(origin: String, private val client: OkHttpClient = OkHttpClient.Builder()
    .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
    .writeTimeout(2, TimeUnit.MINUTES).readTimeout(2, TimeUnit.MINUTES).callTimeout(5, TimeUnit.MINUTES).build()) : ArchiveHttp {
    private val origin = Prefs.archiveOrigin(origin) ?: throw IllegalArgumentException("Archive gateway must be an HTTPS origin")
    override suspend fun call(method: String, path: String, auth: String, body: ByteArray?): ArchiveReply = suspendCancellableCoroutine { c ->
        val media = (if (method == "PUT") "application/octet-stream" else "application/json").toMediaType()
        val request = Request.Builder().url(origin + path).header("Authorization", "Bearer $auth").header("Accept-Encoding", "identity")
            .method(method, body?.toRequestBody(media) ?: if (method == "POST") ByteArray(0).toRequestBody(media) else null).build()
        val call = client.newCall(request)
        c.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = c.resumeWithException(IOException("Archive request failed (${e.javaClass.simpleName})", e))
            override fun onResponse(call: Call, response: Response) {
                try {
                    val text = response.use { r -> r.body?.byteStream()?.readNBytes(1024 * 1024)?.toString(Charsets.UTF_8) ?: "" }
                    c.resume(ArchiveReply(response.code, text))
                } catch (e: Exception) { c.resumeWithException(e) }
            }
        })
    }
    fun shutdown() { client.dispatcher.cancelAll(); client.connectionPool.evictAll(); client.dispatcher.executorService.shutdown() }
}
