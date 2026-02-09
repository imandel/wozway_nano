package com.arashivision.sdk.demo.capture

import com.arashivision.sdk.demo.ext.getCaptureSettingValue
import com.arashivision.sdk.demo.ext.instaCameraManager
import com.arashivision.sdk.demo.ext.setCaptureSettingValue
import com.arashivision.sdk.demo.pref.Pref
import com.arashivision.sdkcamera.camera.model.CaptureMode
import com.arashivision.sdkcamera.camera.model.CaptureSetting
import com.arashivision.sdkcamera.camera.model.LiveBitrate
import com.arashivision.sdkcamera.camera.model.RecordResolution
import com.elvishew.xlog.Logger
import com.elvishew.xlog.XLog
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume

/**
 * 相机离线参数，作用有2个
 * 1. 缓存相机参数，不用每次都去相机中去参数，减少与相机之间通讯所花费的时间
 * 2. 适配旧的拍摄流程（即X3以及X3之前的相机）
 */
class CameraOfflineData {

    private val logger: Logger = XLog.tag(CameraOfflineData::class.java.simpleName).build()

    private val dataMap = mutableMapOf<CaptureMode, MutableMap<CaptureSetting, Any>>()

    /**
     * 当前拍摄模式，以此为准.
     * 在旧的拍摄流程中，打开预览流时，获取到的拍摄模式固定为普通录像，因此通过[instaCameraManager]获取到的拍摄模式没有意义
     */
    var currentCaptureMode = CaptureMode.LIVE
        private set

    companion object {
        // Default values if user hasn't selected in Settings
        const val DEFAULT_BITRATE_MBPS = 8
        const val DEFAULT_RESOLUTION_WIDTH = 1920
        const val DEFAULT_RESOLUTION_HEIGHT = 960
        const val DEFAULT_RESOLUTION_FPS = 30
    }

    init {
        // 初始化拍摄模式 - 默认使用 LIVE 模式
        currentCaptureMode = instaCameraManager.currentCaptureMode ?: CaptureMode.LIVE
        if (currentCaptureMode !in instaCameraManager.supportCaptureMode) {
            // 如果当前模式不支持，优先使用 LIVE 模式
            currentCaptureMode = if (CaptureMode.LIVE in instaCameraManager.supportCaptureMode) {
                CaptureMode.LIVE
            } else {
                CaptureMode.RECORD_NORMAL
            }
        }

        // 获取并矫正CaptureSetting
        // 矫正：获取当前相机中设置的数值是否符合支持列表中的配置要求，如果不符合则取默认值
        instaCameraManager.supportCaptureMode.filterNotNull().forEach { captureMode ->
            val data: MutableMap<CaptureSetting, Any> = dataMap.getOrDefault(captureMode, mutableMapOf())
            instaCameraManager.getSupportCaptureSettingList(captureMode).filterNotNull().forEach {
                    captureSetting -> data[captureSetting] = getCaptureSetting(captureMode, captureSetting)
            }
            dataMap[captureMode] = data
        }
    }

