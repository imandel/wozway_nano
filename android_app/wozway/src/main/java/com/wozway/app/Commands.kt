package com.wozway.app

import org.json.JSONObject
import com.wozway.camera.RecordingProfile

/**
 * The single command vocabulary. The dashboard (control WebSocket), the local activity and the
 * debug broadcast all produce these; only [WozwayService.handle] consumes them.
 */
sealed class Command(val action: String) {
    object ConnectCamera : Command("connect_camera")
    object DisconnectCamera : Command("disconnect_camera")
    object StartStream : Command("start_stream")
    /** Demo only: live view with no SD recording (no card needed). Rare; started from the console link. */
    object StartLiveOnly : Command("start_live_only")
    object StopStream : Command("stop_stream")
    object ShutdownCamera : Command("shutdown_camera")
    object StopService : Command("stop_service")
    data class Speak(val text: String) : Command("speak")
    object RefreshCamera : Command("refresh_camera")
    object ReadCameraClock : Command("read_camera_clock")
    object ReadCameraCalibration : Command("read_camera_calibration")
    /** Exposure, colour and stabilisation settings as the camera reports them (idle only). */
    object ReadCameraSettings : Command("read_camera_settings")
    /** Puts exposure and colour on auto now (idle only); session start also does this. */
    object ApplyCameraAuto : Command("apply_camera_auto")
    data class ListCameraFiles(val offset: Int = 0) : Command("list_camera_files")
    data class ListRecordings(val offset: Int = 0) : Command("list_recordings")
    data class SetRecordingProfile(val profile: RecordingProfile) : Command("set_recording_profile")
    /** Live view resolution for the next live start: Standard (1920x960) or Full (the camera's largest preview). */
    data class SetLiveResolution(val full: Boolean) : Command("set_live_resolution")
    object SyncRecordings : Command("sync_recordings")
    object CancelIngest : Command("cancel_ingest")
    /** Deletes only masters this rig archived and verified; never unsynced or foreign media. */
    object DeleteArchivedRecordings : Command("delete_archived_recordings")
    /** Erases the entire card. [confirm] must be the configured camera serial. */
    data class FormatStorage(val confirm: String) : Command("format_storage")
    object RebootPhone : Command("reboot_phone")
    object CollectDiagnostics : Command("collect_diagnostics")
    data class UpdateApp(val releaseId: String) : Command("update_app")
    data class SetVolume(val percent: Int) : Command("set_volume")

    companion object {
        /** Parses a dashboard `command` message or a debug broadcast; null for unknown/invalid input. */
        fun parse(action: String?, text: String? = null, profile: String? = null, offset: Int = 0, releaseId: String? = null,
            percent: Int? = null, confirm: String? = null): Command? = when (action) {
            "reboot_phone" -> RebootPhone
            "collect_diagnostics" -> CollectDiagnostics
            "update_app" -> releaseId?.takeIf(ManagementPolicy::validReleaseId)?.let(::UpdateApp)
            "set_volume" -> percent?.takeIf { it in 0..100 }?.let(::SetVolume)
            "connect_camera" -> ConnectCamera
            "disconnect_camera" -> DisconnectCamera
            "start_stream" -> StartStream
            "start_live_only" -> StartLiveOnly
            "stop_stream" -> StopStream
            "shutdown_camera" -> ShutdownCamera
            "stop_service" -> StopService
            "refresh_camera" -> RefreshCamera
            "read_camera_clock" -> ReadCameraClock
            "read_camera_calibration" -> ReadCameraCalibration
            "read_camera_settings" -> ReadCameraSettings
            "apply_camera_auto" -> ApplyCameraAuto
            "list_camera_files" -> offset.takeIf { it in 0..9999 }?.let { ListCameraFiles(it) }
            "list_recordings" -> offset.takeIf { it in 0..999 }?.let { ListRecordings(it) }
            "set_recording_profile" -> RecordingProfile.parse(profile)?.let { SetRecordingProfile(it) }
            "set_live_resolution" -> liveResolution(profile)
            "sync_recordings" -> SyncRecordings
            "cancel_ingest" -> CancelIngest
            "delete_archived_recordings" -> DeleteArchivedRecordings
            "format_storage" -> confirm?.takeIf { it.matches(Regex("[A-Za-z0-9]{7,64}")) }?.let(::FormatStorage)
            "speak" -> text?.takeIf { it.isNotBlank() && it.length <= 2000 }?.let { Speak(it) }
            else -> null
        }

        private fun liveResolution(value: String?) = when (value) { "full" -> SetLiveResolution(true); "standard" -> SetLiveResolution(false); else -> null }

        fun parse(json: JSONObject): Command? {
            if (json.opt("type") != "command" || json.opt("action") !is String) return null
            val action = json.getString("action")
            val parameter = when (action) {
                "update_app" -> "releaseId"
                "format_storage" -> "confirm"
                "set_volume" -> "percent"
                "speak" -> "text"
                "set_recording_profile" -> "profile"
                "set_live_resolution" -> "resolution"
                "list_camera_files", "list_recordings" -> "offset"
                else -> null
            }
            val allowed = setOfNotNull("type", "action", parameter)
            if (json.keys().asSequence().any { it !in allowed }) return null
            fun integer(key: String): Int? = (json.opt(key) as? Number)?.let {
                if ((it is Int || it is Long) && it.toLong() in Int.MIN_VALUE..Int.MAX_VALUE) it.toInt() else null
            }
            return when (action) {
                "reboot_phone" -> RebootPhone
                "collect_diagnostics" -> CollectDiagnostics
                "update_app" -> (json.opt("releaseId") as? String)?.takeIf(ManagementPolicy::validReleaseId)?.let(::UpdateApp)
                "set_volume" -> integer("percent")?.takeIf { it in 0..100 }?.let(::SetVolume)
                "set_live_resolution" -> liveResolution(json.opt("resolution") as? String)
                else -> {
                    if (parameter in listOf("text", "profile", "confirm") && json.opt(parameter!!) !is String) return null
                    val offset = if (json.has("offset")) integer("offset") ?: return null else 0
                    parse(action, json.opt("text") as? String, json.opt("profile") as? String, offset,
                        confirm = json.opt("confirm") as? String)
                }
            }
        }
    }
}

/** Source of a command, for logging and for rules that depend on who asked (none yet). */
enum class CommandSource { DASHBOARD, LOCAL_UI, USB_ATTACH, DEBUG, UPDATE, RESTART }
