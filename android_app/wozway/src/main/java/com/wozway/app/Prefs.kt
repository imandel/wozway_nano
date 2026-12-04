package com.wozway.app

import android.content.Context
import com.wozway.camera.RecordingProfile
import com.wozway.camera.MasterTransfer

/**
 * Stable installed preference file and keys; shell updates preserve configuration and receipts.
 */
object Prefs {
    private const val AUTO_START = "pref_wizard_auto_start"
    private const val SERVER_URL = "pref_wizard_server_url"
    private const val STREAM_PATH = "pref_wizard_stream_path"
    private const val CAMERA_SERIAL = "pref_camera_serial"
    private const val SHARED_SECRET = "pref_shared_secret"
    private const val USB_ATTACH_SUPPRESSED = "pref_usb_attach_suppressed"

    private fun prefs(context: Context) =
        context.getSharedPreferences("${context.packageName}_preferences", Context.MODE_PRIVATE)

    fun autoStart(context: Context) = prefs(context).getBoolean(AUTO_START, false)
    fun setAutoStart(context: Context, enabled: Boolean) = prefs(context).edit().putBoolean(AUTO_START, enabled).apply()
    fun serverUrl(context: Context): String = prefs(context).getString(SERVER_URL, "") ?: ""
    fun streamPath(context: Context): String = prefs(context).getString(STREAM_PATH, "live/stream") ?: "live/stream"

    /** "full" or "standard" (default): the live view's resolution cap, applied at the next live start. */
    fun liveResolutionFull(context: Context) = prefs(context).getString("pref_live_resolution", "standard") == "full"
    fun setLiveResolutionFull(context: Context, full: Boolean) = prefs(context).edit().putString("pref_live_resolution", if (full) "full" else "standard").apply()
    fun recordingProfile(context: Context) = RecordingProfile.parse(prefs(context).getString("pref_master_profile", null)) ?: RecordingProfile.MASTER_8K30
    fun setRecordingProfile(context: Context, profile: RecordingProfile) {
        check(prefs(context).edit().putString("pref_master_profile", profile.id).commit()) { "Could not save SD quality" }
    }
    private fun receiptKey(base: String) = "pref_synced_masters_" + MasterTransfer.sha256(base.trimEnd('/').toByteArray())
    fun masterSynced(context: Context, base: String, id: String) = prefs(context).getStringSet(receiptKey(base), emptySet())!!.contains(id)
    fun markMasterSynced(context: Context, base: String, id: String) {
        val key = receiptKey(base)
        val ids = prefs(context).getStringSet(key, emptySet())!!.toMutableSet().apply { add(id) }
        check(prefs(context).edit().putStringSet(key, ids).commit()) { "Archive verified but receipt could not be saved; retry is safe" }
    }

    fun saveConfiguration(context: Context, config: RigConfiguration) {
        check(prefs(context).edit().putString(SERVER_URL, config.serverUrl).putString(SHARED_SECRET, config.rigKey)
            .putString(CAMERA_SERIAL, config.serial).putString(STREAM_PATH, config.streamPath).commit()) { "Configuration could not be saved" }
    }

