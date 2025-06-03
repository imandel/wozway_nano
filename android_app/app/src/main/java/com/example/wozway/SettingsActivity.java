package com.example.wozway;

import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.Spinner;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;

public class SettingsActivity extends AppCompatActivity {

    private static final String PREFS_NAME = "WozwaySettings";
    private static final String PREF_RTMP_ADDRESS = "rtmp_address";
    private static final String PREF_RENDERING_MODE = "rendering_mode";

    // Default values
    private static final String DEFAULT_RTMP_ADDRESS = "rtmp://farlab.infosci.cornell.edu:3001/live/stream";
    private static final RenderingMode DEFAULT_RENDERING_MODE = RenderingMode.DUAL_FISHEYE;

    private EditText etRtmpAddress;
    private Spinner spinnerRenderingMode;
    private Button btnSaveSettings;
    private Button btnBack;

    private SharedPreferences preferences;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_settings);

        initializeViews();
        setupPreferences();
        setupSpinner();
        loadSavedSettings();
        setupClickListeners();
    }

    private void initializeViews() {
        etRtmpAddress = findViewById(R.id.et_rtmp_address);
        spinnerRenderingMode = findViewById(R.id.spinner_rendering_mode);
        btnSaveSettings = findViewById(R.id.btn_save_settings);
        btnBack = findViewById(R.id.btn_back);
    }

    private void setupPreferences() {
        preferences = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
    }

    private void setupSpinner() {
        ArrayAdapter<RenderingMode> adapter = new ArrayAdapter<>(
                this,
                android.R.layout.simple_spinner_item,
                RenderingMode.values()
        );
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        spinnerRenderingMode.setAdapter(adapter);
    }

    private void loadSavedSettings() {
        // Load RTMP address with default
        String savedRtmpAddress = preferences.getString(PREF_RTMP_ADDRESS, DEFAULT_RTMP_ADDRESS);
        etRtmpAddress.setText(savedRtmpAddress);

        // Load rendering mode with default
        int savedRenderingModeValue = preferences.getInt(PREF_RENDERING_MODE, DEFAULT_RENDERING_MODE.getValue());
        RenderingMode savedRenderingMode = RenderingMode.fromValue(savedRenderingModeValue);

        // Set spinner selection
        for (int i = 0; i < RenderingMode.values().length; i++) {
            if (RenderingMode.values()[i] == savedRenderingMode) {
                spinnerRenderingMode.setSelection(i);
                break;
            }
        }
    }

    private void setupClickListeners() {
        btnSaveSettings.setOnClickListener(v -> saveSettings());
        btnBack.setOnClickListener(v -> navigateBack());
    }

    private void saveSettings() {
        String rtmpAddress = etRtmpAddress.getText().toString().trim();
        RenderingMode selectedRenderingMode = (RenderingMode) spinnerRenderingMode.getSelectedItem();

        // Validate RTMP address (basic validation)
        if (!rtmpAddress.isEmpty() && !isValidRtmpUrl(rtmpAddress)) {
            Toast.makeText(this, "Please enter a valid RTMP URL", Toast.LENGTH_SHORT).show();
            return;
        }

        // Save to SharedPreferences
        SharedPreferences.Editor editor = preferences.edit();
        editor.putString(PREF_RTMP_ADDRESS, rtmpAddress);
        editor.putInt(PREF_RENDERING_MODE, selectedRenderingMode.getValue());
        editor.apply();

        Toast.makeText(this, "Settings saved successfully!", Toast.LENGTH_SHORT).show();
    }

    private boolean isValidRtmpUrl(String url) {
        return url.toLowerCase().startsWith("rtmp://") || url.toLowerCase().startsWith("rtmps://");
    }

    private void navigateBack() {
        Intent intent = new Intent(this, MainActivity.class);
        startActivity(intent);
        finish();
    }

    // Static methods to retrieve settings from other activities
    public static String getRtmpAddress(android.content.Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        return prefs.getString(PREF_RTMP_ADDRESS, DEFAULT_RTMP_ADDRESS);
    }

    public static RenderingMode getRenderingMode(android.content.Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        int value = prefs.getInt(PREF_RENDERING_MODE, DEFAULT_RENDERING_MODE.getValue());
        return RenderingMode.fromValue(value);
    }

    public static boolean hasValidSettings(android.content.Context context) {
        String rtmpAddress = getRtmpAddress(context);
        return !rtmpAddress.isEmpty() &&
                (rtmpAddress.toLowerCase().startsWith("rtmp://") ||
                        rtmpAddress.toLowerCase().startsWith("rtmps://"));
    }
}