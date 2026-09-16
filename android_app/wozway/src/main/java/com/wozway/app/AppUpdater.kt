package com.wozway.app

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/** Only operator-staged releases on the configured authenticated HTTPS origin. Never follows URLs from metadata. */
class AppUpdater(private val context: Context) {
    private val http = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).callTimeout(5, TimeUnit.MINUTES).build()
    data class Staged(val file: File, val metadata: ReleaseMetadata)
    private fun installed() = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
    private fun signers(info: PackageInfo): Set<String> = info.signingInfo?.apkContentsSigners.orEmpty().map { sha(it.toByteArray()) }.toSet()
    private fun sha(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    suspend fun stage(id: String): Staged = withContext(Dispatchers.IO) {
        check(DeviceAdmin.isDeviceOwner(context)) { "Device owner required" }
        require(ManagementPolicy.validReleaseId(id))
        val base = checkNotNull(Prefs.httpBase(context)) { "Backend not configured" }
        val uri = java.net.URI(base)
        check(uri.scheme == "https" && uri.host != null && uri.rawUserInfo == null && uri.rawQuery == null &&
            uri.rawFragment == null && uri.rawPath in listOf("", "/")) { "Updates require a fixed HTTPS backend origin" }
        val key = checkNotNull(Prefs.sharedSecret(context)) { "Rig key required" }
        fun request(suffix: String) = Request.Builder().url(base.trimEnd('/') + "/api/device/releases/$id" + suffix)
            .header("Authorization", "Bearer $key").header("Accept-Encoding", "identity").build()
        val meta = response(request("")) { response ->
            check(response.code == 200) { "Release unavailable" }
            val body = checkNotNull(response.body)
            check(body.contentLength() <= 8192) { "Release metadata too large" }
            val bytes = body.byteStream().use { readBounded(it, 8192) }
            check(bytes.size <= 8192) { "Release metadata too large" }
            decodeMetadata(JSONObject(bytes.toString(Charsets.UTF_8)))
        }
        ManagementPolicy.requireRelease(meta, id, context.packageName, installed().longVersionCode)
        // App-private bounded staging; no external storage and no persisted credential headers.
        val file = File(context.cacheDir, "staged-update.apk")
        file.delete()
        try {
            response(request("/apk")) { response ->
                check(response.code == 200) { "APK unavailable" }
                val body = checkNotNull(response.body)
                check(body.contentLength() == -1L || body.contentLength() == meta.sizeBytes) { "APK length rejected" }
                var count = 0L
                body.byteStream().use { input -> file.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val n = input.read(buffer); if (n == -1) break
                        count += n
                        check(count <= meta.sizeBytes && count <= ManagementPolicy.MAX_APK_BYTES) { "APK too large" }
                        output.write(buffer, 0, n)
                    }
                } }
                check(count == meta.sizeBytes) { "Incomplete APK" }
            }
            val staged = Staged(file, meta)
            verify(staged)
            staged
        } catch (e: Exception) { file.delete(); throw e }
    }

    private suspend fun <T> response(request: Request, read: suspend (okhttp3.Response) -> T): T {
        val call = http.newCall(request)
        return cancellableTransfer(call::cancel) { call.execute().use { read(it) } }
    }

    private suspend fun verify(staged: Staged) {
        val current = installed()
        ManagementPolicy.requireRelease(staged.metadata, staged.metadata.releaseId, context.packageName, current.longVersionCode)
        val apk = checkNotNull(context.packageManager.getPackageArchiveInfo(staged.file.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES)) { "Invalid APK" }
        val digest = MessageDigest.getInstance("SHA-256")
        staged.file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                currentCoroutineContext().ensureActive()
                val n = input.read(buffer); if (n < 0) break
                digest.update(buffer, 0, n)
            }
        }
        val hash = digest.digest().joinToString("") { "%02x".format(it) }
        ManagementPolicy.requireApk(staged.metadata, apk.packageName, apk.longVersionCode, signers(current), signers(apk), hash, staged.file.length())
    }

    /** Called only after the dispatcher's final idle checks and successful resource release. */
    suspend fun install(staged: Staged, attemptToken: String) {
        currentCoroutineContext().ensureActive()
        check(DeviceAdmin.isDeviceOwner(context)) { "Device owner required" }
        verify(staged)
        val installer = context.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            setSize(staged.metadata.sizeBytes)
            if (android.os.Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        try {
            installer.openSession(id).use { session ->
                session.openWrite("base.apk", 0, staged.metadata.sizeBytes).use { output ->
                    staged.file.inputStream().use { it.copyTo(output) }; session.fsync(output)
                }
                val callback = Intent(context, UpdateResultReceiver::class.java).setAction("com.wozway.app.UPDATE_RESULT")
                    .putExtra("attempt", attemptToken).putExtra("expectedSessionId", id)
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (android.os.Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                // Persist the expected identity BEFORE irreversible commit. The next process
                // verifies installation; this record never grants camera/capture authority.
                PendingUpdates.begin(context, attemptToken, id, staged.metadata.versionCode)
                currentCoroutineContext().ensureActive()
                session.commit(PendingIntent.getBroadcast(context, id, callback, flags).intentSender)
            }
        } catch (e: Exception) {
            runCatching { installer.abandonSession(id) }
            runCatching { PendingUpdates.fail(context, attemptToken, id) }
            throw e
        }
        finally { staged.file.delete() }
    }

    companion object {
        fun readBounded(input: java.io.InputStream, limit: Int): ByteArray {
            val output = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(1024)
            while (true) {
                val n = input.read(buffer, 0, minOf(buffer.size, limit + 1 - output.size()))
                if (n < 0) return output.toByteArray()
                output.write(buffer, 0, n)
                check(output.size() <= limit) { "Release metadata too large" }
            }
        }
        fun decodeMetadata(j: JSONObject): ReleaseMetadata {
            require(j.keys().asSequence().toSet() == setOf("releaseId", "packageName", "versionCode", "sha256", "sizeBytes")) { "Invalid release metadata" }
            fun text(key: String) = (j.opt(key) as? String) ?: error("Invalid release metadata")
            fun integer(key: String): Long { val v = j.opt(key); require(v is Int || v is Long) { "Invalid release metadata" }; return (v as Number).toLong() }
            return ReleaseMetadata(text("releaseId"), text("packageName"), integer("versionCode"), text("sha256"), integer("sizeBytes"))
        }
    }
}
