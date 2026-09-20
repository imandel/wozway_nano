package com.wozway.app

import android.content.Context
import kotlinx.coroutines.*
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

const val DIAGNOSTIC_BATCH = 128

/** What the phone still owes the server. The ring keeps everything either way. */
fun pendingDiagnostics(entries: List<DiagnosticRing.Entry>, acked: Long, limit: Int = DIAGNOSTIC_BATCH) =
    entries.filter { it.seq > acked }.sortedBy { it.seq }.take(limit)

fun diagnosticBatch(ring: String, entries: List<DiagnosticRing.Entry>): String = JSONObject()
    .put("ring", ring)
    .put("entries", JSONArray(entries.map { JSONObject().put("seq", it.seq).put("at", it.at).put("event", it.event) }))
    .toString()

/** An acknowledgement only ever moves forward, and only to a sequence the phone actually sent. */
fun acceptedSequence(previous: Long, response: String, sent: List<DiagnosticRing.Entry>): Long {
    val acked = runCatching { JSONObject(response).getLong("acked") }.getOrDefault(previous)
    val highest = sent.maxOfOrNull { it.seq } ?: previous
    return acked.coerceIn(previous, maxOf(previous, highest))
}

/**
 * Best-effort backfill of the local ring. It never blocks capture or publication, never retries
 * hard enough to matter, and never deletes local evidence: the phone's ring remains the record.
 */
class DiagnosticUpload(private val context: Context, private val ring: DiagnosticRing,
    private val client: OkHttpClient = OkHttpClient.Builder().callTimeout(20, TimeUnit.SECONDS).retryOnConnectionFailure(false).build()) {

    @Volatile var lastError: String? = null
        private set
    @Volatile var acked: Long = 0
        private set

    suspend fun run(): Boolean = withContext(Dispatchers.IO) {
        val base = Prefs.httpBase(context) ?: return@withContext false
        val key = Prefs.sharedSecret(context) ?: return@withContext false
        val identity = Prefs.diagnosticRingId(context)
        acked = maxOf(acked, Prefs.diagnosticAcked(context, base))
        val pending = pendingDiagnostics(ring.snapshot(), acked)
        if (pending.isEmpty()) { lastError = null; return@withContext false }
        try {
            val request = Request.Builder().url("$base/api/diagnostics")
                .header("Authorization", "Bearer $key")
                .post(diagnosticBatch(identity, pending).toRequestBody("application/json".toMediaType())).build()
            val body = client.newCall(request).execute().use { response ->
                val text = response.body?.byteStream()?.readNBytes(4096)?.toString(Charsets.UTF_8) ?: ""
                check(response.isSuccessful) { "diagnostics_http_${response.code}" }
                text
            }
            val next = acceptedSequence(acked, body, pending)
            if (next > acked) { acked = next; Prefs.setDiagnosticAcked(context, base, next) }
            lastError = null
            true
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) {
            // Sanitized: transport failures must not carry URLs, keys or server text into the ring.
            lastError = "diagnostic_upload_${e.javaClass.simpleName}"
            false
        }
    }
}