    /**
     * Apply live stream settings from user preferences (Settings page).
     * If no preferences are set, uses default values.
     * Call this after initialization before starting the live stream.
     */
    suspend fun applyLiveStreamDefaults(): Boolean {
        if (CaptureMode.LIVE !in instaCameraManager.supportCaptureMode) {
            logger.e("applyLiveStreamDefaults: LIVE mode not supported")
            return false
        }

        logger.d("applyLiveStreamDefaults: Applying settings from preferences")

        return suspendCancellableCoroutine { continuation ->
            instaCameraManager.beginSettingOptions()

            // Get user's saved bitrate or use default
            val savedBitrate = Pref.getLiveBitrate() ?: DEFAULT_BITRATE_MBPS
            val supportedBitrates = instaCameraManager.getSupportLiveBitrateList(CaptureMode.LIVE)
            val targetBitrate = supportedBitrates.find { it.nativeValue == savedBitrate }
                ?: supportedBitrates.find { it.nativeValue == DEFAULT_BITRATE_MBPS }
                ?: supportedBitrates.lastOrNull() // Highest available

            targetBitrate?.let { bitrate ->
                logger.d("applyLiveStreamDefaults: Setting bitrate to ${bitrate.nativeValue} Mbps")
                instaCameraManager.setLiveBitrate(CaptureMode.LIVE, bitrate, null)
                dataMap[CaptureMode.LIVE]?.set(CaptureSetting.LIVE_BITRATE, bitrate)
            }

            // Get user's saved resolution or use default
            val savedResolution = Pref.getLiveResolution()
            val supportedResolutions = instaCameraManager.getSupportRecordResolutionList(CaptureMode.LIVE)

            val targetResolution: RecordResolution? = if (savedResolution != null) {
                // Parse saved resolution string: "width_height_fps"
                val parts = savedResolution.split("_")
                if (parts.size >= 3) {
                    val width = parts[0].toIntOrNull()
                    val height = parts[1].toIntOrNull()
                    val fps = parts[2].toIntOrNull()
                    if (width != null && height != null && fps != null) {
                        supportedResolutions.find { it.width == width && it.height == height && it.fps == fps }
                    } else null
                } else null
            } else {
                // Use default resolution
                supportedResolutions.find {
                    it.width == DEFAULT_RESOLUTION_WIDTH &&
                            it.height == DEFAULT_RESOLUTION_HEIGHT &&
                            it.fps == DEFAULT_RESOLUTION_FPS
                }
            } ?: supportedResolutions.firstOrNull() // Fallback to first available

            targetResolution?.let { resolution ->
                logger.d("applyLiveStreamDefaults: Setting resolution to ${resolution.width}x${resolution.height}@${resolution.fps}")
                instaCameraManager.setRecordResolution(CaptureMode.LIVE, resolution, null)
                dataMap[CaptureMode.LIVE]?.set(CaptureSetting.RECORD_RESOLUTION, resolution)
            }

            // Commit settings to camera
            if (instaCameraManager.supportConfig?.supportNewCaptureControlFlow() == true) {
                instaCameraManager.commitSettingOptions { code ->
                    logger.d("applyLiveStreamDefaults: Commit result code=$code")
                    continuation.resume(code == 0)
                }
            } else {
                instaCameraManager.commitSettingOptions(null)
                logger.d("applyLiveStreamDefaults: Commit complete (old flow)")
                continuation.resume(true)
            }
        }
    }

    suspend fun setCaptureMode(captureMode: CaptureMode): Boolean {
        return suspendCancellableCoroutine {
            instaCameraManager.setCaptureMode(captureMode) { code ->
                if (code == 0) {
                    currentCaptureMode = captureMode
                }
                it.resume(code == 0)
            }
        }
    }

    fun setCaptureSetting(
        captureSetting: CaptureSetting,
        value: Any,
        checker: ((checks: List<CaptureSetting>) -> Unit)? = null
    ) {
        setCaptureSetting(currentCaptureMode, captureSetting, value, checker)
    }

    private fun setCaptureSetting(captureMode: CaptureMode, captureSetting: CaptureSetting, value: Any, checker: ((checks: List<CaptureSetting>) -> Unit)? = null) {
        setCaptureSettingValue(captureMode, captureSetting, value) { checks ->
            checks.add(captureSetting)
            checks.distinct().forEach {
                val data = dataMap.getOrDefault(captureMode, mutableMapOf())
                data[it] = getCaptureSettingValue(captureMode, it)
                dataMap[captureMode] = data
            }
            checker?.invoke(checks)
        }
    }

    fun getCaptureSetting(captureSetting: CaptureSetting): Any {
        return getCaptureSetting(currentCaptureMode, captureSetting)
    }

    fun getCaptureSetting(captureMode: CaptureMode, captureSetting: CaptureSetting): Any {
        return dataMap[captureMode]?.get(captureSetting) ?: run {
            val value = getCaptureSettingValue(captureMode, captureSetting)
            val data = dataMap.getOrDefault(captureMode, mutableMapOf())
            data[captureSetting] = value
            dataMap[captureMode] = data
            value
        }
    }
}