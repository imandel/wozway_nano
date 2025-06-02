package com.example.wozway;

import android.content.Intent;
import android.os.Bundle;
import android.widget.Toast;
import android.widget.ToggleButton;

import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;

import com.arashivision.sdkcamera.camera.InstaCameraManager;
import com.arashivision.sdkcamera.camera.callback.ICameraChangedCallback;
import com.arashivision.sdkcamera.camera.callback.ICameraOperateCallback;
import com.arashivision.sdkcamera.camera.callback.ILiveStatusListener;
import com.arashivision.sdkcamera.camera.callback.IPreviewStatusListener;
import com.arashivision.sdkcamera.camera.live.LiveParamsBuilder;
import com.arashivision.sdkcamera.camera.model.CaptureMode;
import com.arashivision.sdkcamera.camera.preview.PreviewParamsBuilder;
import com.arashivision.sdkcamera.camera.resolution.PreviewStreamResolution;
import com.arashivision.sdkmedia.player.capture.CaptureParamsBuilder;
import com.arashivision.sdkmedia.player.capture.InstaCapturePlayerView;
import com.arashivision.sdkmedia.player.config.InstaStabType;
import com.arashivision.sdkmedia.player.listener.PlayerViewListener;

public class LiveActivity extends AppCompatActivity implements
        IPreviewStatusListener, ILiveStatusListener, ICameraChangedCallback {

    private ToggleButton mBtnLive;
    private InstaCapturePlayerView mCapturePlayerView;
    private boolean isLiveStreamActive = false;

    // Stream settings - will be loaded from your settings
    private String rtmpUrl;
    private RenderingMode renderingMode;
    private static final int STREAM_WIDTH = 1920;
    private static final int STREAM_HEIGHT = 960;
    private static final int STREAM_FPS = 24;
    private static final int BITRATE = 8;

    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_live);

        // Load settings
        loadStreamingSettings();

        initViews();
        setupCamera();
    }

    private void loadStreamingSettings() {
        rtmpUrl = SettingsActivity.getRtmpAddress(this);
        renderingMode = SettingsActivity.getRenderingMode(this);

        if (rtmpUrl == null || rtmpUrl.isEmpty()) {
            Toast.makeText(this, "No RTMP URL configured", Toast.LENGTH_LONG).show();
            finish();
            return;
        }
    }

    private void initViews() {
        mCapturePlayerView = findViewById(R.id.player_capture);
        mCapturePlayerView.setLifecycle(getLifecycle());

        mBtnLive = findViewById(R.id.btn_live);
        mBtnLive.setEnabled(false);
        mBtnLive.setOnClickListener(v -> {
            if (mBtnLive.isChecked()) {
                startLiveStreamWithService();
            } else {
                stopLiveStreamWithService();
            }
        });
    }

    private void setupCamera() {
        // Register camera callbacks
        InstaCameraManager.getInstance().registerCameraChangedCallback(this);
        InstaCameraManager.getInstance().setPreviewStatusChangedListener(this);

        // Check if camera is already connected
        if (isCameraConnected()) {
            initializeCameraForStreaming();
        } else {
            Toast.makeText(this, "Please connect camera first", Toast.LENGTH_LONG).show();
            // You might want to add camera connection logic here
        }
    }

    private boolean isCameraConnected() {
        return InstaCameraManager.getInstance().getCameraConnectedType() != InstaCameraManager.CONNECT_TYPE_NONE;
    }

    private void initializeCameraForStreaming() {
        // Set capture mode to LIVE
        InstaCameraManager.getInstance().setCaptureMode(CaptureMode.LIVE, errorCode -> {
            if (errorCode == 0) {
                fetchCameraOptionsAndStartPreview();
            } else {
                Toast.makeText(this, "Failed to set capture mode", Toast.LENGTH_SHORT).show();
            }
        });
    }

    private void fetchCameraOptionsAndStartPreview() {
        InstaCameraManager.getInstance().fetchCameraOptions(new ICameraOperateCallback() {
            @Override
            public void onSuccessful() {
                startPreview();
            }

            @Override
            public void onFailed() {
                Toast.makeText(LiveActivity.this, "Failed to fetch camera options", Toast.LENGTH_SHORT).show();
            }

            @Override
            public void onCameraConnectError() {
                Toast.makeText(LiveActivity.this, "Camera connection error", Toast.LENGTH_SHORT).show();
            }
        });
    }

    private void startPreview() {
        try {
            PreviewStreamResolution resolution = InstaCameraManager.getInstance().getCurFirstStreamResolution();
            PreviewParamsBuilder builder = new PreviewParamsBuilder()
                    .setStreamResolution(resolution)
                    .setPreviewType(InstaCameraManager.PREVIEW_TYPE_LIVE)
                    .setAudioEnabled(false);

            InstaCameraManager.getInstance().closePreviewStream();
            InstaCameraManager.getInstance().startPreviewStream(builder);
        } catch (Exception e) {
            e.printStackTrace();
            Toast.makeText(this, "Failed to start preview", Toast.LENGTH_SHORT).show();
        }
    }

    private void startLiveStreamWithService() {
        // Start foreground service first
        Intent serviceIntent = new Intent(this, LiveStreamService.class);
        serviceIntent.putExtra(LiveStreamService.EXTRA_RTMP_URL, rtmpUrl);
        serviceIntent.putExtra(LiveStreamService.EXTRA_FPS, STREAM_FPS);
        serviceIntent.putExtra(LiveStreamService.EXTRA_BITRATE, BITRATE);
        serviceIntent.setAction(LiveStreamService.ACTION_START_LIVE);
        startForegroundService(serviceIntent);

        // Then start the actual live stream
        startLiveStream();
    }

    private void stopLiveStreamWithService() {
        // Stop the live stream
        stopLiveStream();

        // Stop the foreground service
        Intent serviceIntent = new Intent(this, LiveStreamService.class);
        serviceIntent.setAction(LiveStreamService.ACTION_STOP_LIVE);
        startService(serviceIntent);
    }

    private void startLiveStream() {
        LiveParamsBuilder builder = new LiveParamsBuilder()
                .setRtmp(rtmpUrl)
                .setWidth(STREAM_WIDTH)
                .setHeight(STREAM_HEIGHT)
                .setFps(STREAM_FPS)
                .setBitrate(BITRATE);
        InstaCameraManager.getInstance().startLive(builder, this);
    }

    private void stopLiveStream() {
        InstaCameraManager.getInstance().stopLive();
        isLiveStreamActive = false;
    }

    @Override
    public void onOpened() {
        // Preview stream is ready
        InstaCameraManager.getInstance().setStreamEncode();
        mCapturePlayerView.setPlayerViewListener(new PlayerViewListener() {
            @Override
            public void onLoadingFinish() {
                mBtnLive.setEnabled(true);
                InstaCameraManager.getInstance().setPipeline(mCapturePlayerView.getPipeline());
            }

            @Override
            public void onReleaseCameraPipeline() {
                InstaCameraManager.getInstance().setPipeline(null);
            }
        });

        mCapturePlayerView.prepare(createCaptureParams());
        mCapturePlayerView.play();
        mCapturePlayerView.setKeepScreenOn(true);
    }

    private CaptureParamsBuilder createCaptureParams() {
        PreviewStreamResolution resolution = InstaCameraManager.getInstance().getCurFirstStreamResolution();
        CaptureParamsBuilder builder = getCaptureParamsBuilder()
                .setStabType(InstaStabType.STAB_TYPE_PANORAMA)
                .setLive(true)
                .setResolutionParams(resolution.width, resolution.height, resolution.fps);

        // Apply rendering mode from settings
        switch (renderingMode) {
            case EQUIRECTILINEAR:
                builder.setRenderModelType(11);
                break;
            case DUAL_FISHEYE:
                builder.setRenderModelType(20);
                break;
        }

        return builder;
    }

    // Helper method similar to PreviewParamsUtil.getCaptureParamsBuilder()
    private CaptureParamsBuilder getCaptureParamsBuilder() {
        return new CaptureParamsBuilder()
                .setCameraType(InstaCameraManager.getInstance().getCameraType())
                .setRenderModelType(InstaCameraManager.getInstance().getSupportRenderModelType())
                .setMediaOffset(InstaCameraManager.getInstance().getMediaOffset())
                .setMediaOffsetV2(InstaCameraManager.getInstance().getMediaOffsetV2())
                .setMediaOffsetV3(InstaCameraManager.getInstance().getMediaOffsetV3())
                .setCameraSelfie(InstaCameraManager.getInstance().isCameraSelfie())
                .setGyroTimeStamp(InstaCameraManager.getInstance().getGyroTimeStamp())
                .setBatteryType(InstaCameraManager.getInstance().getBatteryType());
    }

    @Override
    public void onIdle() {
        mBtnLive.setEnabled(false);
        mCapturePlayerView.destroy();
        mCapturePlayerView.setKeepScreenOn(false);
    }

    @Override
    public void onLivePushStarted() {
        isLiveStreamActive = true;
        Toast.makeText(this, "Live stream started", Toast.LENGTH_SHORT).show();
    }

    @Override
    public void onLivePushFinished() {
        isLiveStreamActive = false;
        mBtnLive.setChecked(false);
        Toast.makeText(this, "Live stream finished", Toast.LENGTH_SHORT).show();
        stopLiveStreamWithService();
    }

    @Override
    public void onLivePushError(int error, String desc) {
        isLiveStreamActive = false;
        mBtnLive.setChecked(false);
        Toast.makeText(this, "Live stream error: " + desc, Toast.LENGTH_LONG).show();
        stopLiveStreamWithService();
    }

    @Override
    public void onLiveFpsUpdate(int fps) {
        // Optional: Update UI with FPS info
    }

    @Override
    public void onCameraStatusChanged(boolean enabled, int connectType) {
        if (!enabled) {
            mBtnLive.setChecked(false);
            mBtnLive.setEnabled(false);

            if (isLiveStreamActive) {
                stopLiveStreamWithService();
            }
        } else {
            // Camera connected, reinitialize
            initializeCameraForStreaming();
        }
    }

    @Override
    public void onCameraConnectError(int errorCode) {
        Toast.makeText(this, "Camera connection error: " + errorCode, Toast.LENGTH_LONG).show();
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (isFinishing()) {
            if (isLiveStreamActive) {
                stopLiveStreamWithService();
            }
            InstaCameraManager.getInstance().closePreviewStream();
            InstaCameraManager.getInstance().setPreviewStatusChangedListener(null);
            mCapturePlayerView.destroy();
        }
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        InstaCameraManager.getInstance().unregisterCameraChangedCallback(this);

        // Ensure service is stopped when activity is destroyed
        Intent serviceIntent = new Intent(this, LiveStreamService.class);
        stopService(serviceIntent);
    }

    // Unused callback methods
    @Override public void onOpening() {}
    @Override public void onError() {}
    @Override public void onCameraSDCardStateChanged(boolean enabled) {}
    @Override public void onCameraStorageChanged(long freeSpace, long totalSpace) {}
    @Override public void onCameraBatteryLow() {}
    @Override public void onCameraBatteryUpdate(int batteryLevel, boolean isCharging) {}
}