package com.example.wozway;

import androidx.appcompat.app.AppCompatActivity;
import android.content.Intent;
import android.os.Bundle;
import android.widget.Button;
import android.widget.TextView;
import android.widget.Toast;

import com.arashivision.sdkcamera.camera.InstaCameraManager;
import com.arashivision.sdkcamera.camera.callback.ICameraChangedCallback;

public class MainActivity extends AppCompatActivity implements ICameraChangedCallback {

    private TextView textView;
    private Button btnSettings;
    private Button btnStartStreaming;
    private Button btnConnectCamera;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        initializeViews();
        setupSDKStatus();
        setupClickListeners();

        // Register for camera status updates
        InstaCameraManager.getInstance().registerCameraChangedCallback(this);

        updateUI();
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Update button states when returning from other activities
        updateUI();
    }

    private void initializeViews() {
        textView = findViewById(R.id.textView);
        btnSettings = findViewById(R.id.btn_settings);
        btnStartStreaming = findViewById(R.id.btn_start_streaming);
        btnConnectCamera = findViewById(R.id.btn_connect_camera);
    }

    private void setupSDKStatus() {
        try {
            // Test if SDK is initialized
            InstaCameraManager cameraManager = InstaCameraManager.getInstance();
            textView.setText("Wozway SDK Setup Complete!\n\nSDK Status: Initialized ✓");
            Toast.makeText(this, "SDK initialized successfully!", Toast.LENGTH_SHORT).show();
        } catch (Exception e) {
            textView.setText("SDK Setup Error:\n" + e.getMessage());
            Toast.makeText(this, "SDK initialization failed", Toast.LENGTH_SHORT).show();
        }
    }

    private void setupClickListeners() {
        btnSettings.setOnClickListener(v -> openSettings());
        btnStartStreaming.setOnClickListener(v -> startStreaming());
        btnConnectCamera.setOnClickListener(v -> connectCamera());
    }

    private void updateUI() {
        updateStreamingButtonState();
        updateCameraButtonState();
        updateStatusText();
    }

    private void updateStreamingButtonState() {
        boolean hasValidSettings = SettingsActivity.hasValidSettings(this);
        boolean isCameraConnected = isCameraConnected();

        boolean canShowLive = hasValidSettings && isCameraConnected;
        btnStartStreaming.setEnabled(canShowLive);

        if (!hasValidSettings) {
            btnStartStreaming.setText("Configure RTMP First");
        } else if (!isCameraConnected) {
            btnStartStreaming.setText("Camera Required");
        } else {
            btnStartStreaming.setText("Live");
        }
    }

    private void updateCameraButtonState() {
        boolean connected = isCameraConnected();
        btnConnectCamera.setText(connected ? "Camera Connected ✓" : "Connect Camera");
        btnConnectCamera.setEnabled(!connected); // Disable if already connected
    }

    private void updateStatusText() {
        StringBuilder status = new StringBuilder("Wozway SDK Setup Complete!\n\nSDK Status: Initialized ✓\n\n");

        // Camera status
        if (isCameraConnected()) {
            status.append("Camera: Connected ✓\n");
        } else {
            status.append("Camera: Not Connected ❌\n");
        }

        // Settings status
        if (SettingsActivity.hasValidSettings(this)) {
            String rtmp = SettingsActivity.getRtmpAddress(this);
            RenderingMode mode = SettingsActivity.getRenderingMode(this);
            status.append("RTMP: Configured ✓\n");
            status.append("Server: ").append(getShortUrl(rtmp)).append("\n");
            status.append("Rendering: ").append(mode.getDisplayName());
        } else {
            status.append("RTMP: Not Configured ❌");
        }

        textView.setText(status.toString());
    }

    private String getShortUrl(String url) {
        if (url == null) return "Unknown";
        try {
            if (url.startsWith("rtmp://")) {
                String withoutProtocol = url.substring(7);
                int slashIndex = withoutProtocol.indexOf('/');
                if (slashIndex > 0) {
                    return withoutProtocol.substring(0, slashIndex);
                }
                return withoutProtocol;
            }
            return url;
        } catch (Exception e) {
            return "Stream Server";
        }
    }

    private boolean isCameraConnected() {
        try {
            return InstaCameraManager.getInstance().getCameraConnectedType() != InstaCameraManager.CONNECT_TYPE_NONE;
        } catch (Exception e) {
            return false;
        }
    }

    private void openSettings() {
        Intent intent = new Intent(this, SettingsActivity.class);
        startActivity(intent);
    }

    private void connectCamera() {
        // Simple USB connection like in the demo
        InstaCameraManager.getInstance().openCamera(InstaCameraManager.CONNECT_TYPE_USB);
    }

    private void startStreaming() {
        if (!SettingsActivity.hasValidSettings(this)) {
            Toast.makeText(this, "Please configure RTMP settings first", Toast.LENGTH_SHORT).show();
            openSettings();
            return;
        }

        if (!isCameraConnected()) {
            Toast.makeText(this, "Please connect camera first", Toast.LENGTH_SHORT).show();
            connectCamera();
            return;
        }

        // Launch live preview activity (like the demo)
        Intent intent = new Intent(this, LiveActivity.class);
        startActivity(intent);
    }

    // Camera status callbacks - simplified like the demo
    @Override
    public void onCameraStatusChanged(boolean enabled, int connectType) {
        runOnUiThread(() -> {
            updateUI();
            if (enabled) {
                Toast.makeText(this, "Camera connected!", Toast.LENGTH_SHORT).show();
            } else {
                Toast.makeText(this, "Camera disconnected", Toast.LENGTH_SHORT).show();
            }
        });
    }

    @Override
    public void onCameraConnectError(int errorCode) {
        runOnUiThread(() -> {
            Toast.makeText(this, "Camera connection error: " + errorCode, Toast.LENGTH_SHORT).show();
            updateUI();
        });
    }

    @Override
    public void onCameraSDCardStateChanged(boolean enabled) {
        // Not needed for streaming
    }

    @Override
    public void onCameraStorageChanged(long freeSpace, long totalSpace) {
        // Not needed for streaming
    }

    @Override
    public void onCameraBatteryLow() {
        runOnUiThread(() -> {
            Toast.makeText(this, "Camera battery low!", Toast.LENGTH_SHORT).show();
        });
    }

    @Override
    public void onCameraBatteryUpdate(int batteryLevel, boolean isCharging) {
        // Could add battery indicator in the future
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        // Unregister camera callback
        InstaCameraManager.getInstance().unregisterCameraChangedCallback(this);
    }
}