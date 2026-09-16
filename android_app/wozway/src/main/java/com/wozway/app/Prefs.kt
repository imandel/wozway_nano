package com.wozway.app

import android.content.Context
import com.wozway.camera.RecordingProfile
import com.wozway.camera.MasterTransfer

/**
 * Reads the legacy app's default SharedPreferences (same application ID, same file), so
 * server/stream settings survive the shell rebuild. Keys mirror the old preference names.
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
            else -> "https://$raw"
        }
    }

    fun sharedSecret(context: Context): String? = prefs(context).getString(SHARED_SECRET, null)?.takeIf { it.isNotBlank() }

    /** Control WebSocket URL; bare legacy hosts assume WSS, explicit schemes allow a local Bun port. */
    fun controlUrl(context: Context): String? {
        val raw = serverUrl(context).trim().ifBlank { return null }
        val path = java.net.URLEncoder.encode(streamPath(context), "UTF-8")
        val base = when {
            raw.startsWith("ws://") || raw.startsWith("wss://") -> raw.trimEnd('/')
            raw.startsWith("http://") -> "ws://" + raw.removePrefix("http://").trimEnd('/')
            raw.startsWith("https://") -> "wss://" + raw.removePrefix("https://").trimEnd('/')
            else -> "wss://" + raw.trimEnd('/')
        }
        return "$base/?stream=$path&type=device"
    }

    /** Stop may race the physical boot caused by BLE. Do not let its later attach undo Stop. */
    fun usbAttachSuppressed(context: Context) = prefs(context).getBoolean(USB_ATTACH_SUPPRESSED, false)
    fun suppressUsbAttach(context: Context, suppressed: Boolean) = prefs(context).edit().putBoolean(USB_ATTACH_SUPPRESSED, suppressed).commit()

    /** Expected camera identity; null accepts any single Insta360 camera. Set once the rig is known. */
    fun expectedCameraSerial(context: Context): String? = prefs(context).getString(CAMERA_SERIAL, null)?.takeIf { it.isNotBlank() }
}
