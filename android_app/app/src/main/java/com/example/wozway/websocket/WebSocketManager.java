package com.example.wozway.websocket;

import android.util.Log;

import com.example.wozway.sensor.SensorData;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

import java.util.concurrent.TimeUnit;

/**
 * WebSocket client manager for streaming sensor data to server
 */
public class WebSocketManager extends WebSocketListener {
    private static final String TAG = "WebSocketManager";
    
    // Hardcoded server settings as requested
    private static final String DEFAULT_SERVER_URL = "ws://localhost:3002";
    private static final String CONNECTION_TYPE = "publisher";
    
    private OkHttpClient client;
    private WebSocket webSocket;
    private Gson gson;
    private String streamId;
    private WebSocketCallback callback;
    private boolean isConnected = false;
    private boolean shouldReconnect = true;
    
    // Reconnection settings
    private static final int RECONNECT_DELAY_MS = 5000;
    private static final int MAX_RECONNECT_ATTEMPTS = 10;
    private int reconnectAttempts = 0;

    public interface WebSocketCallback {
        void onConnected();
        void onDisconnected();
        void onError(String error);
        void onMessageReceived(String message);
    }

    public WebSocketManager(String streamId, WebSocketCallback callback) {
        this.streamId = streamId;
        this.callback = callback;
        
        // Configure OkHttp client with timeouts
        this.client = new OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                .writeTimeout(10, TimeUnit.SECONDS)
                .build();
                
        // Configure Gson for JSON serialization
        this.gson = new GsonBuilder()
                .setDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'")
                .create();
    }

    public void connect() {
        if (isConnected || webSocket != null) {
            Log.w(TAG, "Already connected or connecting");
            return;
        }

        String url = String.format("%s/?stream=%s&type=%s", DEFAULT_SERVER_URL, streamId, CONNECTION_TYPE);
        Log.d(TAG, "Connecting to WebSocket: " + url);

        Request request = new Request.Builder()
                .url(url)
                .build();

        webSocket = client.newWebSocket(request, this);
    }

    public void disconnect() {
        shouldReconnect = false;
        if (webSocket != null) {
            webSocket.close(1000, "Client disconnect");
            webSocket = null;
        }
        isConnected = false;
    }

    public void sendSensorData(SensorData sensorData) {
        if (!isConnected || webSocket == null) {
            Log.w(TAG, "Cannot send data - not connected");
            return;
        }

        try {
            String json = gson.toJson(sensorData);
            boolean sent = webSocket.send(json);
            if (!sent) {
                Log.e(TAG, "Failed to send sensor data");
            } else {
                Log.d(TAG, "Sent sensor data: " + json);
            }
        } catch (Exception e) {
            Log.e(TAG, "Error sending sensor data", e);
        }
    }

    public boolean isConnected() {
        return isConnected;
    }

    // WebSocketListener callbacks
    @Override
    public void onOpen(WebSocket webSocket, Response response) {
        Log.d(TAG, "WebSocket connected");
        isConnected = true;
        reconnectAttempts = 0;
        if (callback != null) {
            callback.onConnected();
        }
    }

    @Override
    public void onMessage(WebSocket webSocket, String text) {
        Log.d(TAG, "Received message: " + text);
        if (callback != null) {
            callback.onMessageReceived(text);
        }
    }

    @Override
    public void onMessage(WebSocket webSocket, ByteString bytes) {
        Log.d(TAG, "Received bytes: " + bytes.hex());
    }

    @Override
    public void onClosing(WebSocket webSocket, int code, String reason) {
        Log.d(TAG, "WebSocket closing: " + code + " " + reason);
        isConnected = false;
    }

    @Override
    public void onClosed(WebSocket webSocket, int code, String reason) {
        Log.d(TAG, "WebSocket closed: " + code + " " + reason);
        isConnected = false;
        this.webSocket = null;
        
        if (callback != null) {
            callback.onDisconnected();
        }
        
        // Attempt reconnection if needed
        if (shouldReconnect && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
            scheduleReconnect();
        }
    }

    @Override
    public void onFailure(WebSocket webSocket, Throwable t, Response response) {
        Log.e(TAG, "WebSocket failure", t);
        isConnected = false;
        this.webSocket = null;
        
        String error = t.getMessage();
        if (response != null) {
            error += " (HTTP " + response.code() + ")";
        }
        
        if (callback != null) {
            callback.onError(error);
        }
        
        // Attempt reconnection if needed
        if (shouldReconnect && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
            scheduleReconnect();
        }
    }

    private void scheduleReconnect() {
        reconnectAttempts++;
        Log.d(TAG, "Scheduling reconnect attempt " + reconnectAttempts + " in " + RECONNECT_DELAY_MS + "ms");
        
        // Use a simple thread for reconnection delay
        new Thread(() -> {
            try {
                Thread.sleep(RECONNECT_DELAY_MS);
                if (shouldReconnect) {
                    Log.d(TAG, "Attempting reconnect...");
                    connect();
                }
            } catch (InterruptedException e) {
                Log.d(TAG, "Reconnect interrupted");
            }
        }).start();
    }
}