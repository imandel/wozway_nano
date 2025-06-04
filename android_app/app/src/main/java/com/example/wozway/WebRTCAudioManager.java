package com.example.wozway;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.util.Log;
import android.webkit.ConsoleMessage;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * Manages WebRTC audio connection using a hidden WebView
 * Handles audio focus and lifecycle management
 */
public class WebRTCAudioManager {
    private static final String TAG = "WebRTCAudioManager";
    private static final String WHEP_URL = "http://farlab.infosci.cornell.edu:8889/wizard/whep";

    private Context context;
    private WebView webView;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private boolean hasAudioFocus = false;
    private boolean isAudioActive = false;

    // Audio focus change listener
    private AudioManager.OnAudioFocusChangeListener audioFocusChangeListener = new AudioManager.OnAudioFocusChangeListener() {
        @Override
        public void onAudioFocusChange(int focusChange) {
            Log.d(TAG, "Audio focus changed: " + focusChange);

            switch (focusChange) {
                case AudioManager.AUDIOFOCUS_GAIN:
                    // Resume audio if it was paused
                    hasAudioFocus = true;
                    if (isAudioActive) {
                        resumeAudio();
                    }
                    break;

                case AudioManager.AUDIOFOCUS_LOSS:
                    // Lost focus permanently - pause audio
                    hasAudioFocus = false;
                    pauseAudio();
                    break;

                case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                    // Lost focus temporarily - pause audio
                    hasAudioFocus = false;
                    pauseAudio();
                    break;

                case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                    // Lost focus but can duck - lower volume
                    hasAudioFocus = false;
                    duckAudio();
                    break;
            }
        }
    };

    public WebRTCAudioManager(Context context) {
        this.context = context.getApplicationContext();
        this.audioManager = (AudioManager) this.context.getSystemService(Context.AUDIO_SERVICE);
        setupAudioFocusRequest();
    }

    private void setupAudioFocusRequest() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            AudioAttributes audioAttributes = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build();

            audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(audioAttributes)
                    .setAcceptsDelayedFocusGain(true)
                    .setOnAudioFocusChangeListener(audioFocusChangeListener)
                    .build();
        }
    }

    /**
     * Start WebRTC audio connection
     */
    public void startAudio() {
        Log.d(TAG, "Starting WebRTC audio connection");

        if (webView != null) {
            Log.w(TAG, "WebRTC audio already active");
            return;
        }

        try {
            // Request audio focus first
            if (!requestAudioFocus()) {
                Log.e(TAG, "Failed to gain audio focus");
                // Continue anyway - might work
            }

            // Create and configure WebView
            createWebView();

            // Load the WebRTC page
            webView.loadUrl("file:///android_asset/webrtc/index.html");

            isAudioActive = true;
            Log.d(TAG, "WebRTC audio started successfully");

        } catch (Exception e) {
            Log.e(TAG, "Failed to start WebRTC audio", e);
            cleanup();
        }
    }

    /**
     * Stop WebRTC audio connection
     */
    public void stopAudio() {
        Log.d(TAG, "Stopping WebRTC audio connection");

        isAudioActive = false;

        // Release audio focus
        releaseAudioFocus();

        // Cleanup WebView
        cleanup();

        Log.d(TAG, "WebRTC audio stopped");
    }

    private void createWebView() {
        webView = new WebView(context);

        // Configure WebView settings
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setAllowFileAccessFromFileURLs(true);
        settings.setAllowUniversalAccessFromFileURLs(true);

        // Set user agent for WebRTC compatibility
        settings.setUserAgentString(settings.getUserAgentString() + " WebRTCAudio/1.0");

        // Set WebView clients
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                Log.d(TAG, "WebRTC page loaded: " + url);
            }

            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                Log.e(TAG, "WebView error: " + description + " (code: " + errorCode + ")");
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage consoleMessage) {
                Log.d(TAG, "WebRTC Console: " + consoleMessage.message() +
                        " (line " + consoleMessage.lineNumber() + ")");
                return true;
            }

            @Override
            public void onPermissionRequest(android.webkit.PermissionRequest request) {
                // Grant all permissions for audio/video
                request.grant(request.getResources());
            }
        });
    }

    private boolean requestAudioFocus() {
        if (audioManager == null) {
            return false;
        }

        int result;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (audioFocusRequest != null) {
                result = audioManager.requestAudioFocus(audioFocusRequest);
            } else {
                return false;
            }
        } else {
            result = audioManager.requestAudioFocus(
                    audioFocusChangeListener,
                    AudioManager.STREAM_VOICE_CALL,
                    AudioManager.AUDIOFOCUS_GAIN
            );
        }

        hasAudioFocus = (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED);
        Log.d(TAG, "Audio focus request result: " + hasAudioFocus);
        return hasAudioFocus;
    }

    private void releaseAudioFocus() {
        if (audioManager == null || !hasAudioFocus) {
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (audioFocusRequest != null) {
                audioManager.abandonAudioFocusRequest(audioFocusRequest);
            }
        } else {
            audioManager.abandonAudioFocus(audioFocusChangeListener);
        }

        hasAudioFocus = false;
        Log.d(TAG, "Audio focus released");
    }

    private void pauseAudio() {
        if (webView != null) {
            // Pause audio by calling JavaScript function
            webView.evaluateJavascript("if (window.pauseAudio) window.pauseAudio();", null);
            Log.d(TAG, "Audio paused");
        }
    }

    private void resumeAudio() {
        if (webView != null) {
            // Resume audio by calling JavaScript function
            webView.evaluateJavascript("if (window.resumeAudio) window.resumeAudio();", null);
            Log.d(TAG, "Audio resumed");
        }
    }

    private void duckAudio() {
        if (webView != null) {
            // Duck audio by calling JavaScript function
            webView.evaluateJavascript("if (window.duckAudio) window.duckAudio();", null);
            Log.d(TAG, "Audio ducked");
        }
    }

    private void cleanup() {
        if (webView != null) {
            try {
                webView.stopLoading();
                webView.clearCache(true);
                webView.clearHistory();
                webView.removeAllViews();
                webView.destroy();
            } catch (Exception e) {
                Log.e(TAG, "Error cleaning up WebView", e);
            }
            webView = null;
        }
    }

    /**
     * Check if audio is currently active
     */
    public boolean isAudioActive() {
        return isAudioActive && webView != null;
    }

    /**
     * Check if we have audio focus
     */
    public boolean hasAudioFocus() {
        return hasAudioFocus;
    }
}