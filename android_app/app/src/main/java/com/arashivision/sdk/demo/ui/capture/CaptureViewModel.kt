package com.arashivision.sdk.demo.ui.capture

import androidx.lifecycle.viewModelScope
import com.arashivision.graphicpath.render.source.AssetInfo
import com.arashivision.insta360.basemedia.asset.WindowCropInfo
import com.arashivision.sdk.demo.base.BaseViewModel
import com.arashivision.sdk.demo.base.EventStatus
import com.arashivision.sdk.demo.capture.CameraOfflineData
import com.arashivision.sdkcamera.camera.model.CaptureSetting
import com.arashivision.sdk.demo.ext.connectivityManager
import com.arashivision.sdk.demo.ext.instaCameraManager
import com.arashivision.sdk.demo.ext.setCaptureSettingValue
import com.arashivision.sdk.demo.pref.Pref
import com.arashivision.sdk.demo.util.NetworkManager
import com.arashivision.sdkcamera.camera.InstaCameraManager
import com.arashivision.sdkcamera.camera.callback.ICameraOperateCallback
import com.arashivision.sdkcamera.camera.callback.ICaptureStatusListener
import com.arashivision.sdkcamera.camera.callback.ICaptureSupportConfigCallback
import com.arashivision.sdkcamera.camera.callback.ILiveStatusListener
import com.arashivision.sdkcamera.camera.callback.IPreviewStatusListener
import com.arashivision.sdkcamera.camera.model.CaptureMode
import com.arashivision.sdkmedia.params.RenderModel
import com.arashivision.sdkmedia.player.capture.CaptureParamsBuilderV2
import com.arashivision.sdkmedia.player.capture.InstaCapturePlayerView
import com.elvishew.xlog.Logger
import com.elvishew.xlog.XLog
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.Objects
import kotlin.coroutines.resume


/**
 * Simplified CaptureViewModel for livestreaming only
 */
class CaptureViewModel : BaseViewModel(), IPreviewStatusListener, ICaptureStatusListener {

    private val logger: Logger = XLog.tag(CaptureViewModel::class.java.simpleName).build()

    private var openPreviewStreamListener: ((Boolean) -> Unit)? = null
    private var isFetchingOptions: Boolean = false
    private var isStreamOpened: Boolean = false

    lateinit var cameraOfflineData: CameraOfflineData
        private set

    var isLiving = false
        private set

    init {
        instaCameraManager.setCameraLockScreen(true)
    }

    fun getCaptureParams(): CaptureParamsBuilderV2 {
        return CaptureParamsBuilderV2().apply {
            if (Pref.getCaptureActivityPlaneStitch()) {
                this.renderModel = RenderModel.PLANE_STITCH
                this.setScreenRatio(2, 1)
            }
            this.stabCacheFrameNum = Pref.getStabCacheFrameNum()
        }
    }

    fun initCapture() {
        logger.d("initCapture function invoke")
        viewModelScope.launch {
            emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.START))

