package com.arashivision.sdk.demo.wizard

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.BatteryManager
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import com.arashivision.sdk.demo.R
import com.arashivision.sdk.demo.ext.instaCameraManager
import com.arashivision.sdk.demo.pref.Pref
import com.arashivision.sdk.demo.ui.capture.CaptureActivity
import com.arashivision.sdk.demo.ui.connect.CameraConnector
import com.arashivision.sdk.demo.ui.main.MainActivity
import com.arashivision.sdkcamera.camera.InstaCameraManager
import com.arashivision.sdkcamera.camera.callback.ICameraChangedCallback
import com.elvishew.xlog.Logger
import com.elvishew.xlog.XLog
import com.google.android.gms.location.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.collectLatest
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.Locale
import android.media.AudioManager
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager

/**
 * Foreground service that maintains connection to the Wizard server
 * and handles remote commands for camera control.
 */
class WizardService : Service(), ICameraChangedCallback {

    private val logger: Logger = XLog.tag("WizardService").build()

    private val mainHandler = Handler(Looper.getMainLooper())
    private val serviceScope = CoroutineScope(Dispatchers.Main + SupervisorJob())

    private var wizardClient: WizardClient? = null
    private var cameraConnector: CameraConnector? = null
    private var fusedLocationClient: FusedLocationProviderClient? = null
    private var locationCallback: LocationCallback? = null

    // IMU
    private var sensorManager: SensorManager? = null
    private var imuListener: SensorEventListener? = null
    private val lastAccel = FloatArray(3)
    private val lastGyro = FloatArray(3)
    private val lastMag = FloatArray(3)
    private var hasAccel = false
    private var hasGyro = false
    private var hasMag = false

    // State tracking
    private var currentCameraState = "disconnected"
    private var currentStreamState = "idle"
    private var streamStartTime: Long? = null
    private var cameraBattery: Int? = null
    private var isLiveStreaming = false
    private var streamStartTimeoutJob: Job? = null




    // Battery monitoring
    private var batteryReceiver: BroadcastReceiver? = null
    private var phoneBattery: Int = 100
    // TTS
    private var tts: TextToSpeech? = null
    private var ttsReady = false

    companion object {
        private const val CHANNEL_ID = "WIZARD_SERVICE_CHANNEL"
        private const val NOTIFICATION_ID = 2001

        private const val ACTION_START = "com.arashivision.sdk.demo.wizard.START"
        private const val ACTION_STOP = "com.arashivision.sdk.demo.wizard.STOP"

        @Volatile
        var isWizardDisconnecting = false
        fun start(context: Context) {
            val intent = Intent(context, WizardService::class.java).apply {
                action = ACTION_START
            }
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            val intent = Intent(context, WizardService::class.java).apply {
                action = ACTION_STOP
            }
            context.startService(intent)
        }
    }

    override fun onCreate() {
        super.onCreate()
        logger.d("WizardService onCreate")

        createNotificationChannel()
        startForeground(NOTIFICATION_ID, buildNotification("Initializing..."))

        // Register for camera callbacks
        instaCameraManager.registerCameraChangedCallback(this)

        // Initialize camera connector
        cameraConnector = CameraConnector(this, instaCameraManager) { state ->
            logger.d("CameraConnector state: $state")
            currentCameraState = when (state) {
                CameraConnector.ConnectionState.IDLE -> "disconnected"
                CameraConnector.ConnectionState.WAKING_UP -> "waking_up"
                CameraConnector.ConnectionState.CONNECTING -> "connecting"
                CameraConnector.ConnectionState.CONNECTED -> "connected"
                CameraConnector.ConnectionState.FAILED -> "disconnected"
            }
            sendCurrentState()
        }

        // Setup location
        setupLocationUpdates()

        // Setup imu
        setupImuUpdates()

        // Setup battery monitoring
        setupBatteryMonitoring()

        // Initialize TTS engine
        tts = TextToSpeech(this) { status ->
            if (status == TextToSpeech.SUCCESS) {
                val result = tts?.setLanguage(Locale.US)
                ttsReady = result != TextToSpeech.LANG_MISSING_DATA
                        && result != TextToSpeech.LANG_NOT_SUPPORTED
                if (ttsReady) {
                    logger.d("TTS initialized successfully")
                } else {
                    logger.e("TTS language not supported: $result")
                }
            } else {
                logger.e("TTS initialization failed: $status")
            }
        }

        // Connect to wizard server
        connectToServer()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                logger.d("Received stop action")
                stopSelf()
            }
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        super.onDestroy()
        logger.d("WizardService onDestroy")
        StreamProtection.release()

