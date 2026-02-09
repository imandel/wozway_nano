package com.arashivision.sdk.demo.pref

import androidx.core.content.edit
import androidx.preference.PreferenceManager
import com.arashivision.sdk.demo.InstaApp
import com.arashivision.sdk.demo.R

object Pref {

    // region Live Streaming Settings

    fun getLiveRtmp(): String {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        return sp.getString(
            InstaApp.instance.getString(R.string.pref_live_rtmp),
            "rtmp://100.96.187.169:3001/live/stream"
        ) ?: "rtmp://100.96.187.169:3001/live/stream"
    }

    fun setLiveRtmp(rtmp: String) {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        sp.edit(commit = true) {
            putString(InstaApp.instance.getString(R.string.pref_live_rtmp), rtmp)
        }
    }

    fun getLiveBindMobileNetwork(): Boolean {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        return sp.getBoolean(
            InstaApp.instance.getString(R.string.pref_live_bind_mobile_network),
            false
        )
    }

    fun setLiveBindMobileNetwork(enable: Boolean) {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        sp.edit(commit = true) {
            putBoolean(InstaApp.instance.getString(R.string.pref_live_bind_mobile_network), enable)
        }
    }

    /**
     * Get saved live resolution as "width_height_fps" string (e.g., "1920_1080_30")
     * Returns null if not set (will use camera default)
     */
    fun getLiveResolution(): String? {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        return sp.getString(InstaApp.instance.getString(R.string.pref_live_resolution), null)
    }

    fun setLiveResolution(resolution: String?) {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        sp.edit(commit = true) {
            if (resolution != null) {
                putString(InstaApp.instance.getString(R.string.pref_live_resolution), resolution)
            } else {
                remove(InstaApp.instance.getString(R.string.pref_live_resolution))
            }
        }
    }

    /**
     * Get saved live bitrate in Mbps (e.g., 8)
     * Returns null if not set (will use camera default)
     * Note: ListPreference stores values as Strings
     */
    fun getLiveBitrate(): Int? {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        val value = sp.getString(InstaApp.instance.getString(R.string.pref_live_bitrate), null)
        return value?.toIntOrNull()
    }

    fun setLiveBitrate(bitrate: Int?) {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        sp.edit(commit = true) {
            if (bitrate != null) {
                putString(InstaApp.instance.getString(R.string.pref_live_bitrate), bitrate.toString())
            } else {
                remove(InstaApp.instance.getString(R.string.pref_live_bitrate))
            }
        }
    }

    // endregion

    // region Debug Settings

    fun getRealTimeCaptureLogs(): Boolean {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        return sp.getBoolean(
            InstaApp.instance.getString(R.string.pref_real_time_capture_logs),
            true
        )
    }

    fun setRealTimeCaptureLogs(enable: Boolean) {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        sp.edit(commit = true) {
            putBoolean(InstaApp.instance.getString(R.string.pref_real_time_capture_logs), enable)
        }
    }

    // endregion

    // region Legacy Settings (kept for compatibility but not used in headless mode)

    fun getStabCacheFrameNum(): Int {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        return sp.getString(InstaApp.instance.getString(R.string.pref_stab_cache_frame_num), "0")
            ?.toIntOrNull() ?: 0
    }

    fun getCustomSurface(): Boolean {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        return sp.getBoolean(InstaApp.instance.getString(R.string.pref_custom_surface), false)
    }

    fun getCaptureActivityPlaneStitch(): Boolean {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        return sp.getBoolean(
            InstaApp.instance.getString(R.string.pref_capture_activity_plane_stitch),
            false
        )
    }

    /**
     * Get the wizard server base URL (e.g., "100.96.187.169")
     * Used to derive both RTMP and WebSocket URLs
     */
    fun getWizardServerUrl(): String {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        return sp.getString(
            InstaApp.instance.getString(R.string.pref_wizard_server_url),
            "100.96.187.169"
        ) ?: "100.96.187.169"
    }

    fun setWizardServerUrl(url: String) {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        sp.edit(commit = true) {
            putString(InstaApp.instance.getString(R.string.pref_wizard_server_url), url)
        }
    }

    /**
     * Get the stream path (e.g., "live/stream")
     */
    fun getWizardStreamPath(): String {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        return sp.getString(
            InstaApp.instance.getString(R.string.pref_wizard_stream_path),
            "live/stream"
        ) ?: "live/stream"
    }

    fun setWizardStreamPath(path: String) {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        sp.edit(commit = true) {
            putString(InstaApp.instance.getString(R.string.pref_wizard_stream_path), path)
        }
    }

    /**
     * Whether wizard service should auto-start
     */
    fun getWizardAutoStart(): Boolean {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        return sp.getBoolean(
            InstaApp.instance.getString(R.string.pref_wizard_auto_start),
            false
        )
    }

    fun setWizardAutoStart(enabled: Boolean) {
        val sp = PreferenceManager.getDefaultSharedPreferences(InstaApp.instance)
        sp.edit(commit = true) {
            putBoolean(InstaApp.instance.getString(R.string.pref_wizard_auto_start), enabled)
        }
    }

    /**
     * Derive RTMP URL from server URL and stream path
     * e.g., "rtmp://100.96.187.169:3001/live/stream"
     */
    fun getLiveRtmpFromServer(): String {
        val server = getWizardServerUrl()
        val path = getWizardStreamPath()
        return "rtmp://$server:3001/$path"
    }

}