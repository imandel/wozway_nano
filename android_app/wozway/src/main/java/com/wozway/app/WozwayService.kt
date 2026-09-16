package com.wozway.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.BatteryManager
import android.os.PowerManager
import android.util.Log
import com.wozway.camera.CameraConnectionOwner
import com.wozway.camera.InstaUsbSession
import com.wozway.media.LiveKitPublisher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * The one process-wide owner of the camera. Local UI and remote commands both go through
 * [connectCamera]/[disconnectCamera]; nothing else may create an SDK session.
 *
 * Every operation is a [Command] handled by [handle]; the dashboard (control WebSocket), the local
 * activity and the debug broadcast are all just command sources.
 *
 * Intentional Stop stays stopped: there is no implicit reconnect here. A USB attach of the
 * configured camera re-enters through [ACTION_USB_ATTACHED] only, which is an explicit event.
 */
class WozwayService : Service() {
    companion object {
        const val ACTION_START = "com.wozway.app.START"
        const val ACTION_COMMAND = "com.wozway.app.COMMAND"
        const val ACTION_USB_ATTACHED = "com.wozway.app.USB_ATTACHED"
        const val EXTRA_ACTION = "action"
        const val EXTRA_TEXT = "text"
        const val EXTRA_SOURCE = "source"
        private const val CHANNEL = "wozway"
        private const val NOTIFICATION_ID = 1
        private const val TAG = "WozwayService"

        private val mutableCamera = MutableStateFlow(CameraConnectionOwner.State(CameraConnectionOwner.Phase.IDLE))
        /** Latest camera owner state; IDLE when the service is not running. */
        val camera: StateFlow<CameraConnectionOwner.State> = mutableCamera.asStateFlow()
        private val mutableRunning = MutableStateFlow(false)
        val running: StateFlow<Boolean> = mutableRunning.asStateFlow()
        private val mutableControl = MutableStateFlow(ControlClient.State.STOPPED)
        val control: StateFlow<ControlClient.State> = mutableControl.asStateFlow()
        private val mutableStream = MutableStateFlow(Streaming.State("idle"))
        val stream: StateFlow<Streaming.State> = mutableStream.asStateFlow()
        private val mutableGps = MutableStateFlow("off")
        /** "off" (no permission), "pending" (needs a foreground/eligible start), or "on". */
        val gps: StateFlow<String> = mutableGps.asStateFlow()

        fun start(context: Context) {
            context.startForegroundService(Intent(context, WozwayService::class.java).setAction(ACTION_START))
        }

        /** Delivers a command through the service, starting it if necessary. */
        fun send(context: Context, command: Command, source: CommandSource) {
            val intent = Intent(context, WozwayService::class.java).setAction(ACTION_COMMAND)
                .putExtra(EXTRA_ACTION, command.action).putExtra(EXTRA_SOURCE, source.name)
            if (command is Command.Speak) intent.putExtra(EXTRA_TEXT, command.text)
            context.startForegroundService(intent)
        }

        fun usbAttached(context: Context) {
            if (Prefs.usbAttachSuppressed(context)) return
            context.startForegroundService(Intent(context, WozwayService::class.java).setAction(ACTION_USB_ATTACHED))
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var owner: CameraConnectionOwner
    private var wakeLock: PowerManager.WakeLock? = null
    private var control: ControlClient? = null
    private lateinit var streaming: Streaming
    private var sensors: Sensors? = null
    private var speech: Speech? = null
    @Volatile private var shuttingDown = false
    @Volatile private var disconnecting = false

    override fun onCreate() {
        super.onCreate()
        val serial = Prefs.expectedCameraSerial(this)
        owner = CameraConnectionOwner(scope, { InstaUsbSession.createWithWake(application, serial) }, serial,
            startupTimeoutMs = 75_000) // 30 s wake/enumeration within a bounded total wake + USB startup.
        streaming = Streaming(scope, owner::connectedSession, PublishCredentialsClient(this)::fetch,
            { LiveKitPublisher(applicationContext, scope) }, ::enterMicrophoneForeground)
        scope.launch { owner.state.collect { mutableCamera.value = it; updateNotification(it); reportState() } }
        scope.launch { streaming.state.collect { mutableStream.value = it; reportState() } }
        mutableRunning.value = true
        startControl()
        speech = Speech(this, ::sendToControl)
        sensors = Sensors(this, ::sendToControl)
    }

    private fun sendToControl(message: JSONObject) { control?.send(message) }

    private var locationForeground = false
    private var microphoneForeground = false

    /**
     * Microphone capture from a foreground service needs the microphone type, which is also
     * gated by the while-in-use rule; as device owner the app is exempt. Audio is required:
     * if permission/FGS access is unavailable, reject startup rather than publish silent video.
     */
    @Synchronized
    private fun enterMicrophoneForeground() {
        check(checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED) { "Microphone permission required" }
        check(!getSystemService(android.media.AudioManager::class.java).isMicrophoneMute) { "Phone microphone is muted" }
        if (microphoneForeground) return
        var types = ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
        if (Build.VERSION.SDK_INT >= 30) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        if (locationForeground) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
        startForeground(NOTIFICATION_ID, buildNotification(owner.state.value), types)
        microphoneForeground = true
    }

    /**
     * Android 14+: the location service type may only be started while the app is in an eligible
     * state (visible activity, device owner, ...). A background start (boot, USB attach, remote
     * command) falls back to connectedDevice only and GPS stays pending until an eligible start
     * upgrades the service. IMU does not depend on the service type.
     */
    @Synchronized
    private fun enterForeground() {
        val notification = buildNotification(owner.state.value)
        val baseTypes = ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or
            (if (microphoneForeground && Build.VERSION.SDK_INT >= 30) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
        val wantLocation = sensors?.locationEnabled == true
        if (wantLocation && !locationForeground) {
            try {
                startForeground(NOTIFICATION_ID, notification, baseTypes or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
                locationForeground = true
            } catch (e: SecurityException) {
                Log.w(TAG, "location foreground type not permitted from this state; GPS pending")
                startForeground(NOTIFICATION_ID, notification, baseTypes)
            }
        } else if (!locationForeground) {
            startForeground(NOTIFICATION_ID, notification, baseTypes)
        }
        val gps = locationForeground || sensors?.backgroundLocation == true
        sensors?.let { it.start(location = gps) }
        mutableGps.value = when { !wantLocation -> "off"; gps -> "on"; else -> "pending" }
    }

    private fun startControl() {
        val url = Prefs.controlUrl(this) ?: run { Log.w(TAG, "control URL not configured"); return }
        val client = ControlClient(scope, url, onCommand = { handle(it, CommandSource.DASHBOARD) }, onConnected = { reportState() }, sharedSecret = Prefs.sharedSecret(this))
        control = client
        scope.launch { client.state.collect { mutableControl.value = it } }
        client.start()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        enterForeground()
        when (intent?.action) {
            ACTION_COMMAND -> {
                val source = intent.getStringExtra(EXTRA_SOURCE)?.let { runCatching { CommandSource.valueOf(it) }.getOrNull() } ?: CommandSource.LOCAL_UI
                val command = Command.parse(intent.getStringExtra(EXTRA_ACTION), intent.getStringExtra(EXTRA_TEXT))
                if (command == null) Log.w(TAG, "invalid command intent") else handle(command, source)
            }
            ACTION_USB_ATTACHED -> handle(Command.ConnectCamera, CommandSource.USB_ATTACH)
            else -> {}
        }
        // Not sticky: after a process death the user or a USB attach decides, not a stale intent.
        return START_NOT_STICKY
    }

    /** The only entry point for operations. Safe to call from any thread; never blocks on camera work. */
    @Synchronized
    fun handle(command: Command, source: CommandSource) {
        Log.i(TAG, "command ${command.action} from $source (camera=${owner.state.value.phase})")
        if (shuttingDown) { Log.w(TAG, "ignored during shutdown"); return }
        when (command) {
            Command.ConnectCamera -> {
                if (source == CommandSource.USB_ATTACH && Prefs.usbAttachSuppressed(this)) return
                if (!disconnecting && owner.start()) {
                    if (source != CommandSource.USB_ATTACH) Prefs.suppressUsbAttach(this, false)
                    acquireWakeLock()
                } else Log.w(TAG, "connect not accepted: ${owner.state.value.phase}")
            }
            Command.DisconnectCamera -> {
                Prefs.suppressUsbAttach(this, true)
                if (disconnecting) return
                disconnecting = true
                streaming.stop()
                scope.launch { streaming.stopAndJoin(); owner.stop(); disconnecting = false }
            }
            Command.StartStream -> if (!disconnecting) streaming.start()
            Command.StopStream -> streaming.stop()
            is Command.Speak -> speech?.speak(command.text)
            Command.ShutdownCamera -> {
                Prefs.suppressUsbAttach(this, true)
                if (disconnecting || !owner.shutdown { streaming.stopAndRequireReleased() }) {
                    Log.w(TAG, "shutdown not accepted: ${owner.state.value.phase}")
                }
                reportState()
            }
            Command.StopService -> { streaming.stop(); shutdown() }
        }
    }

    private fun reportState() {
        val client = control ?: return
        val camera = owner.state.value
        val cameraState = when (camera.phase) {
            CameraConnectionOwner.Phase.CONNECTED -> "connected"
            CameraConnectionOwner.Phase.CONNECTING -> "connecting"
            CameraConnectionOwner.Phase.WAKING -> "waking_up"
            CameraConnectionOwner.Phase.SHUTTING_DOWN -> "shutting_down"
            CameraConnectionOwner.Phase.SHUTDOWN -> "shutdown"
            CameraConnectionOwner.Phase.STOPPING, CameraConnectionOwner.Phase.IDLE,
            CameraConnectionOwner.Phase.FAILED, CameraConnectionOwner.Phase.RELEASE_FAILED -> "disconnected"
        }
        val battery = getSystemService(BatteryManager::class.java).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val stream = streaming.state.value
        val message = JSONObject().put("type", "device_state").put("camera", cameraState).put("stream", stream.stream)
            .put("timestamp", System.currentTimeMillis())
        if (battery in 0..100) message.put("phoneBattery", battery)
        stream.startedAt?.let { message.put("streamStartTime", it) }
        stream.firstFrameCameraMs?.let { message.put("cameraTimestampMs", it) }
        stream.micRoute?.let { message.put("micRoute", it) }
        (camera.error ?: stream.error)?.let { message.put("error", it) }
        client.send(message)
    }

    /** Stop the connection and service (not camera power); nothing may restart it implicitly. */
    private fun shutdown() {
        Prefs.suppressUsbAttach(this, true)
        shuttingDown = true
        streaming.stop()
        scope.launch {
            streaming.stopAndJoin()
            owner.stop()
            owner.state.collect { state ->
                if (state.phase !in setOf(CameraConnectionOwner.Phase.STOPPING, CameraConnectionOwner.Phase.CONNECTED, CameraConnectionOwner.Phase.CONNECTING, CameraConnectionOwner.Phase.WAKING, CameraConnectionOwner.Phase.SHUTTING_DOWN)) {
                    stopSelf()
                    return@collect
                }
            }
        }
    }

    override fun onDestroy() {
        mutableRunning.value = false
        sensors?.stop(); sensors = null
        speech?.shutdown(); speech = null
        control?.stop(); control = null
        mutableControl.value = ControlClient.State.STOPPED
        streaming.stop()
        // Cancellation runs both owners' NonCancellable cleanup, including media startup failure.
        scope.cancel()
        releaseWakeLock()
        mutableCamera.value = CameraConnectionOwner.State(CameraConnectionOwner.Phase.IDLE)
        mutableStream.value = Streaming.State("idle")
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(PowerManager::class.java)
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wozway:camera").apply { acquire() }
    }

    private fun releaseWakeLock() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
    }

    private fun updateNotification(state: CameraConnectionOwner.State) {
        if (state.phase in setOf(CameraConnectionOwner.Phase.IDLE, CameraConnectionOwner.Phase.FAILED, CameraConnectionOwner.Phase.SHUTDOWN)) releaseWakeLock()
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification(state))
    }

    private fun buildNotification(state: CameraConnectionOwner.State): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL) == null) {
            manager.createNotificationChannel(NotificationChannel(CHANNEL, "WozWay", NotificationManager.IMPORTANCE_LOW))
        }
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val text = when (state.phase) {
            CameraConnectionOwner.Phase.CONNECTED -> "Camera ${state.camera?.serial ?: ""} connected"
            CameraConnectionOwner.Phase.CONNECTING -> "Connecting camera…"
            CameraConnectionOwner.Phase.WAKING -> "Waking camera over Bluetooth…"
            CameraConnectionOwner.Phase.SHUTTING_DOWN -> "Shutting down camera…"
            CameraConnectionOwner.Phase.SHUTDOWN -> "Camera shutdown; USB offline"
            CameraConnectionOwner.Phase.STOPPING -> "Stopping camera…"
            CameraConnectionOwner.Phase.FAILED -> "Camera failed: ${state.error}"
            CameraConnectionOwner.Phase.RELEASE_FAILED -> "Camera release failed; restart app"
            CameraConnectionOwner.Phase.IDLE -> "Camera idle"
        }
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setContentTitle("WozWay")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
    }
}
