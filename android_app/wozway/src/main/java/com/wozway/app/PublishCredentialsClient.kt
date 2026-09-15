package com.wozway.app

import android.content.Context
import com.wozway.media.PublishCredentials
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Cancellable HTTP: Stop aborts credential acquisition instead of waiting on a blocking execute. */
class PublishCredentialsClient(private val context: Context) {
    private val http = OkHttpClient.Builder().callTimeout(15, TimeUnit.SECONDS).build()

    suspend fun fetch(): PublishCredentials {
        val base = Prefs.httpBase(context) ?: error("server URL not configured")
        val secret = Prefs.sharedSecret(context) ?: error("control shared secret not configured")
        val stream = java.net.URLEncoder.encode(Prefs.streamPath(context), "UTF-8")
        val request = Request.Builder().url("$base/api/publish-credentials?stream=$stream")
            .header("Authorization", "Bearer $secret").build()
        return suspendCancellableCoroutine { continuation ->
            val call = http.newCall(request)
            continuation.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { continuation.resumeWithException(e) }
                override fun onResponse(call: Call, response: Response) {
                    try {
                        response.use {
                            check(it.isSuccessful) { "credentials HTTP ${it.code}" }
                            val body = checkNotNull(it.body)
                            check(body.contentLength() <= 64 * 1024) { "credential response too large" }
                            // Bound chunked responses too, without logging bearer credentials.
                            val source = body.source()
                            source.request(64 * 1024 + 1L)
                            check(source.buffer.size <= 64 * 1024) { "credential response too large" }
                            val json = JSONObject(source.readUtf8())
                            continuation.resume(PublishCredentials(json.getString("url"), json.getString("token")))
                        }
                    } catch (e: Exception) { continuation.resumeWithException(e) }
                }
            })
        }
    }
}
