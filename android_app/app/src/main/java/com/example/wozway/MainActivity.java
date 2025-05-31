package com.example.wozway;

import androidx.appcompat.app.AppCompatActivity;
import android.os.Bundle;
import android.widget.TextView;
import android.widget.Toast;

import com.arashivision.sdkcamera.camera.InstaCameraManager;

public class MainActivity extends AppCompatActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        // Test if SDK is initialized
        TextView textView = findViewById(R.id.textView);

        try {
            // This will work if SDK is properly initialized
            InstaCameraManager cameraManager = InstaCameraManager.getInstance();
            textView.setText("Wozway SDK Setup Complete!\n\nSDK Status: Initialized ✓");
            Toast.makeText(this, "SDK initialized successfully!", Toast.LENGTH_SHORT).show();
        } catch (Exception e) {
            textView.setText("SDK Setup Error:\n" + e.getMessage());
            Toast.makeText(this, "SDK initialization failed", Toast.LENGTH_SHORT).show();
        }
    }
}