        // Cleanup
        instaCameraManager.unregisterCameraChangedCallback(this)
        cameraConnector?.destroy()
        cameraConnector = null
        stopLocationUpdates()
        stopBatteryMonitoring()
        stopImuUpdates()

        tts?.stop()
        tts?.shutdown()
        tts = null

        wizardClient?.destroy()
        wizardClient = null

        serviceScope.cancel()
    }

    // =========================================================================
    // Notification
    // =========================================================================

    private fun createNotificationChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Wizard Service",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Remote control service"
            enableLights(false)
            enableVibration(false)
        }

        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(status: String): android.app.Notification {
        val intent = Intent(this, MainActivity::class.java)
        val pendingIntent = PendingIntent.getActivity(
            this, 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle("Wizard Remote")
            .setContentText(status)
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()
    }

    private fun updateNotification(status: String) {
        val manager = getSystemService(NotificationManager::class.java)
        manager.notify(NOTIFICATION_ID, buildNotification(status))
    }

    // =========================================================================
    // WebSocket Connection
    // =========================================================================

    private fun connectToServer() {
        val serverUrl = Pref.getWizardServerUrl()
        val streamPath = Pref.getWizardStreamPath()

        if (serverUrl.isBlank()) {
            logger.e("Wizard server URL not configured")
            updateNotification("Server URL not set")
            return
        }

        logger.d("Connecting to server: $serverUrl, stream: $streamPath")

        wizardClient = WizardClient(serverUrl, streamPath).also { client ->
            // Observe connection state
            serviceScope.launch {
                client.connectionState.collectLatest { state ->
                    logger.d("Connection state: $state")
                    when (state) {
                        WizardClient.ConnectionState.CONNECTED -> {
                            updateNotification("Connected")
                            sendCurrentState()
                        }
                        WizardClient.ConnectionState.CONNECTING -> {
                            updateNotification("Connecting...")
                        }
                        WizardClient.ConnectionState.DISCONNECTED -> {
                            updateNotification("Disconnected")
                        }
                    }
                }
            }

            // Observe commands
            serviceScope.launch {
                client.commands.collectLatest { command ->
                    handleCommand(command)
                }
            }

            client.connect()
        }

        // Observe stream state events from CaptureActivity
        serviceScope.launch {
            WizardEvents.streamState.collectLatest { state ->
                logger.d("Stream state event: $state")
                when (state) {
                    is WizardEvents.StreamState.Starting -> {
                        currentStreamState = "starting"
                        // Acquire locks when stream is starting
                        StreamProtection.acquire(this@WizardService)
                    }
                    is WizardEvents.StreamState.Live -> {
                        streamStartTimeoutJob?.cancel()
                        isLiveStreaming = true
                        currentStreamState = "live"
                        streamStartTime = System.currentTimeMillis()
                        updateNotification("Streaming live")
                    }
                    is WizardEvents.StreamState.Stopping -> {
                        currentStreamState = "stopping"
                    }
                    is WizardEvents.StreamState.Idle -> {
                        isLiveStreaming = false
                        currentStreamState = "idle"
                        streamStartTime = null
                        updateNotification("Stream stopped")
                        // Release locks when stream stops
                        StreamProtection.release()
                    }
                    is WizardEvents.StreamState.Error -> {
                        streamStartTimeoutJob?.cancel()
                        isLiveStreaming = false
                        currentStreamState = "error"
                        streamStartTime = null
                        updateNotification("Stream error")
                        // Release locks on error too
                        StreamProtection.release()
                    }
                }
                sendCurrentState()
            }
        }
    }

    private fun handleCommand(command: WizardClient.Command) {
        logger.d("Handling command: $command")

        when (command) {
            is WizardClient.Command.ConnectCamera -> {
                connectCamera()
            }
            is WizardClient.Command.DisconnectCamera -> {
                disconnectCamera()
            }
            is WizardClient.Command.StartStream -> {
                startStream()
            }
            is WizardClient.Command.StopStream -> {
                stopStream()
            }
            is WizardClient.Command.ShutdownCamera -> {
                shutdownCamera()
            }
            is WizardClient.Command.Speak -> {
                // TTS not implemented yet
                speak(command.text)
            }
        }
    }

    // =========================================================================
    // Camera Control
    // =========================================================================

    private fun connectCamera() {
        logger.d("Connecting camera via USB")
        cameraConnector?.connect()
    }

    private fun disconnectCamera() {
        logger.d("Disconnecting camera")
        isWizardDisconnecting = true
        // Cancel any in-progress connection
        cameraConnector?.cancel()

        // Cancel any stream start timeout
        streamStartTimeoutJob?.cancel()

        // Close CaptureActivity first (this stops the stream and preview cleanly)
        logger.d("Sending CloseCaptureActivity command")
        WizardEvents.emitCommand(WizardEvents.Command.CloseCaptureActivity)

        // Stop stream if running
        if (isLiveStreaming) {
            instaCameraManager.stopLive()
        }

        // Reset stream state unconditionally
        isLiveStreaming = false
        currentStreamState = "idle"
        streamStartTime = null
        StreamProtection.release()
        sendCurrentState()

        // Close preview if still open
        if (instaCameraManager.previewStatus != InstaCameraManager.PREVIEW_STATUS_IDLE) {
            instaCameraManager.closePreviewStream()
        }

        // Small delay to let CaptureActivity close before disconnecting camera
        // This prevents ConnectViewModel from seeing an "unexpected" disconnect
        mainHandler.postDelayed({
            instaCameraManager.closeCamera()
            mainHandler.postDelayed({ isWizardDisconnecting = false }, 1000)
        }, 300)
    }

    private fun startStream() {

        logger.d("Starting live stream")

        if (instaCameraManager.cameraConnectedType == InstaCameraManager.CONNECT_TYPE_NONE) {

            logger.e("Cannot start stream: camera not connected")

            currentStreamState = "error"

            sendCurrentState()

            return

        }

        if (isLiveStreaming) {

            logger.d("Already streaming, ignoring start command")

            return

        }

        // Don't re-enter if already starting

        if (currentStreamState == "starting") {

            logger.d("Already starting stream, ignoring")

            return

        }


        // Cancel any existing timeout
        streamStartTimeoutJob?.cancel()

        currentStreamState = "starting"
        sendCurrentState()

        // Start a timeout - if we don't go live within 30s, transition to error
        streamStartTimeoutJob = serviceScope.launch {
            delay(30_000)
            if (currentStreamState == "starting") {
                logger.e("Stream start timed out after 30s")
                currentStreamState = "error"
                sendCurrentState()
                StreamProtection.release()
            }
        }

        // Check if preview is already open (CaptureActivity is showing)
        val previewStatus = instaCameraManager.previewStatus
        logger.d("Preview status: $previewStatus")

        if (previewStatus == InstaCameraManager.PREVIEW_STATUS_OPENED) {
            logger.d("Preview is open, sending StartStream command")
            WizardEvents.emitCommand(WizardEvents.Command.StartStream)
        } else {
            logger.d("Preview not open, launching CaptureActivity with auto_start_stream")
            launchCaptureActivity(autoStartStream = true)
        }
    }

    private fun stopStream() {
        logger.d("Stopping live stream")

        currentStreamState = "stopping"
        sendCurrentState()

        // Try to tell CaptureActivity first
        logger.d("Sending StopStream command to CaptureActivity")
        WizardEvents.emitCommand(WizardEvents.Command.StopStream)

        // Also stop directly via SDK in case CaptureActivity can't receive
        // (e.g. screen is off and lifecycleScope is paused)
        mainHandler.postDelayed({
            if (isLiveStreaming) {
                logger.d("Stopping live stream directly via SDK (CaptureActivity may be paused)")
                instaCameraManager.stopLive()
                isLiveStreaming = false
                currentStreamState = "idle"
                streamStartTime = null
                StreamProtection.release()
                sendCurrentState()
            }
        }, 1000) // Give CaptureActivity 1s to handle it, then force stop
    }

    private fun shutdownCamera() {
        logger.d("=== SHUTDOWN CAMERA: Starting clean shutdown ===")

        // Cancel any in-progress connection
        cameraConnector?.cancel()

        // Step 1: Stop live stream if running
        if (isLiveStreaming) {
            logger.d("SHUTDOWN: Stopping live stream first")
            instaCameraManager.stopLive()
            isLiveStreaming = false
        }

        // Step 2: Close preview stream if open
        if (instaCameraManager.previewStatus != InstaCameraManager.PREVIEW_STATUS_IDLE) {
            logger.d("SHUTDOWN: Closing preview stream")
            instaCameraManager.closePreviewStream()
        }

        // Step 3: Mark state as shutting down
        currentCameraState = "shutting_down"
        currentStreamState = "idle"
        sendCurrentState()

        // Step 4: Give streams time to close, then shutdown
        mainHandler.postDelayed({
            logger.d("SHUTDOWN: Calling shutdownCamera()")
            instaCameraManager.shutdownCamera()

            // Note: onCameraStatusChanged will fire when camera disconnects
            // We'll update state there
        }, 500)  // Small delay to let streams close cleanly
    }

    // =========================================================================
    // Text-to-Speech
    // =========================================================================
    private fun speak(text: String) {
        if (!ttsReady || tts == null) {
            logger.e("TTS not ready, cannot speak: $text")
            wizardClient?.sendSpeechEvent("error", text)
            return
        }
        logger.d("Speaking: $text")
        val utteranceId = "wizard_${System.currentTimeMillis()}"
        tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String?) {
                logger.d("TTS onStart: $text")
                wizardClient?.sendSpeechEvent("started", text)
            }
            override fun onDone(id: String?) {
                logger.d("TTS onDone: $text")
                wizardClient?.sendSpeechEvent("done", text)
            }
            @Deprecated("Deprecated in API")
            override fun onError(id: String?) {
                logger.e("TTS onError: $text")
                wizardClient?.sendSpeechEvent("error", text)
            }
            override fun onError(id: String?, errorCode: Int) {
                logger.e("TTS onError($errorCode): $text")
                wizardClient?.sendSpeechEvent("error", text)
            }
        })
        tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId)
    }

    // =========================================================================
    // Camera Callbacks
    // =========================================================================

    override fun onCameraStatusChanged(enabled: Boolean, connectType: Int) {
        logger.d("onCameraStatusChanged: enabled=$enabled, connectType=$connectType")

        if (enabled) {
            currentCameraState = "connected"
            setPhoneVolume(0.8f)
        } else {
            // Camera disconnected - check if it was a shutdown
            if (currentCameraState == "shutting_down") {
                logger.d("Camera shutdown complete")
                currentCameraState = "shutdown"
            } else {
                currentCameraState = "disconnected"
            }
        }
        sendCurrentState()
    }

    private fun setPhoneVolume(minFraction: Float) {
        try {
            val audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            val maxVolume = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
            val currentVolume = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC)
            val minVolume = (maxVolume * minFraction).toInt().coerceIn(0, maxVolume)
            if (currentVolume < minVolume) {
                audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, minVolume, 0)
                logger.d("Raised media volume to ${(minFraction * 100).toInt()}% ($minVolume/$maxVolume), was $currentVolume")
            } else {
                logger.d("Media volume already at $currentVolume/$maxVolume, no change needed")
            }
        } catch (e: Exception) {
            logger.e("Failed to set volume: ${e.message}")
        }
    }

    private fun launchCaptureActivity(autoStartStream: Boolean = false) {
        logger.d("Launching CaptureActivity (autoStartStream=$autoStartStream)")

        // Try accessibility service first (works from background)
        if (WizardAccessibilityService.requestLaunchCapture(this, autoStartStream)) {
            logger.d("Launch requested via accessibility service")
            return
        }

        // Fallback: try direct launch (may not work from background on Android 10+)
        logger.d("Accessibility service not available, trying direct launch")
        val intent = Intent(this, CaptureActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("auto_start_stream", autoStartStream)
        }
        startActivity(intent)
    }

    override fun onCameraConnectError(errorCode: Int) {
        logger.e("Camera connect error: $errorCode")
        currentCameraState = "disconnected"
        sendCurrentState()
    }

    override fun onCameraBatteryUpdate(batteryLevel: Int, isCharging: Boolean) {
        cameraBattery = batteryLevel
        sendCurrentState()
    }

    override fun onCameraSDCardStateChanged(enabled: Boolean) {}
    override fun onCameraStorageChanged(freeSpace: Long, totalSpace: Long) {}
    override fun onCameraBatteryLow() {}

    // =========================================================================
    // State Reporting
    // =========================================================================

    private fun sendCurrentState() {
        wizardClient?.sendDeviceState(
            cameraState = currentCameraState,
            streamState = currentStreamState,
            streamStartTime = streamStartTime,
            cameraBattery = cameraBattery,
            phoneBattery = phoneBattery
        )
    }

    // =========================================================================
    // Location Updates
    // =========================================================================

    private fun setupLocationUpdates() {
        if (ActivityCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
            != PackageManager.PERMISSION_GRANTED) {
            logger.w("Location permission not granted")
            return
        }

        fusedLocationClient = LocationServices.getFusedLocationProviderClient(this)

        val locationRequest = LocationRequest.Builder(
            Priority.PRIORITY_HIGH_ACCURACY,
            1000L // 1 second interval
        ).apply {
            setMinUpdateIntervalMillis(500L)
            setWaitForAccurateLocation(false)
        }.build()

        locationCallback = object : LocationCallback() {
            override fun onLocationResult(result: LocationResult) {
                result.lastLocation?.let { location ->
                    wizardClient?.sendSensorUpdate(
                        lat = location.latitude,
                        lng = location.longitude,
                        speed = if (location.hasSpeed()) location.speed else null,
                        bearing = if (location.hasBearing()) location.bearing else null,
                        altitude = if (location.hasAltitude()) location.altitude else null,
                        accuracy = if (location.hasAccuracy()) location.accuracy else null
                    )
                }
            }
        }

        try {
            fusedLocationClient?.requestLocationUpdates(
                locationRequest,
                locationCallback!!,
                Looper.getMainLooper()
            )
            logger.d("Location updates started")
        } catch (e: SecurityException) {
            logger.e("Location permission error: ${e.message}")
        }
    }

    private fun stopLocationUpdates() {
        locationCallback?.let {
            fusedLocationClient?.removeLocationUpdates(it)
        }
        locationCallback = null
        fusedLocationClient = null
    }

    // =========================================================================
