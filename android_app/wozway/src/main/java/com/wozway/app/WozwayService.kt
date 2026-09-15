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
import android.os.PowerManager
import android.util.Log
import com.wozway.camera.CameraConnectionOwner
import com.wozway.camera.InstaUsbSession
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * The one process-wide owner of the camera. Local UI and remote commands both go through
 * [connectCamera]/[disconnectCamera]; nothing else may create an SDK session.
 *
 * Intentional Stop stays stopped: there is no implicit reconnect here. A USB attach of the
 * configured camera re-enters through [ACTION_USB_ATTACHED] only, which is an explicit event.
 */
class WozwayService : Service() {
    companion object {
        const val ACTION_START = "com.wozway.app.START"
        const val ACTION_CONNECT_CAMERA = "com.wozway.app.CONNECT_CAMERA"
        const val ACTION_DISCONNECT_CAMERA = "com.wozway.app.DISCONNECT_CAMERA"
        const val ACTION_USB_ATTACHED = "com.wozway.app.USB_ATTACHED"
        const val ACTION_SHUTDOWN = "com.wozway.app.SHUTDOWN"
        private const val CHANNEL = "wozway"
        private const val NOTIFICATION_ID = 1
        private const val TAG = "WozwayService"

        private val mutableCamera = MutableStateFlow(CameraConnectionOwner.State(CameraConnectionOwner.Phase.IDLE))
        /** Latest camera owner state; IDLE when the service is not running. */
        val camera: StateFlow<CameraConnectionOwner.State> = mutableCamera.asStateFlow()
        private val mutableRunning = MutableStateFlow(false)
        val running: StateFlow<Boolean> = mutableRunning.asStateFlow()

        fun send(context: Context, action: String) {
            val intent = Intent(context, WozwayService::class.java).setAction(action)
            context.startForegroundService(intent)
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var owner: CameraConnectionOwner
    private var wakeLock: PowerManager.WakeLock? = null
    private var shuttingDown = false

    override fun onCreate() {
        super.onCreate()
        owner = CameraConnectionOwner(scope, { InstaUsbSession.create(application) }, Prefs.expectedCameraSerial(this))
        scope.launch { owner.state.collect { mutableCamera.value = it; updateNotification(it) } }
        mutableRunning.value = true
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(NOTIFICATION_ID, buildNotification(owner.state.value), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        when (intent?.action) {
            ACTION_CONNECT_CAMERA, ACTION_USB_ATTACHED -> connectCamera(source = intent.action!!)
            ACTION_DISCONNECT_CAMERA -> disconnectCamera()
            ACTION_SHUTDOWN -> shutdown()
            else -> {}
        }
        // Not sticky: after a process death the user or a USB attach decides, not a stale intent.
        return START_NOT_STICKY
    }

    fun connectCamera(source: String) {
        if (shuttingDown) { Log.w(TAG, "Ignoring connect during shutdown"); return }
        val accepted = owner.start()
        Log.i(TAG, "connect requested by $source: accepted=$accepted phase=${owner.state.value.phase}")
        if (accepted) acquireWakeLock()
    }

    fun disconnectCamera() {
        val interrupted = owner.stop()
        Log.i(TAG, "disconnect requested: interrupted=$interrupted")
    }

    /** Intentional shutdown: stop the camera and the service; nothing may restart it implicitly. */
    private fun shutdown() {
        shuttingDown = true
        owner.stop()
        scope.launch {
            owner.state.collect { state ->
                if (state.phase != CameraConnectionOwner.Phase.STOPPING && state.phase != CameraConnectionOwner.Phase.CONNECTED && state.phase != CameraConnectionOwner.Phase.CONNECTING) {
                    stopSelf()
                    return@collect
                }
            }
        }
    }

    override fun onDestroy() {
        mutableRunning.value = false
        // Cancelling the scope releases the camera through the owner's NonCancellable cleanup.
        scope.cancel()
        releaseWakeLock()
        mutableCamera.value = CameraConnectionOwner.State(CameraConnectionOwner.Phase.IDLE)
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
        if (state.phase == CameraConnectionOwner.Phase.IDLE || state.phase == CameraConnectionOwner.Phase.FAILED) releaseWakeLock()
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
