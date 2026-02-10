package com.arashivision.sdk.demo.ui.capture

import android.view.View
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.lifecycleScope
import com.arashivision.sdk.demo.R
import com.arashivision.sdk.demo.base.BaseActivity
import com.arashivision.sdk.demo.base.BaseEvent
import com.arashivision.sdk.demo.base.EventStatus.*
import com.arashivision.sdk.demo.databinding.ActivityCaptureBinding
import com.arashivision.sdk.demo.ext.instaCameraManager
import com.arashivision.sdk.demo.view.CaptureShutterButton
import com.arashivision.sdk.demo.view.picker.PickData
import com.arashivision.sdk.demo.wizard.WizardEvents
import com.arashivision.sdkcamera.camera.model.CaptureSetting
import com.arashivision.sdkmedia.player.listener.PlayerViewListener
import com.elvishew.xlog.Logger
import com.elvishew.xlog.XLog
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

/**
 * Simplified CaptureActivity for livestreaming only
 * Supports remote control from WizardService
 */
class CaptureActivity : BaseActivity<ActivityCaptureBinding, CaptureViewModel>() {

    private val logger: Logger = XLog.tag(CaptureActivity::class.java.simpleName).build()

    // Flag to auto-start streaming once pipeline is ready
    private var shouldAutoStartLive = false
    private var pipelineReady = false

    /**
     * Custom lifecycle owner that stays in RESUMED state until explicitly destroyed.
     * This prevents InstaCapturePlayerView from releasing the camera pipeline
     * when the screen turns off (which normally triggers Activity STOP -> player teardown).
     */
    private val streamingLifecycleOwner = StreamingLifecycleOwner()

    private class StreamingLifecycleOwner : LifecycleOwner {
        private val registry = LifecycleRegistry(this)
        override val lifecycle: Lifecycle get() = registry

        fun resume() {
            registry.currentState = Lifecycle.State.RESUMED
        }

        fun destroy() {
            registry.currentState = Lifecycle.State.DESTROYED
        }
    }

    override fun onStop() {
        super.onStop()
        if (isFinishing) viewModel.closePreviewStream()
    }

    override fun onDestroy() {
        streamingLifecycleOwner.destroy()
        super.onDestroy()
    }

    override fun initView() {
        super.initView()

        // Use streaming lifecycle so the player view won't tear down on screen off
        streamingLifecycleOwner.resume()
        binding.capturePlayerView.setLifecycle(streamingLifecycleOwner.lifecycle)

        binding.pickCaptureSetting.setTitleText(getString(R.string.capture_settings))
        binding.btnCapture.setState(CaptureShutterButton.State.RECORD_IDLE)

        // Check if launched by wizard for auto-start streaming
        if (intent.getBooleanExtra("auto_start_stream", false)) {
            logger.d("Launched with auto_start_stream=true, will start streaming after init")
            shouldAutoStartLive = true
        }

        // Observe wizard commands
        observeWizardCommands()

        viewModel.initCapture()
    }

    private fun observeWizardCommands() {
        lifecycleScope.launch {
            WizardEvents.commands.collectLatest { command ->
                logger.d("Received wizard command: $command")
                when (command) {
                    WizardEvents.Command.StartStream -> {
                        if (!viewModel.isLiving) {
                            logger.d("Starting stream via wizard command")
                            viewModel.toggleLive()
                        }
                    }
                    WizardEvents.Command.StopStream -> {
                        if (viewModel.isLiving) {
                            logger.d("Stopping stream via wizard command")
                            viewModel.toggleLive()
                        }
                    }
                    WizardEvents.Command.CloseCaptureActivity -> {
                        logger.d("Closing CaptureActivity via wizard command")
                        finish()
                    }
                }
            }
        }
    }

    override fun initListener() {
        super.initListener()
        binding.btnCapture.setOnClickListener { viewModel.toggleLive() }
        binding.ivCaptureSetting.setOnClickListener { showCaptureSettingView() }

        binding.pickCaptureSetting.setOnItemClickListener { position, data ->
            val supportCaptureSettingList: List<CaptureSetting> =
                instaCameraManager.getSupportCaptureSettingList(viewModel.cameraOfflineData.currentCaptureMode)
            val captureSetting: CaptureSetting = supportCaptureSettingList[position]
            viewModel.cameraOfflineData.setCaptureSetting(captureSetting, data) {
                binding.pickCaptureSetting.setData(captureSettingDataList)
            }
            binding.pickCaptureSetting.setData(captureSettingDataList)
        }
    }

    private val captureSettingDataList: List<PickData>
        get() {
            val supportCaptureSettingList =
                instaCameraManager.getSupportCaptureSettingList(viewModel.cameraOfflineData.currentCaptureMode)
            return supportCaptureSettingList.map { getCaptureSettingData(it) }
        }

    private fun getCaptureSettingData(captureSetting: CaptureSetting): PickData {
        val title = getString(getCaptureSettingNameResId(captureSetting))
        val captureSettingValue = viewModel.cameraOfflineData.getCaptureSetting(captureSetting)
        val captureSettingSupportList = viewModel.getCaptureSettingSupportValueList(captureSetting)
        val index: Int = captureSettingSupportList.indexOfFirst { captureSettingValue == it }.coerceAtLeast(0)
        val options = captureSettingSupportList.map { value ->
            getCaptureSettingValueName(this, captureSetting, value) to value
        }
        return PickData(true, title, index, options)
    }

    private fun showCaptureSettingView() {
        binding.pickCaptureSetting.setData(captureSettingDataList)
        binding.pickCaptureSetting.show()
    }