            // Fetch camera options
            emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.PROGRESS, CaptureEvent.InitStep.FETCH_CAMERA_OPTIONS))
            if (!fetchCameraOptions()) {
                emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.FAILED, CaptureEvent.InitStep.FETCH_CAMERA_OPTIONS))
                return@launch
            }

            // Check sensor mode (ensure panoramic)
            emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.PROGRESS, CaptureEvent.InitStep.CHECK_SENSOR))
            if (!checkCameraSensorMode()) {
                emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.FAILED, CaptureEvent.InitStep.CHECK_SENSOR))
                return@launch
            }

            // Only a Wi-Fi camera needs a camera-network binding. USB camera HTTP
            // access must not depend on Wi-Fi or disturb the selected internet route.
            val usesCameraWifi = instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_WIFI
            val cameraNetwork = if (usesCameraWifi) NetworkManager.cameraNet else null
            if (usesCameraWifi && cameraNetwork == null) {
                emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.FAILED, CaptureEvent.InitStep.INIT_SUPPORT_CONFIG))
                return@launch
            }
            val previousBinding = connectivityManager.boundNetworkForProcess
            val changeBinding = cameraNetwork != null && previousBinding != cameraNetwork
            if (changeBinding && !connectivityManager.bindProcessToNetwork(cameraNetwork)) {
                emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.FAILED, CaptureEvent.InitStep.INIT_SUPPORT_CONFIG))
                return@launch
            }
            try {
                emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.PROGRESS, CaptureEvent.InitStep.INIT_SUPPORT_CONFIG))
                if (!initCameraSupportConfig()) {
                    emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.FAILED, CaptureEvent.InitStep.INIT_SUPPORT_CONFIG))
                    return@launch
                }
            } finally {
                // Do not overwrite a binding another owner changed while we waited.
                if (changeBinding && connectivityManager.boundNetworkForProcess == cameraNetwork) {
                    connectivityManager.bindProcessToNetwork(previousBinding)
                }
            }

            // Create offline data
            logger.d("initCapture: Creating CameraOfflineData")
            cameraOfflineData = CameraOfflineData()

            // Apply user's live stream settings from Settings page
            logger.d("initCapture: Applying live stream settings from preferences")
            val applyResult = cameraOfflineData.applyLiveStreamDefaults()
            logger.d("initCapture: applyLiveStreamDefaults result=$applyResult")

            instaCameraManager.setPreviewStatusChangedListener(this@CaptureViewModel)
            instaCameraManager.setCaptureStatusListener(this@CaptureViewModel)

            // Open preview stream for live
            emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.PROGRESS, CaptureEvent.InitStep.OPEN_PREVIEW_STREAM))
            if (!openPreviewStream(isReopen = false, isLive = true)) {
                emitEvent(CaptureEvent.InitCaptureEvent(EventStatus.FAILED, CaptureEvent.InitStep.OPEN_PREVIEW_STREAM))
                return@launch
            }

            // Set offline capture settings for old flow
            if (instaCameraManager.supportConfig?.supportNewCaptureControlFlow() == false) {
                logger.d("Old Capture Control Flow: setting offline values")
                setOfflineCaptureSettingValueToCamera()
            }

            fetchCameraOptions()

            // Force switch to LIVE mode
            if (CaptureMode.LIVE in instaCameraManager.supportCaptureMode) {
                logger.d("initCapture: Switching to LIVE mode")
                cameraOfflineData.setCaptureMode(CaptureMode.LIVE)
                if (instaCameraManager.supportConfig?.supportNewCaptureControlFlow() == false) {
                    setOfflineCaptureSettingValueToCamera()
                }
            }

            logger.d("initCapture: Complete, mode = ${cameraOfflineData.currentCaptureMode}")
            emitEvent(
                CaptureEvent.InitCaptureEvent(
                    EventStatus.SUCCESS,
                    captureModeList = listOf(CaptureMode.LIVE),
                    currentCaptureMode = CaptureMode.LIVE,
                    isSingleClickAction = false
                )
            )
            logger.d("========== INIT CAPTURE COMPLETE ==========")
            logger.d("Final capture mode: ${cameraOfflineData.currentCaptureMode}")
            logger.d("Support capture modes: ${instaCameraManager.supportCaptureMode}")
            logger.d("Preview status: ${instaCameraManager.previewStatus}")
            logger.d("Camera connected type: ${instaCameraManager.cameraConnectedType}")
            logger.d("isStreamOpened: $isStreamOpened")
            logger.d("============================================")
        }

    }

    /**
     * Toggle live streaming on/off
     */
    fun toggleLive() {
        viewModelScope.launch {
            if (isLiving) {
                stopLive()
            } else {
                // Reopen preview for old flow
                if (instaCameraManager.supportConfig?.supportNewCaptureControlFlow() == false) {
                    openPreviewStream(isReopen = true, isLive = true)
                }
                startLive()
            }
        }
    }

    private fun startLive() {
        val liveRtmp = Pref.getLiveRtmp()
        logger.d("========== START LIVE DEBUG ==========")
        logger.d("startLive: RTMP URL = $liveRtmp")

        if (liveRtmp.isEmpty()) {
            logger.e("startLive: RTMP URL is empty!")
            emitEvent(CaptureEvent.CameraLiveEvent(CaptureEvent.LiveStatus.RTMP_EMPTY))
            return
        }

        // Stop any existing stream first
        if (isLiving) {
            logger.d("startLive: Stopping existing stream")
            instaCameraManager.stopLive()
            isLiving = false
        }

        // Log current settings
        val currentResolution = instaCameraManager.getRecordResolution(CaptureMode.LIVE)
        val currentBitrate = instaCameraManager.getLiveBitrate(CaptureMode.LIVE)
        logger.d("startLive: Current resolution = ${currentResolution?.width}x${currentResolution?.height}@${currentResolution?.fps}")
        logger.d("startLive: Current bitrate = ${currentBitrate?.nativeValue} Mbps")

        // DETAILED NETWORK LOGGING
        val mobileNet = NetworkManager.mobileNet
        val wifiNet = NetworkManager.wifiNet
        val cameraNet = NetworkManager.cameraNet
        logger.d("NetworkManager.mobileNet = $mobileNet (handle=${mobileNet?.networkHandle})")
        logger.d("NetworkManager.wifiNet = $wifiNet (handle=${wifiNet?.networkHandle})")
        logger.d("NetworkManager.cameraNet = $cameraNet (handle=${cameraNet?.networkHandle})")

        val networkHandle = if (Pref.getLiveBindMobileNetwork()) {
            logger.d("Bind mobile network enabled - using mobile")
            mobileNet?.networkHandle ?: -1L
        } else {
            logger.d("Bind mobile network disabled - using default routing (-1)")
            -1L
        }
        logger.d("Using networkHandle: $networkHandle")

        // CAMERA STATE LOGGING
        logger.d("Camera connected type: ${instaCameraManager.cameraConnectedType}")
        logger.d("Current capture mode: ${instaCameraManager.currentCaptureMode}")
        logger.d("Preview status: ${instaCameraManager.previewStatus}")
        logger.d("Support capture modes: ${instaCameraManager.supportCaptureMode}")
        logger.d("Is stream opened: $isStreamOpened")

        // PIPELINE STATE
        logger.d("Pipeline set: checking if player view has pipeline...")

        logger.d("startLive: Starting stream")
        logger.d("========== CALLING startLive() ==========")
        emitEvent(CaptureEvent.CameraLiveEvent(CaptureEvent.LiveStatus.START_LIVE))

        instaCameraManager.startLive(
            liveRtmp,
            networkHandle,
            object : ILiveStatusListener {
                override fun onLivePushStarted() {
                    logger.d("========== onLivePushStarted ==========")
                    isLiving = true
                    emitEvent(CaptureEvent.CameraLiveEvent(CaptureEvent.LiveStatus.PUSH_STARTED))
                }

                override fun onLivePushFinished() {
                    logger.d("========== onLivePushFinished ==========")
                    isLiving = false
                    emitEvent(CaptureEvent.CameraLiveEvent(CaptureEvent.LiveStatus.PUSH_FINISHED))
                }

                override fun onLivePushError(error: Int, desc: String?) {
                    logger.d("========== onLivePushError ========== error=$error desc=$desc")
                    isLiving = false
                    emitEvent(CaptureEvent.CameraLiveEvent(CaptureEvent.LiveStatus.PUSH_ERROR))
                }

                override fun onLiveFpsUpdate(fps: Int) {
                    logger.d("onLiveFpsUpdate: $fps")
                }
            }
        )
        logger.d("startLive() call returned, waiting for callback...")
    }

    private fun stopLive() {
        logger.d("stopLive")
        emitEvent(CaptureEvent.CameraLiveEvent(CaptureEvent.LiveStatus.STOP_LIVE))
        instaCameraManager.stopLive()
        isLiving = false
    }

    fun closePreviewStream() {
        instaCameraManager.closePreviewStream()
        isStreamOpened = false
    }

    // region Camera Setup Methods

    private suspend fun fetchCameraOptions(): Boolean {
        logger.d("fetchCameraOptions function invoke")
        isFetchingOptions = true
        val result = suspendCancellableCoroutine {
            instaCameraManager.fetchCameraOptions(object : ICameraOperateCallback {
                override fun onSuccessful() = it.resume(true)
                override fun onFailed() = it.resume(false)
                override fun onCameraConnectError() = it.resume(false)
            })
        }
        isFetchingOptions = false
        return result
    }

    private suspend fun checkCameraSensorMode(): Boolean {
        if (instaCameraManager.isCameraDualSensorMode) {
            return true
        }
        return suspendCancellableCoroutine {
            instaCameraManager.switchPanoramaSensorMode(object : ICameraOperateCallback {
                override fun onSuccessful() = it.resume(true)
                override fun onFailed() = it.resume(false)
                override fun onCameraConnectError() = it.resume(false)
            })
        }
    }

    private suspend fun initCameraSupportConfig(): Boolean {
        return suspendCancellableCoroutine {
            instaCameraManager.initCameraSupportConfig(object : ICaptureSupportConfigCallback {
                override fun onComplete() = it.resume(true)
                override fun onFailed(error: String?) = it.resume(false)
            })
        }
    }

    private suspend fun setOfflineCaptureSettingValueToCamera(): Boolean {
        return suspendCancellableCoroutine {
            with(instaCameraManager) {
                beginSettingOptions()
                getSupportCaptureSettingList(cameraOfflineData.currentCaptureMode).forEach { setting ->
                    val value = cameraOfflineData.getCaptureSetting(cameraOfflineData.currentCaptureMode, setting)
                    logger.d("$setting = $value")
                    setCaptureSettingValue(cameraOfflineData.currentCaptureMode, setting, value)
                }
                if (supportConfig?.supportNewCaptureControlFlow() == true) {
                    commitSettingOptions { code -> it.resume(code == 0) }
                } else {
                    commitSettingOptions(null)
                    it.resume(true)
                }
            }
        }
    }

    private suspend fun openPreviewStream(isReopen: Boolean = false, isLive: Boolean = true): Boolean {
        return suspendCancellableCoroutine {
            logger.d("openPreviewStream: isReopen=$isReopen, isLive=$isLive")
            openPreviewStreamListener = { success ->
                logger.d("openPreviewStream result: $success")
                instaCameraManager.setStreamEncode()
                if (success) emitEvent(CaptureEvent.RestartPlayerViewEvent)
                it.resume(success)
                openPreviewStreamListener = null
            }

            val previewStreamType = if (isLive) {
                InstaCameraManager.PREVIEW_TYPE_LIVE
            } else {
                InstaCameraManager.PREVIEW_TYPE_NORMAL
            }

            if (isReopen) {
                emitEvent(CaptureEvent.ReopenPreviewStreamEvent)
                instaCameraManager.restartPreviewStream(previewStreamType)
            } else {
                instaCameraManager.startPreviewStream(previewStreamType)
            }
            isStreamOpened = true
        }
    }

    // endregion

    // region Preview/Capture Status Listeners

    override fun onOpened() {
        logger.d("onOpened")
        openPreviewStreamListener?.invoke(true)
    }

    override fun onError() {
        logger.d("onError")
        openPreviewStreamListener?.invoke(false)
    }

    override fun onCaptureStarting() {
        logger.d("onCaptureStarting")
    }

    override fun onCaptureWorking() {
        logger.d("onCaptureWorking")
    }

    override fun onCaptureError(errorCode: Int) {
        logger.d("onCaptureError: $errorCode")
    }

    override fun onCaptureStopping() {
        logger.d("onCaptureStopping")
    }

    override fun onCaptureFinish(filePaths: Array<out String>?) {
        logger.d("onCaptureFinish: $filePaths")
    }

    override fun onCaptureTimeChanged(captureTime: Long) {
        logger.d("onCaptureTimeChanged: $captureTime")
    }

    override fun onCaptureCountChanged(captureCount: Int) {
        logger.d("onCaptureCountChanged: $captureCount")
    }

    // endregion

    // region Player View Updates

    fun getCaptureSettingSupportValueList(captureSetting: CaptureSetting): List<Any> {
        val captureMode = cameraOfflineData.currentCaptureMode
        return when (captureSetting) {
            CaptureSetting.RECORD_RESOLUTION -> instaCameraManager.getSupportRecordResolutionList(captureMode)
            CaptureSetting.LIVE_BITRATE -> instaCameraManager.getSupportLiveBitrateList(captureMode)
            CaptureSetting.WB -> instaCameraManager.getSupportWBList(captureMode)
            CaptureSetting.EXPOSURE -> instaCameraManager.getSupportExposureList(captureMode)
            CaptureSetting.EV -> instaCameraManager.getSupportEVList(captureMode)
            CaptureSetting.ISO -> instaCameraManager.getSupportISOList(captureMode)
            CaptureSetting.SHUTTER -> instaCameraManager.getSupportShutterList(captureMode)
            else -> emptyList()
        }
    }

    fun cameraPreviewStreamParamsChanged(playerView: InstaCapturePlayerView) {
        if (isStreamOpened && instaCameraManager.isH265StreamEncode != (instaCameraManager.videoEncodeType == InstaCameraManager.ENCODE_265)) {
            instaCameraManager.setStreamEncode()
            emitEvent(CaptureEvent.RestartPlayerViewEvent)
            return
        }

        if (playerView.isPlaying) {
            val captureMode = cameraOfflineData.currentCaptureMode
            val isFlowStateOn = instaCameraManager.isFlowstateOn(captureMode)
            val assetInfo = instaCameraManager.supportConfig?.getConvertAssetInfo(captureMode, isFlowStateOn)
            val assetInfoStab = instaCameraManager.supportConfig?.getStabConvertAssetInfo(captureMode, isFlowStateOn)
            val stabOffset = assetInfoStab?.let { InstaCapturePlayerView.getPlayerOffsetData(it).offsetV1 }

            val shouldUpdateWindowCrop = if (assetInfo != null && stabOffset != null) {
                shouldUpdateWindowCrop(playerView, assetInfo, stabOffset)
            } else false

            val windowCropInfo = if (shouldUpdateWindowCrop && assetInfo != null) {
                createWindowCropInfo(assetInfo)
            } else null

            val offsetData = if (shouldUpdateWindowCrop && assetInfo != null) {
                InstaCapturePlayerView.getPlayerOffsetData(assetInfo)
            } else null

            val resolution = instaCameraManager.curFirstStreamResolution?.takeIf {
                it.width != playerView.previewWidth || it.height != playerView.previewHeight || it.fps != playerView.previewFps
            }

            logger.d("cameraPreviewStreamParamsChanged windowCropInfo=$windowCropInfo offsetData=$offsetData stabOffset=$stabOffset resolution=$resolution")
            emitEvent(CaptureEvent.UpdatePlayerViewParamsEvent(windowCropInfo, offsetData, stabOffset, resolution))
        }
    }

    private fun shouldUpdateWindowCrop(playerView: InstaCapturePlayerView, assetInfo: AssetInfo, stabOffset: String): Boolean {
        val cropInfo = playerView.windowCropInfo ?: return true
        return assetInfo.cropWindowSrcWidth != cropInfo.srcWidth
                || assetInfo.cropWindowSrcHeight != cropInfo.srcHeight
                || assetInfo.cropWindowDstWidth != cropInfo.desWidth
                || assetInfo.cropWindowDstHeight != cropInfo.desHeight
                || assetInfo.cropOffsetX != cropInfo.offsetX
                || assetInfo.cropOffsetY != cropInfo.offsetY
                || !Objects.equals(stabOffset, playerView.stabOffset)
    }

    private fun createWindowCropInfo(assetInfo: AssetInfo): WindowCropInfo {
        return WindowCropInfo().apply {
            srcWidth = assetInfo.cropWindowSrcWidth
            srcHeight = assetInfo.cropWindowSrcHeight
            desWidth = assetInfo.cropWindowDstWidth
            desHeight = assetInfo.cropWindowDstHeight
            offsetX = assetInfo.cropOffsetX
            offsetY = assetInfo.cropOffsetY
        }
    }

    // endregion
}