// IMU Sensor Updates
// =========================================================================

    private fun setupImuUpdates() {
        sensorManager = getSystemService(Context.SENSOR_SERVICE) as SensorManager

        imuListener = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) {
                when (event.sensor.type) {
                    Sensor.TYPE_ACCELEROMETER -> {
                        System.arraycopy(event.values, 0, lastAccel, 0, 3)
                        hasAccel = true
                    }
                    Sensor.TYPE_GYROSCOPE -> {
                        System.arraycopy(event.values, 0, lastGyro, 0, 3)
                        hasGyro = true
                    }
                    Sensor.TYPE_MAGNETIC_FIELD -> {
                        System.arraycopy(event.values, 0, lastMag, 0, 3)
                        hasMag = true
                    }
                }

                // Send when we have at least accel + gyro
                if (hasAccel && hasGyro) {
                    wizardClient?.sendSensorUpdate(
                        accel = lastAccel.copyOf(),
                        gyro = lastGyro.copyOf(),
                        mag = if (hasMag) lastMag.copyOf() else null
                    )
                }
            }

            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}
        }

        val accelSensor = sensorManager?.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
        val gyroSensor = sensorManager?.getDefaultSensor(Sensor.TYPE_GYROSCOPE)
        val magSensor = sensorManager?.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD)

        // SENSOR_DELAY_GAME = ~50Hz. Good balance of resolution vs overhead.
        accelSensor?.let {
            sensorManager?.registerListener(imuListener, it, SensorManager.SENSOR_DELAY_GAME)
            logger.d("Accelerometer registered")
        } ?: logger.w("No accelerometer available")

        gyroSensor?.let {
            sensorManager?.registerListener(imuListener, it, SensorManager.SENSOR_DELAY_GAME)
            logger.d("Gyroscope registered")
        } ?: logger.w("No gyroscope available")

        magSensor?.let {
            sensorManager?.registerListener(imuListener, it, SensorManager.SENSOR_DELAY_GAME)
            logger.d("Magnetometer registered")
        } ?: logger.w("No magnetometer available")
    }

    private fun stopImuUpdates() {
        imuListener?.let {
            sensorManager?.unregisterListener(it)
        }
        imuListener = null
        sensorManager = null
        hasAccel = false
        hasGyro = false
        hasMag = false
    }

    // =========================================================================
    // Battery Monitoring
    // =========================================================================

    private fun setupBatteryMonitoring() {
        batteryReceiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
                if (level >= 0 && scale > 0) {
                    phoneBattery = (level * 100) / scale
                }
            }
        }

        registerReceiver(batteryReceiver, IntentFilter(Intent.ACTION_BATTERY_CHANGED))

        // Get initial battery level
        val batteryIntent = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        batteryIntent?.let {
            val level = it.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = it.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
            if (level >= 0 && scale > 0) {
                phoneBattery = (level * 100) / scale
            }
        }
    }

    private fun stopBatteryMonitoring() {
        batteryReceiver?.let {
            try {
                unregisterReceiver(it)
            } catch (e: Exception) {
                // Already unregistered
            }
        }
        batteryReceiver = null
    }
}