    override fun onEvent(event: BaseEvent) {
        super.onEvent(event)
        when (event) {
            is CaptureEvent.CameraWiFiDisconnectEvent -> finish()

            is CaptureEvent.InitCaptureEvent -> {
                logger.d("InitCaptureEvent status=${event.status} step=${event.step}")
                when (event.status) {
                    START -> showLoading()
                    PROGRESS -> stepToLoadingTextMap[event.step]?.let { showLoading(it) }
                    SUCCESS -> {
                        showLoading(R.string.capture_rendering_player)
                        displayPreviewStream()
                    }
                    FAILED -> {
                        hideLoading()
                        stepToErrorTextMap[event.step]?.let { lastToast(it) }
                        finish()
                    }
                }
            }

            is CaptureEvent.CameraPreviewStreamParamsChangedEvent -> {
                viewModel.cameraPreviewStreamParamsChanged(binding.capturePlayerView)
            }

            CaptureEvent.RestartPlayerViewEvent -> replay()

            is CaptureEvent.UpdatePlayerViewParamsEvent -> {
                event.offsetData?.let { offsetData ->
                    event.stabOffset?.let { stabOffset ->
                        binding.capturePlayerView.setOffset(offsetData, stabOffset)
                    }
                }
                event.windowCropInfo?.let { binding.capturePlayerView.windowCropInfo = it }
                event.streamResolution?.apply {
                    binding.capturePlayerView.setPreviewResolution(width, height, fps)
                }
            }

            is CaptureEvent.CameraLiveEvent -> {
                logger.d("CameraLiveEvent status=${event.status}")
                when (event.status) {
                    CaptureEvent.LiveStatus.RTMP_EMPTY -> toast(R.string.capture_live_rtmp_empty)
                    CaptureEvent.LiveStatus.START_LIVE -> {
                        binding.ivCaptureSetting.visibility = View.GONE
                        showLoading(R.string.capture_live_starting)
                        // Notify wizard service
                        WizardEvents.emitStreamState(WizardEvents.StreamState.Starting)
                    }
                    CaptureEvent.LiveStatus.STOP_LIVE -> {
                        showLoading(R.string.capture_live_closing)
                        // Notify wizard service
                        WizardEvents.emitStreamState(WizardEvents.StreamState.Stopping)
                    }
                    CaptureEvent.LiveStatus.PUSH_STARTED -> {
                        hideLoading()
                        binding.btnCapture.setState(CaptureShutterButton.State.RECORDING)
                        toast(R.string.capture_live_start_push)
                        // Notify wizard service
                        WizardEvents.emitStreamState(WizardEvents.StreamState.Live)
                    }
                    CaptureEvent.LiveStatus.PUSH_FINISHED -> {
                        hideLoading()
                        binding.ivCaptureSetting.visibility = View.VISIBLE
                        binding.btnCapture.setState(CaptureShutterButton.State.RECORD_IDLE)
                        // Notify wizard service
                        WizardEvents.emitStreamState(WizardEvents.StreamState.Idle)
                    }
                    CaptureEvent.LiveStatus.PUSH_ERROR -> {
                        hideLoading()
                        binding.ivCaptureSetting.visibility = View.VISIBLE
                        binding.btnCapture.setState(CaptureShutterButton.State.RECORD_IDLE)
                        toast(R.string.capture_live_push_error)
                        // Notify wizard service
                        WizardEvents.emitStreamState(WizardEvents.StreamState.Error("Push error"))
                    }
                }
            }

            CaptureEvent.CameraPreviewStreamClosed -> {
                binding.capturePlayerView.destroy()
                binding.capturePlayerView.keepScreenOn = false
            }

            else -> {}
        }
    }

    private fun replay() {
        if (isFinishing || isDestroyed) return
        showLoading(R.string.capture_reopen_capture_player_view)
        binding.capturePlayerView.prepare(viewModel.getCaptureParams())
        binding.capturePlayerView.play()
    }

    private fun displayPreviewStream() {
        binding.capturePlayerView.setPlayerViewListener(object : PlayerViewListener {
            override fun onFirstFrameRender() {
                logger.d("capturePlayerView onFirstFrameRender")
                hideLoading()

                // AUTO-START: Once first frame is rendered, start live streaming!
                if (shouldAutoStartLive && pipelineReady && !viewModel.isLiving) {
                    logger.d("=== AUTO-START: First frame rendered, starting live stream! ===")
                    shouldAutoStartLive = false  // Only auto-start once
                    viewModel.toggleLive()
                }
            }

            override fun onLoadingFinish() {
                logger.d("capturePlayerView onLoadingFinish")
                hideLoading()
                instaCameraManager.setPipeline(binding.capturePlayerView.pipeline)
                logger.d("Pipeline set: ${binding.capturePlayerView.pipeline}")
                pipelineReady = true

                // AUTO-START: If first frame already rendered, start now
                if (shouldAutoStartLive && !viewModel.isLiving) {
                    logger.d("=== AUTO-START: Pipeline ready, starting live stream! ===")
                    shouldAutoStartLive = false
                    viewModel.toggleLive()
                }
            }

            override fun onLoadingStatusChanged(isLoading: Boolean) {}

            override fun onFail(errorCode: Int, errorMsg: String?) {
                logger.e("capturePlayerView onFail: code=$errorCode msg=$errorMsg")
            }

            override fun onReleaseCameraPipeline() {
                logger.d("capturePlayerView onReleaseCameraPipeline")
            }
        })

        showLoading(R.string.capture_rendering_player)
        binding.capturePlayerView.prepare(viewModel.getCaptureParams())
        binding.capturePlayerView.play()
    }
}