    /** The R2 gateway origin, learned from the rig server; lets the phone archive even while the server is down. */
    fun archiveUrl(context: Context): String? = archiveOrigin(prefs(context).getString("pref_archive_url", null))
    fun setArchiveUrl(context: Context, url: String): Boolean {
        val origin = archiveOrigin(url) ?: return false
        if (origin == archiveUrl(context)) return true
        return prefs(context).edit().putString("pref_archive_url", origin).commit()
    }
    /** A bare HTTPS origin (no credentials, path, query or fragment), normalized; otherwise null. */
    fun archiveOrigin(raw: String?): String? {
        val uri = runCatching { java.net.URI(raw?.trim() ?: return null) }.getOrNull() ?: return null
        if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null ||
            !(uri.rawPath.isNullOrEmpty() || uri.rawPath == "/")) return null
        return "https://${uri.host.lowercase()}${if (uri.port in listOf(-1, 443)) "" else ":${uri.port}"}"
    }
    /** Upload finalized SD originals on their own when idle on unmetered Wi-Fi. On by default. */
    fun autoSync(context: Context) = prefs(context).getBoolean("pref_auto_sync", true)
    fun setAutoSync(context: Context, enabled: Boolean) = prefs(context).edit().putBoolean("pref_auto_sync", enabled).apply()

    fun audioRoute(context: Context) = prefs(context).getString("pref_audio_route", "auto") ?: "auto"
    fun setAudioRoute(context: Context, route: String) {
        require(route in listOf("auto", "phone", "bluetooth"))
        check(prefs(context).edit().putString("pref_audio_route", route).commit()) { "Route could not be saved" }
    }

    /** HTTP(S) base of the control server, derived from the same preference as [controlUrl]. */
    fun httpBase(context: Context): String? {
        val raw = serverUrl(context).trim().ifBlank { return null }.trimEnd('/')
        return when {
            raw.startsWith("ws://") -> "http://" + raw.removePrefix("ws://")
            raw.startsWith("wss://") -> "https://" + raw.removePrefix("wss://")
            raw.startsWith("http://") || raw.startsWith("https://") -> raw
            else -> return null
        }
    }

    fun sharedSecret(context: Context): String? = prefs(context).getString(SHARED_SECRET, null)?.takeIf { it.isNotBlank() }

    /** Stable identity for this phone's diagnostic stream, so the server can order and dedupe it. */
    fun diagnosticRingId(context: Context): String {
        val existing = prefs(context).getString("pref_diagnostic_ring", null)
        if (existing != null && Regex("^[a-f0-9-]{36}$").matches(existing)) return existing
        val fresh = java.util.UUID.randomUUID().toString()
        prefs(context).edit().putString("pref_diagnostic_ring", fresh).commit()
        return fresh
    }
    private fun ackKey(base: String) = "pref_diagnostic_acked_" + MasterTransfer.sha256(base.trimEnd('/').toByteArray())
    fun diagnosticAcked(context: Context, base: String) = prefs(context).getLong(ackKey(base), 0)
    fun setDiagnosticAcked(context: Context, base: String, seq: Long) {
        prefs(context).edit().putLong(ackKey(base), seq).apply()
    }

    /** Control WebSocket URL from an explicitly configured origin. */
    fun controlUrl(context: Context): String? {
        val raw = serverUrl(context).trim().ifBlank { return null }
        val path = java.net.URLEncoder.encode(streamPath(context), "UTF-8")
        val base = when {
            raw.startsWith("ws://") || raw.startsWith("wss://") -> raw.trimEnd('/')
            raw.startsWith("http://") -> "ws://" + raw.removePrefix("http://").trimEnd('/')
            raw.startsWith("https://") -> "wss://" + raw.removePrefix("https://").trimEnd('/')
            else -> return null
        }
        return "$base/?stream=$path&type=device"
    }

    /** Stop may race the physical boot caused by BLE. Do not let its later attach undo Stop. */
    fun usbAttachSuppressed(context: Context) = prefs(context).getBoolean(USB_ATTACH_SUPPRESSED, false)
    fun suppressUsbAttach(context: Context, suppressed: Boolean): Boolean {
        val saved = prefs(context).edit().putBoolean(USB_ATTACH_SUPPRESSED, suppressed).commit()
        // Stop supersedes any unconsumed installer callback, even if Connect is pressed later.
        if (suppressed) runCatching { PendingUpdates.cancelConnectionResume(context) }
        return saved
    }

    /** Optional operator-entered camera serial. Any X5 is accepted; this only seeds Bluetooth wake. */
    fun expectedCameraSerial(context: Context): String? = prefs(context).getString(CAMERA_SERIAL, null)?.takeIf { it.isNotBlank() }
    /** The last camera that connected over USB: the one Bluetooth wake targets. */
    fun lastCameraSerial(context: Context): String? = prefs(context).getString("pref_last_camera_serial", null)?.takeIf { it.isNotBlank() }
    fun setLastCameraSerial(context: Context, serial: String) {
        if (serial.isBlank() || serial == lastCameraSerial(context)) return
        prefs(context).edit().putString("pref_last_camera_serial", serial).apply()
    }

    /**
     * Whether a session may resume on its own after an app restart: at most [AUTO_RESUME_LIMIT] times in
     * [AUTO_RESUME_WINDOW_MS], so a crash that recurs on every start cannot loop. Records the resume when allowed.
     */
    fun allowAutoResume(context: Context, nowMs: Long): Boolean {
        val recent = prefs(context).getString("pref_auto_resumes", "").orEmpty().split(',')
            .mapNotNull { it.toLongOrNull() }.filter { nowMs - it in 0 until AUTO_RESUME_WINDOW_MS }
        if (recent.size >= AUTO_RESUME_LIMIT) return false
        prefs(context).edit().putString("pref_auto_resumes", (recent + nowMs).joinToString(",")).commit()
        return true
    }
    const val AUTO_RESUME_LIMIT = 3
    const val AUTO_RESUME_WINDOW_MS = 30 * 60_000L
    fun wakeCameraSerial(context: Context): String? = lastCameraSerial(context) ?: expectedCameraSerial(context)
}
