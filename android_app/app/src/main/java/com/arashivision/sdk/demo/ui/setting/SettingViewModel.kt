package com.arashivision.sdk.demo.ui.setting

import android.content.Context
import androidx.lifecycle.viewModelScope
import com.arashivision.sdk.demo.base.BaseViewModel
import com.arashivision.sdk.demo.base.EventStatus
import com.arashivision.sdk.demo.ext.dateFormat
import com.arashivision.sdk.demo.ext.instaCameraManager
import com.arashivision.sdk.demo.util.StorageUtils
import com.arashivision.sdk.demo.util.ZipUtils
import com.arashivision.sdkcamera.camera.InstaCameraManager
import com.arashivision.sdkcamera.camera.model.CaptureMode
import com.arashivision.sdkcamera.camera.model.LiveBitrate
import com.arashivision.sdkcamera.camera.model.RecordResolution
import com.elvishew.xlog.Logger
import com.elvishew.xlog.XLog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

class SettingViewModel : BaseViewModel() {

    private val logger: Logger = XLog.tag(SettingViewModel::class.java.simpleName).build()

    /**
     * Check if camera is connected (USB or WiFi)
     */
    fun isCameraConnected(): Boolean {
        val connectType = instaCameraManager.cameraConnectedType
        val isConnected = connectType == InstaCameraManager.CONNECT_TYPE_USB ||
                connectType == InstaCameraManager.CONNECT_TYPE_WIFI
        logger.d("isCameraConnected: connectType=$connectType, isConnected=$isConnected")
        return isConnected
    }

    /**
     * Get supported resolutions for LIVE mode
     * Returns list of pairs: display string to value string (e.g., "1920x1080@30" to "1920_1080_30")
     */
    fun getSupportedResolutions(): List<Pair<String, String>> {
        if (!isCameraConnected()) {
            logger.d("getSupportedResolutions: Camera not connected")
            return emptyList()
        }

        return try {
            logger.d("getSupportedResolutions: Fetching from camera...")
            val supportedModes = instaCameraManager.supportCaptureMode
            logger.d("getSupportedResolutions: Supported capture modes: $supportedModes")

            val hasLiveMode = supportedModes?.contains(CaptureMode.LIVE) == true
            logger.d("getSupportedResolutions: Has LIVE mode: $hasLiveMode")

            if (!hasLiveMode) {
                logger.d("getSupportedResolutions: LIVE mode not supported")
                return emptyList()
            }

            val resolutions = instaCameraManager.getSupportRecordResolutionList(CaptureMode.LIVE)
            logger.d("getSupportedResolutions: Got ${resolutions?.size ?: 0} resolutions")

            resolutions?.map { resolution ->
                val displayName = "${resolution.width}x${resolution.height}@${resolution.fps}"
                val value = "${resolution.width}_${resolution.height}_${resolution.fps}"
                logger.d("getSupportedResolutions: $displayName -> $value")
                displayName to value
            }?.sortedByDescending {
                val parts = it.second.split("_")
                (parts.getOrNull(0)?.toIntOrNull() ?: 0) * (parts.getOrNull(1)?.toIntOrNull() ?: 0)
            } ?: emptyList()
        } catch (e: Exception) {
            logger.e("Error getting supported resolutions: ${e.message}")
            e.printStackTrace()
            emptyList()
        }
    }

    /**
     * Get supported bitrates for LIVE mode
     * Returns list of pairs: display string to value (e.g., "8 Mbps" to 8)
     */
    fun getSupportedBitrates(): List<Pair<String, Int>> {
        if (!isCameraConnected()) {
            logger.d("getSupportedBitrates: Camera not connected")
            return emptyList()
        }

        return try {
            logger.d("getSupportedBitrates: Fetching from camera...")
            val bitrates = instaCameraManager.getSupportLiveBitrateList(CaptureMode.LIVE)
            logger.d("getSupportedBitrates: Got ${bitrates?.size ?: 0} bitrates")

            bitrates?.map { bitrate ->
                val displayName = "${bitrate.nativeValue} Mbps"
                logger.d("getSupportedBitrates: $displayName -> ${bitrate.nativeValue}")
                displayName to bitrate.nativeValue
            }?.sortedByDescending { it.second } ?: emptyList()
        } catch (e: Exception) {
            logger.e("Error getting supported bitrates: ${e.message}")
            e.printStackTrace()
            emptyList()
        }
    }

    /**
     * Find RecordResolution object from saved preference string
     */
    fun findResolution(resolutionString: String?): RecordResolution? {
        if (resolutionString == null || !isCameraConnected()) return null

        val parts = resolutionString.split("_")
        if (parts.size < 3) return null

        val width = parts[0].toIntOrNull() ?: return null
        val height = parts[1].toIntOrNull() ?: return null
        val fps = parts[2].toIntOrNull() ?: return null

        return try {
            instaCameraManager.getSupportRecordResolutionList(CaptureMode.LIVE)
                .find { it.width == width && it.height == height && it.fps == fps }
        } catch (e: Exception) {
            null
        }
    }

    /**
     * Find LiveBitrate object from saved preference value
     */
    fun findBitrate(bitrateValue: Int?): LiveBitrate? {
        if (bitrateValue == null || !isCameraConnected()) return null

        return try {
            instaCameraManager.getSupportLiveBitrateList(CaptureMode.LIVE)
                .find { it.nativeValue == bitrateValue }
        } catch (e: Exception) {
            null
        }
    }

    /**
     * Get current resolution from camera
     */
    fun getCurrentResolution(): String? {
        if (!isCameraConnected()) return null

        return try {
            val resolution = instaCameraManager.getRecordResolution(CaptureMode.LIVE)
            "${resolution.width}_${resolution.height}_${resolution.fps}"
        } catch (e: Exception) {
            null
        }
    }

    /**
     * Get current bitrate from camera
     */
    fun getCurrentBitrate(): Int? {
        if (!isCameraConnected()) return null

        return try {
            instaCameraManager.getLiveBitrate(CaptureMode.LIVE)?.nativeValue
        } catch (e: Exception) {
            null
        }
    }

    fun exportTodayLog(context: Context) {
        emitEvent(SettingEvent.ExportLogEvent(EventStatus.START))
        val todayLogPath: String =
            StorageUtils.logCacheDir + "/" + System.currentTimeMillis().dateFormat()
        val zipFile =
            File(StorageUtils.logZipDir, "log_" + System.currentTimeMillis().dateFormat() + ".zip")
        viewModelScope.launch(Dispatchers.IO) {
            if (zipFile.exists()) {
                zipFile.delete()
            }
            val parent = zipFile.parentFile
            if (parent != null && !parent.exists()) {
                parent.mkdirs()
            }
            val zipUtils = ZipUtils(context)
            val success =
                zipUtils.zipSelectedFolders(listOf(File(todayLogPath)), zipFile.absolutePath, true)
            withContext(Dispatchers.Main) {
                if (success) {
                    emitEvent(SettingEvent.ExportLogEvent(EventStatus.SUCCESS, zipFile))
                } else {
                    emitEvent(SettingEvent.ExportLogEvent(EventStatus.FAILED))
                }
            }
        }
    }
}