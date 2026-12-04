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
import android.app.usage.UsageStatsManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.PowerManager
import android.util.Log
import com.wozway.camera.CameraConnectionOwner
import com.wozway.camera.InstaUsbSession
import com.wozway.media.LiveKitPublisher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.Job
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.first
import org.json.JSONArray
import java.io.File
import org.json.JSONObject

/**
 * The one process-wide owner of the camera. Local UI and remote commands both go through
 * [connectCamera]/[disconnectCamera]; nothing else may create an SDK session.
 *
 * Every operation is a [Command] handled by [handle]; the dashboard (control WebSocket), the local
 * activity and the debug broadcast are all just command sources.
 *
 * Intentional Stop stays stopped. While connection intent is enabled, stable USB can reconnect
 * the configured camera after verified cleanup. Recovery never wakes or starts/adopts capture.
 */
class WozwayService : Service() {
    companion object {
        const val ACTION_START = "com.wozway.app.START"
        const val ACTION_COMMAND = "com.wozway.app.COMMAND"
        const val ACTION_USB_ATTACHED = "com.wozway.app.USB_ATTACHED"
        private const val ACTION_UPDATE_COMPLETE = "com.wozway.app.UPDATE_COMPLETE"
        const val EXTRA_ACTION = "action"
        const val EXTRA_TEXT = "text"
        const val EXTRA_SOURCE = "source"
        private const val CHANNEL = "wozway"
        private const val NOTIFICATION_ID = 1
        private const val TAG = "WozwayService"
        /** Upper bound on any management job holding the lease; an install is the slowest. */
        private const val MANAGEMENT_TIMEOUT_MS = 10 * 60_000L
        private val configurationBoundary = ExclusiveBoundary()
        private val diagnostics = DiagnosticRing()
        @Volatile private var instance: WozwayService? = null

        /** No restart: only a fully released/stopped service may change its immutable configuration. */
        fun configure(context: Context, config: RigConfiguration) {
            config.validate(context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0)
            check(configurationBoundary.enter()) { "Stop service and wait for complete cleanup before saving setup" }
            try {
                check(RecordingJournal(File(context.filesDir, "master-journal")).all().all { it.phase == "finalized" }) { "Reconcile uncertain recording journal before changing setup" }
                Prefs.saveConfiguration(context, config)
                diagnostics.add("configuration_saved")
            } finally { configurationBoundary.leave() }
        }
        fun installResult(attempt: String) { instance?.onInstallResult(attempt) }
        fun reportPendingUpdate() { instance?.reportStoredUpdate() }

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
        private val mutableOperations = MutableStateFlow("{}")
        val cameraOperations: StateFlow<String> = mutableOperations.asStateFlow()
        private val mutableSession = MutableStateFlow(SessionWorkflow.State())
        val session: StateFlow<SessionWorkflow.State> = mutableSession.asStateFlow()
        private val mutableArchiving = MutableStateFlow("")
        /** Phone session log and automatic archive status, for the local screen. */
        val archiving: StateFlow<String> = mutableArchiving.asStateFlow()

        fun start(context: Context) {
            if (instance?.shuttingDown == true || (instance == null && configurationBoundary.isHeld())) return
            context.startForegroundService(Intent(context, WozwayService::class.java).setAction(ACTION_START))
        }

        /** Internal, verified installer callback only; receiver/claim both check durable identity. */
        fun afterVerifiedUpdate(context: Context, nonce: String) {
            context.startForegroundService(Intent(context, WozwayService::class.java).setAction(ACTION_UPDATE_COMPLETE)
                .putExtra("updateNonce", nonce))
        }

        /** Delivers a command through the service, starting it if necessary. */
        fun send(context: Context, command: Command, source: CommandSource) {
            if (instance == null && configurationBoundary.isHeld()) {
                diagnostics.add("discontinuity_start_boundary_held")
                Log.w(TAG, "Command ${command.action} refused: previous cleanup never verified; restart the app process")
                return
            }
            if (instance?.shuttingDown == true) return
            val intent = Intent(context, WozwayService::class.java).setAction(ACTION_COMMAND)
                .putExtra(EXTRA_ACTION, command.action).putExtra(EXTRA_SOURCE, source.name)
            if (command is Command.Speak) intent.putExtra(EXTRA_TEXT, command.text)
            if (command is Command.SetRecordingProfile) intent.putExtra("profile", command.profile.id)
            if (command is Command.SetLiveResolution) intent.putExtra("profile", if (command.full) "full" else "standard")
            if (command is Command.ListCameraFiles) intent.putExtra("offset", command.offset)
            if (command is Command.ListRecordings) intent.putExtra("offset", command.offset)
            if (command is Command.UpdateApp) intent.putExtra("releaseId", command.releaseId)
            if (command is Command.SetVolume) intent.putExtra("percent", command.percent)
            context.startForegroundService(intent)
        }

        fun usbAttached(context: Context) {
            if (instance?.shuttingDown == true || (instance == null && configurationBoundary.isHeld())) return
            if (Prefs.usbAttachSuppressed(context)) return
            context.startForegroundService(Intent(context, WozwayService::class.java).setAction(ACTION_USB_ATTACHED))
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var ownsConfigurationBoundary = false
    private val serviceInstance = java.util.UUID.randomUUID().toString()
    private lateinit var owner: CameraConnectionOwner
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var control: ControlClient? = null
    private lateinit var streaming: Streaming
    private lateinit var operations: CameraOperations
    private lateinit var workflow: SessionWorkflow
    private var sensors: Sensors? = null
    private var speech: Speech? = null
    private val management = ExclusiveBoundary()
    private val diagnosticUpload by lazy { DiagnosticUpload(applicationContext, diagnostics) }
    @Volatile private var releasedIdle = false
    @Volatile private var installing = false
    @Volatile private var installToken: String? = null
    private var managementJob: Job? = null
    @Volatile private var shuttingDown = false
    @Volatile private var disconnecting = false
    private val reconnect = CameraReconnect()
    @Volatile private var reconnectMessage: String? = null

    private val usbPresenceReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            synchronized(this@WozwayService) {
                reconnect.usbChanged()
                if (!shuttingDown && !management.isHeld() && !Prefs.usbAttachSuppressed(this@WozwayService) &&
                    InstaUsbSession.usbPresence(application) == "present" &&
                    owner.state.value.phase in setOf(CameraConnectionOwner.Phase.IDLE, CameraConnectionOwner.Phase.FAILED))
                    acquireWakeLock() // Keep the stability timer running with the screen off.
            }
            diagnostics.add(if (intent.action == android.hardware.usb.UsbManager.ACTION_USB_DEVICE_DETACHED) "usb_detached" else "usb_attached")
            reportState()
        }
    }
    private var observingUsb = false

    override fun onCreate() {
        super.onCreate()
        // First thing: the event ring must outlive this process, or a road failure leaves no record.
        diagnostics.persistTo(java.io.File(filesDir, "diagnostic-ring.log"))
        ownsConfigurationBoundary = configurationBoundary.enter()
        if (!ownsConfigurationBoundary) {
            // A previously queued Android start can arrive after onDestroy but before its
            // asynchronous cleanup joins. Refuse without creating a second owner or crashing.
            startForeground(NOTIFICATION_ID, buildNotification(CameraConnectionOwner.State(CameraConnectionOwner.Phase.IDLE)))
            stopSelf()
            return
        }
        instance = this
        runCatching { ConnectionRelease.write(this, serviceInstance, "running") }
            .onFailure { Log.w(TAG, "Connection lifecycle receipt unavailable") }
        diagnostics.add("service_started")
        // Backfill the ring to the rig server when the link allows; the phone copy stays authoritative.
        scope.launch {
            while (isActive) {
                if (mutableControl.value == ControlClient.State.CONNECTED) runCatching { diagnosticUpload.run() }
                delay(30_000)
            }
        }
        // Any X5: no identity is required to connect. Recordings carry their own camera serial, and
        // Bluetooth wake targets the last camera that connected (the factory reads it on each attempt).
        owner = CameraConnectionOwner(scope, { operations.connectionLost(); InstaUsbSession.createWithWake(application, Prefs.wakeCameraSerial(this)) }, null,
            startupTimeoutMs = 75_000) // 30 s wake/enumeration within a bounded total wake + USB startup.
        streaming = Streaming(scope, owner::connectedSession, PublishCredentialsClient(this)::fetch,
            { LiveKitPublisher(applicationContext, scope, Prefs.audioRoute(this)) }, ::enterMicrophoneForeground,
            // A live-only (demo) session has no SD master to confirm; every other session does.
            recordingFailure = { if (::workflow.isInitialized && workflow.liveOnly) null else operations.recordingFailure() }, monotonicNanos = android.os.SystemClock::elapsedRealtimeNanos,
            publishConfig = { com.wozway.media.PublishConfig.forLiveResolution(Prefs.liveResolutionFull(this)) })
        scope.launch { owner.state.collect {
            if (it.phase == CameraConnectionOwner.Phase.SHUTDOWN) releasedIdle = true
            if (it.phase == CameraConnectionOwner.Phase.CONNECTED) it.camera?.serial?.let { s -> Prefs.setLastCameraSerial(this@WozwayService, s) }
            mutableCamera.value = it; updateNotification(it); reportState()
        } }
        scope.launch { streaming.state.collect {
            val previous = mutableStream.value
            if (it.stream == "error" && previous.stream != "error") diagnostics.add("discontinuity_publication_lost")
            mutableStream.value = it
            // IMU heartbeats must not enqueue redundant native owner/journal operations.
            if (::operations.isInitialized && it.startedAt != previous.startedAt) it.startedAt?.let(operations::linkPublication)
            reportState()
        } }
        operations = CameraOperations(this, scope, owner, { streaming.state.value }, streaming::requireReleased, ::sendToControl, ::unmeteredNetwork)
        workflow = SessionWorkflow(scope,
            { streaming.requireReleased(); enterMicrophoneForeground() }, operations::prepareSession, streaming::start,
            { streaming.stop() }, streaming::stopAndRequireReleased, operations::endSession,
            { streaming.state.value.stream in listOf("starting", "live", "stopping") },
            { streaming.state.value.stream == "error" && runCatching { streaming.requireReleased(); true }.getOrDefault(false) },
            continuityFailure = { if (workflow.liveOnly) operations.cameraLinkFailure() else operations.continuityFailure() },
            prepareLive = operations::prepareLiveOnly)
        scope.launch { workflow.state.collect { mutableSession.value = it; reportState() } }
        operations.start()
        scope.launch { operations.state.collect { mutableOperations.value = it } }
        mutableRunning.value = true
        startControl()
        speech = Speech(this, ::report)
        sensors = Sensors(this, ::report)
        startArchiving()
        startDiscontinuityWatch()
        androidx.core.content.ContextCompat.registerReceiver(this, usbPresenceReceiver, android.content.IntentFilter().apply {
            addAction(android.hardware.usb.UsbManager.ACTION_USB_DEVICE_ATTACHED)
            addAction(android.hardware.usb.UsbManager.ACTION_USB_DEVICE_DETACHED)
        }, androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED)
        observingUsb = true
        startCameraRecovery()
        startResumeAfterRestart()
    }

    /**
     * The previous app process died mid-session, leaving the camera recording with nobody owning it.
     * Once the camera reconnects, take that recording back on the camera's own proof (same camera, still
     * recording, elapsed time matching; see MasterRecordingController.resumeInterrupted) and resume the
     * session the same way the console's Start does: it reuses the owned recording, never starts another.
     * Automatic resumes are rate-limited; past the limit the recording is still taken back, so End works.
     */
    private fun startResumeAfterRestart() = scope.launch {
        while (isActive) {
            delay(1_000)
            val pending = operations.interruptedPending() ?: continue // Journal still loading.
            if (!pending) return@launch
            val camera = owner.state.value
            if (shuttingDown || disconnecting || management.isHeld() || camera.phase != CameraConnectionOwner.Phase.CONNECTED ||
                camera.operation != null || workflow.state.value.phase != "idle") continue
            val resumed = runCatching { operations.resumeInterrupted() }
                .onFailure { Log.w(TAG, "Resume after restart not possible yet: ${it.message}") }.getOrDefault(false)
            if (!resumed) continue // Ruled out (the loop then ends) or not yet provable (retried).
            diagnostics.add("recording_resumed_after_restart")
            if (Prefs.allowAutoResume(this@WozwayService, System.currentTimeMillis())) {
                Log.i(TAG, "Recording taken back after an app restart; resuming the session")
                handle(Command.StartStream, CommandSource.RESTART)
            } else {
                Log.w(TAG, "Recording taken back after an app restart; session not resumed: too many restarts recently")
                diagnostics.add("auto_resume_limited")
            }
            return@launch
        }
    }

    /** One serialized control-only retry loop; USB_ATTACH does not bypass its stability/budget. */
    private fun startCameraRecovery() = scope.launch {
        while (isActive) {
            delay(500)
            // A preview close can fail without a physical unplug. Retire that SDK connection too,
            // but never try to recover a publisher/codec whose independent cleanup is unresolved.
            synchronized(this@WozwayService) {
                if (!shuttingDown && !disconnecting && !management.isHeld() &&
                    owner.state.value.phase == CameraConnectionOwner.Phase.CONNECTED && streaming.needsCameraRelease())
                    owner.stop()
            }
            if (owner.state.value.phase in setOf(CameraConnectionOwner.Phase.IDLE, CameraConnectionOwner.Phase.FAILED))
                streaming.recoverReleasedPreview()
            synchronized(this@WozwayService) {
                val decision = reconnect.tick(android.os.SystemClock.elapsedRealtime(), CameraReconnect.Input(
                    enabled = !Prefs.usbAttachSuppressed(this@WozwayService),
                    blocked = shuttingDown || disconnecting || management.isHeld(),
                    usbPresent = InstaUsbSession.usbPresence(application) == "present",
                    phase = owner.state.value.phase,
                    mediaReleased = runCatching { streaming.requireReleased() }.isSuccess))
                val changed = decision.message != reconnectMessage
                reconnectMessage = decision.message
                if (decision.keepAwake) acquireWakeLock()
                else if (owner.state.value.phase in setOf(CameraConnectionOwner.Phase.IDLE, CameraConnectionOwner.Phase.FAILED) &&
                    runCatching { streaming.requireReleased() }.isSuccess) releaseWakeLock()
                if (decision.connect) {
                    // Unlike explicit Connect, automatic recovery MUST NOT emit a BLE wake.
                    if (owner.start { operations.connectionLost(); InstaUsbSession.create(application) }) {
                        releasedIdle = false
                        acquireWakeLock()
                        diagnostics.add("camera_reconnect_attempt")
                        Log.i(TAG, "Automatic USB reconnect attempt ${decision.attempt}")
                    } else reconnect.rejected()
                }
                if (changed) reportState()
            }
        }
    }

    private fun sendToControl(message: JSONObject) { control?.send(message) }
    /** Sensor samples and speech events: also kept on the phone during an SD recording. */
    private fun report(message: JSONObject) { phoneLogs.record(message, control?.send(message) == true) }

    private val phoneLogs by lazy {
        PhoneSessionLogs(File(filesDir, "session-logs"), header = {
            JSONObject().put("app_version_code", runCatching { packageManager.getPackageInfo(packageName, 0).longVersionCode }.getOrDefault(-1L))
                .put("device", "${Build.MANUFACTURER} ${Build.MODEL}")
                .put("android_sdk", Build.VERSION.SDK_INT).put("time_zone", java.util.TimeZone.getDefault().id)
                .put("stream_path", Prefs.streamPath(this))
        }, elapsedNanos = android.os.SystemClock::elapsedRealtimeNanos)
    }
    private val archiveClient by lazy { archiveUploadClient() }
    private fun archiveUploader(): ArchiveUploader? {
        val origin = Prefs.archiveUrl(this) ?: return null
        val key = Prefs.sharedSecret(this) ?: return null
        return ArchiveUploader(OkHttpArchive(origin, archiveClient), key)
    }
    @Volatile private var phoneLogStatus = ""
    @Volatile private var syncStatus = ""
    private fun publishArchiving() { mutableArchiving.value = listOf(phoneLogStatus, syncStatus).filter { it.isNotEmpty() }.joinToString("\n") }
    private fun unmeteredNetwork(): Boolean {
        val connectivity = getSystemService(ConnectivityManager::class.java)
        val caps = connectivity.getNetworkCapabilities(connectivity.activeNetwork) ?: return false
        // No VALIDATED requirement: a VPN may never report it; a failed upload just backs off.
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    }
    private var autoSyncFailures = 0
    @Volatile private var autoSyncRetryAt = 0L

    /**
     * Phone logs: written every second, uploaded once closed. SD originals: started automatically only
     * when everything is idle on unmetered Wi-Fi; any session request takes precedence.
     */
    private fun startArchiving() {
        scope.launch { operations.ownedRecording.collect { if (it.known) phoneLogs.recordingChanged(it.id) } }
        scope.launch { mutableControl.collect { phoneLogs.note("control_${it.name.lowercase()}") } }
        scope.launch { workflow.state.collect { phoneLogs.note("session_${it.phase}") } }
        scope.launch { while (isActive) { delay(1_000); phoneLogs.flush() } }
        val upload = PhoneLogUpload(phoneLogs) { archiveUploader() }
        scope.launch(Dispatchers.IO) {
            while (isActive) {
                delay(60_000)
                // Never compete with live video for the uplink: logs wait until the session is over.
                if (workflow.state.value.phase == "idle" && streaming.state.value.stream in listOf("idle", "error")) upload.run()
                phoneLogStatus = "Phone log: ${upload.lastError ?: phoneLogs.summary()}"; publishArchiving()
            }
        }
        scope.launch {
            var wasRunning = false
            var lastSessionAt = System.currentTimeMillis() // a fresh service start counts as just after a session
            while (isActive) {
                delay(60_000)
                val now = System.currentTimeMillis()
                if (workflow.state.value.phase != "idle" || operations.ownedRecording.value.id != null) lastSessionAt = now
                val running = operations.syncRunning()
                if (wasRunning && !running) {
                    // An automatic attempt ended: back off after a failure, start over after success.
                    // A pause (Start session) is not a failure; that path already set its own retry time.
                    when (operations.lastIngestPhase()) {
                        "error" -> { autoSyncFailures++; autoSyncRetryAt = maxOf(autoSyncRetryAt, now + AutoSync.retryDelayMs(autoSyncFailures)) }
                        "complete" -> autoSyncFailures = 0
                    }
                }
                val facts = AutoSync.Facts(enabled = Prefs.autoSync(this@WozwayService),
                    rigIdle = !shuttingDown && !disconnecting && !management.isHeld() && workflow.state.value.phase == "idle" &&
                        runCatching { streaming.requireReleased(); true }.getOrDefault(false),
                    cameraIdle = operations.cameraIdleForSync(), pending = operations.autoSyncCandidates(),
                    archiveConfigured = Prefs.archiveUrl(this@WozwayService) != null && Prefs.sharedSecret(this@WozwayService) != null,
                    unmetered = unmeteredNetwork(), charging = getSystemService(BatteryManager::class.java).isCharging,
                    msSinceSession = now - lastSessionAt, now = now, retryAt = autoSyncRetryAt)
                wasRunning = (running && operations.autoSyncRunning) || (AutoSync.shouldStart(facts) && operations.startAutoSync().also {
                    if (it) diagnostics.add("auto_sync_started")
                })
                val pending = operations.pendingSyncCount()
                syncStatus = "SD originals: $pending not yet in R2" + when {
                    pending == 0 -> ""
                    operations.syncRunning() -> if (operations.autoSyncRunning) " · uploading automatically" else " · syncing"
                    facts.pending < pending -> " · ${pending - facts.pending} no longer on the card"
                    else -> " · ${AutoSync.waitingFor(facts)}"
                }
                publishArchiving()
            }
        }
    }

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
        // Activity/permission refresh intents must not recreate ancillary resources during
        // maintenance or final service cleanup (handle() shares this monitor).
        if (management.isHeld() || shuttingDown) return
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
        val key = Prefs.sharedSecret(this) ?: run { Log.w(TAG, "rig key not configured"); return }
        val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return
        val debug = applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0
        if (uri.rawUserInfo != null || uri.host == null || uri.scheme !in (if (debug) listOf("ws", "wss") else listOf("wss"))) return
        val client = ControlClient(scope, url, onCommand = { handle(it, CommandSource.DASHBOARD) }, onConnected = { reportState(); operations.connected(); reportStoredUpdate() }, sharedSecret = key,
            onArchiveConfig = { if (!Prefs.setArchiveUrl(this, it)) Log.w(TAG, "Ignoring invalid archive origin") })
        control = client
        scope.launch { client.state.collect { mutableControl.value = it } }
        client.start()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!ownsConfigurationBoundary) { stopSelf(startId); return START_NOT_STICKY }
        enterForeground()
        when (intent?.action) {
            ACTION_COMMAND -> {
                val source = intent.getStringExtra(EXTRA_SOURCE)?.let { runCatching { CommandSource.valueOf(it) }.getOrNull() } ?: CommandSource.LOCAL_UI
                val command = Command.parse(intent.getStringExtra(EXTRA_ACTION), intent.getStringExtra(EXTRA_TEXT),
                    intent.getStringExtra("profile"), intent.getIntExtra("offset", 0), intent.getStringExtra("releaseId"),
                    if (intent.hasExtra("percent")) intent.getIntExtra("percent", -1) else null)
                if (command == null) Log.w(TAG, "invalid command intent") else handle(command, source)
            }
            ACTION_USB_ATTACHED -> handle(Command.ConnectCamera, CommandSource.USB_ATTACH)
            ACTION_UPDATE_COMPLETE -> resumeAfterUpdate(intent.getStringExtra("updateNonce"))
            else -> {}
        }
        // Sticky: after a process death (a native crash in the media stack, a kill) Android restarts the
        // service with no intent, so no stale command replays. The camera reconnects as usual and
        // [startResumeAfterRestart] takes back a recording that was running, on the camera's proof.
        // An explicit stop (stop_service, End) is never undone: Android restarts only after a death.
        return START_STICKY
    }

    @Synchronized private fun resumeAfterUpdate(nonce: String?) {
        if (nonce == null || shuttingDown || management.isHeld()) return
        val claimed = runCatching { PendingUpdates.claimConnectionResume(this, nonce) }.getOrDefault(false)
        // Claim even when an explicit Stop superseded the old intent. Never replay it later.
        if (PendingUpdatePolicy.canResumeConnection(claimed, !Prefs.usbAttachSuppressed(this),
                InstaUsbSession.usbPresence(application) == "present", owner.state.value.phase == CameraConnectionOwner.Phase.IDLE,
                runCatching { streaming.requireReleased() }.isSuccess, workflow.state.value.phase == "idle"))
            handle(Command.ConnectCamera, CommandSource.UPDATE)
        // Absent camera: no Bluetooth wake. A later physical attach uses the unchanged preference.
    }

    /** The only entry point for operations. Safe to call from any thread; never blocks on camera work. */
    @Synchronized
    fun handle(command: Command, source: CommandSource) {
        Log.i(TAG, "command ${command.action} from $source (camera=${owner.state.value.phase})")
        if (shuttingDown) { Log.w(TAG, "ignored during shutdown"); return }
        if (command == Command.CollectDiagnostics) { collectDiagnostics(); return }
        if (management.isHeld()) { managementResult(command.action, "refused", "management_busy"); return }
        when (command) {
            Command.RebootPhone, is Command.UpdateApp, is Command.SetVolume -> manage(command)
            Command.ConnectCamera -> {
                if (source in listOf(CommandSource.USB_ATTACH, CommandSource.UPDATE) && Prefs.usbAttachSuppressed(this)) return
                // The loop observes attach even if it precedes completion of old native cleanup.
                if (source == CommandSource.USB_ATTACH) {
                    if (owner.state.value.phase in setOf(CameraConnectionOwner.Phase.IDLE, CameraConnectionOwner.Phase.FAILED)) acquireWakeLock()
                    reportState(); return
                }
                if (runCatching { streaming.requireReleased() }.isFailure) {
                    operations.reject("Media cleanup unresolved; wait for camera recovery before Connect")
                    return
                }
                releasedIdle = false
                val accepted = !disconnecting && if (source == CommandSource.UPDATE)
                    owner.start { operations.connectionLost(); InstaUsbSession.create(application) } else owner.start()
                if (accepted) {
                    reconnect.reset(); reconnectMessage = null
                    if (source != CommandSource.UPDATE) Prefs.suppressUsbAttach(this, false)
                    acquireWakeLock()
                } else Log.w(TAG, "connect not accepted: ${owner.state.value.phase}")
            }
            Command.DisconnectCamera -> {
                Prefs.suppressUsbAttach(this, true)
                reconnect.reset(); reconnectMessage = null
                if (disconnecting) return
                disconnecting = true
                streaming.stop()
                scope.launch {
                    var idleProof = false
                    try {
                        if (workflow.state.value.phase == "idle" && operations.managementJournalSafe()) {
                            streaming.requireReleased()
                            operations.requireManagementIdle()
                            idleProof = true
                        }
                    } catch (_: Exception) { /* disconnect remains allowed, but never grants idle proof */ }
                    releasedIdle = false
                    workflow.cancelAndJoin(); streaming.stopAndJoin(); owner.stop()
                    val terminal = owner.state.first { it.phase !in listOf(CameraConnectionOwner.Phase.STOPPING, CameraConnectionOwner.Phase.CONNECTED, CameraConnectionOwner.Phase.CONNECTING, CameraConnectionOwner.Phase.WAKING) }
                    releasedIdle = idleProof && terminal.phase == CameraConnectionOwner.Phase.IDLE
                    disconnecting = false
                }
            }
            Command.StartStream, Command.StartLiveOnly -> if (!disconnecting) {
                val liveOnly = command == Command.StartLiveOnly
                when (AutoSync.startDecision(owner.state.value.operation, operations.autoSyncRunning)) {
                    AutoSync.StartDecision.REFUSE_MANUAL_SYNC -> operations.reject("Pause sync before starting a session")
                    AutoSync.StartDecision.START -> if (!workflow.start(liveOnly)) operations.reject("Session already starting, ending or publishing")
                    AutoSync.StartDecision.PAUSE_AUTO_SYNC_FIRST -> {
                        // A background upload never blocks a session: pause it (progress is kept in R2), then start.
                        operations.cancelSync(); diagnostics.add("auto_sync_yielded")
                        autoSyncRetryAt = System.currentTimeMillis() + 30 * 60_000L
                        scope.launch {
                            val cleared = withTimeoutOrNull(20_000) { owner.state.first { it.operation != "sync_recordings" } } != null
                            if (!cleared) operations.reject("Automatic sync did not pause in time; try Start again")
                            else if (!workflow.start(liveOnly)) operations.reject("Session already starting, ending or publishing")
                        }
                    }
                }
            }
            Command.StopStream -> if (!disconnecting) workflow.end()
            is Command.SetLiveResolution -> { Prefs.setLiveResolutionFull(this, command.full); operations.connected(); reportState() }
            is Command.Speak -> speech?.speak(command.text)
            Command.ShutdownCamera -> {
                Prefs.suppressUsbAttach(this, true)
                reconnect.reset(); reconnectMessage = null
                if (disconnecting || !owner.shutdown { streaming.stopAndRequireReleased() }) {
                    Log.w(TAG, "shutdown not accepted: ${owner.state.value.phase}")
                }
                reportState()
            }
            Command.StopService -> { streaming.stop(); shutdown() }
            else -> if (!disconnecting) {
                if (command == Command.SyncRecordings && workflow.state.value.phase in listOf("starting", "ending")) operations.reject("Wait for session transition before syncing")
                else operations.handle(command)
            }
        }
    }

    private fun managementResult(action: String, status: String, code: String) {
        diagnostics.add("management_$status")
        sendToControl(JSONObject().put("type", "management_result").put("action", action)
            .put("status", status).put("code", code))
    }

    private fun requireManagementIdle() {
        streaming.requireReleased()
        ManagementPolicy.requireIdle(true, workflow.state.value.phase == "idle", owner.state.value.operation, operations.managementJournalSafe())
        check(!disconnecting && !shuttingDown) { "Cleanup in progress" }
    }

    private suspend fun proveCameraIdle() {
        if (owner.state.value.phase == CameraConnectionOwner.Phase.CONNECTED) operations.requireManagementIdle()
        else ManagementPolicy.requireCameraIdle(false, false, releasedIdle && owner.state.value.phase in
            listOf(CameraConnectionOwner.Phase.IDLE, CameraConnectionOwner.Phase.SHUTDOWN))
    }

    /** No workflow End/SD stop here. Keep authenticated control alive for bounded results. */
    private fun maintenance() = PhoneMaintenance(::requireManagementIdle, ::proveCameraIdle,
        streaming::stopAndRequireReleased, releaseCamera = {
            if (owner.state.value.phase == CameraConnectionOwner.Phase.CONNECTED) {
                releasedIdle = false
                // The management reservation already refuses attach/commands. Do not persist an
                // operator Disconnect as a side effect of a temporary update/reboot release.
                owner.stop()
                val terminal = withTimeout(30_000) { owner.state.first { it.phase != CameraConnectionOwner.Phase.STOPPING } }
                check(terminal.phase == CameraConnectionOwner.Phase.IDLE) { "Camera cleanup failed" }
                releasedIdle = true
            } else {
                // A physical disconnect between the proof and release is not an idle release.
                proveCameraIdle()
            }
        }, releaseAncillary = {
            speech?.shutdown(); speech = null
            sensors?.stop(); sensors = null
            mutableGps.value = "off"
            releaseWakeLock()
        })

    /** Observes only initialized machines; started after they exist, never from onCreate. */
    private fun startDiscontinuityWatch() {
        // Name the gaps the rig discovers rather than transitions through, so an operator can see
        // why state jumped: an unclean previous run, a camera that vanished, capture it cannot own.
        scope.launch {
            var lastCamera = owner.state.value.phase
            var sawUnowned = false
            var lastProtection: String? = null
            var lastThermal: String? = null
            while (isActive) {
                delay(2_000)
                // A protection the system quietly removed reads as a rig fault unless it is named.
                val thermal = operations.cameraThermalState()
                if (thermal != lastThermal) {
                    if (thermal != null && thermal.uppercase() in HOT_CAMERA) {
                        Log.w(TAG, "Camera thermal state: $thermal")
                        diagnostics.add("discontinuity_camera_hot")
                    }
                    lastThermal = thermal
                }
                val missing = protections().warnings().firstOrNull()
                if (missing != lastProtection) {
                    if (missing != null) { Log.w(TAG, "Protection missing: $missing"); diagnostics.add("discontinuity_protection_missing") }
                    lastProtection = missing
                }
                val camera = owner.state.value.phase
                if (lastCamera == CameraConnectionOwner.Phase.CONNECTED && camera != CameraConnectionOwner.Phase.CONNECTED &&
                    camera != CameraConnectionOwner.Phase.SHUTTING_DOWN) diagnostics.add("discontinuity_camera_lost")
                lastCamera = camera
                val journal = journalSummary()
                val unowned = journal.optString("captureState") == "RECORDING" && !journal.optBoolean("owned")
                if (unowned && !sawUnowned) diagnostics.add("discontinuity_capture_unowned")

                sawUnowned = unowned
            }
        }
        scope.launch {
            delay(8_000)
            if (journalSummary().optInt("unfinalized") > 0 || journalSummary().optInt("uncertain") > 0)
                diagnostics.add("discontinuity_unclean_restart")
        }
    }

    /** Bounded, identifier-free view of the journal: counts and ownership. */
    private fun journalSummary(): JSONObject {
        val state = runCatching { JSONObject(operations.state.value) }.getOrNull() ?: return JSONObject().put("available", false)
        val phases = runCatching {
            val array = state.optJSONArray("recordings") ?: org.json.JSONArray()
            (0 until array.length()).map { array.getJSONObject(it).optString("phase") }
        }.getOrDefault(emptyList())
        return JSONObject().put("available", true)
            .put("records", state.optInt("recordTotal"))
            .put("owned", state.opt("ownedId") != null && state.opt("ownedId") != JSONObject.NULL)
            .put("uncertain", phases.count { it == "uncertain" })
            .put("unfinalized", phases.count { it in listOf("preparing", "recording", "stopping") })
            .put("pendingSync", state.optInt("pendingSync"))
            .put("captureState", runCatching { state.getJSONObject("health").optString("capture") }.getOrDefault("unknown"))
    }

    /** Read-only snapshot: never reserves the mutation/installer boundary. */
    private fun collectDiagnostics() = scope.launch {
        try {
            val info = JSONObject().put("versionCode", packageManager.getPackageInfo(packageName, 0).longVersionCode)
                .put("cameraPhase", owner.state.value.phase.name).put("mediaPhase", streaming.state.value.stream)
                .put("cameraUsb", InstaUsbSession.usbPresence(application)).put("cameraAutoConnect", !Prefs.usbAttachSuppressed(this@WozwayService))
                .put("sessionPhase", workflow.state.value.phase).put("deviceOwner", DeviceAdmin.isDeviceOwner(this@WozwayService))
                .put("micRoute", streaming.state.value.micRoute?.takeIf { it in listOf("phone", "bluetooth", "wired") } ?: "unknown")
                .put("configuredAudioRoute", Prefs.audioRoute(this@WozwayService).takeIf { it in listOf("auto", "phone", "bluetooth") } ?: "auto")
                .put("configurationBoundaryHeld", configurationBoundary.isHeld())
                .put("diagnosticStorageError", diagnostics.persistenceError ?: JSONObject.NULL)
                .put("diagnosticBacklog", pendingDiagnostics(diagnostics.snapshot(), diagnosticUpload.acked).size)
                .put("diagnosticUploadError", diagnosticUpload.lastError ?: JSONObject.NULL)
                .put("protections", protections().let { p ->
                    JSONObject().put("wakeLock", p.wakeLockHeld).put("wifiLock", p.wifiLockHeld)
                        .put("onWifi", p.onWifi).put("batteryOptimizationExempt", p.batteryOptimizationExempt)
                        .put("backgroundDataRestricted", p.backgroundDataRestricted)
                        .put("standbyBucket", p.standbyBucket).put("thermal", p.thermal)
                        .put("warnings", JSONArray(p.warnings().take(6)))
                })
                .put("cameraError", owner.state.value.error?.take(200) ?: JSONObject.NULL)
                .put("mediaError", streaming.state.value.error?.take(200) ?: JSONObject.NULL)
                .put("sessionError", workflow.state.value.error?.take(200) ?: JSONObject.NULL)
                .put("journal", journalSummary())
                // Bounded, observation-only evidence; this does not identify a wire layout.
                .put("cameraUp", cameraUpJson(streaming.state.value.cameraUp))
                .put("frameShape", streaming.state.value.frameShape?.let { s ->
                    JSONObject().put("type", s.type.name).put("samples", s.samples)
                        .put("sizes", JSONArray(s.sizes.take(16))).put("firstBytesHex", s.firstBytesHex)
                } ?: JSONObject.NULL)
                .put("events", JSONArray(diagnostics.snapshot().map { JSONObject().put("at", it.at).put("event", it.event) }))
            val message = JSONObject().put("type", "diagnostics").put("diagnostics", info)
            check(message.toString().toByteArray(Charsets.UTF_8).size <= 64 * 1024)
            check(control?.send(message) == true) { "Authenticated control unavailable" }
            managementResult(Command.CollectDiagnostics.action, "completed", "diagnostics_sent")
        } catch (_: Exception) {
            managementResult(Command.CollectDiagnostics.action, "failed", "diagnostics_unavailable")
        }
    }

    private fun manage(command: Command) {
        if (!management.enter()) {
            Log.w(TAG, "Management busy; refused ${command.action}")
            diagnostics.add("management_refused")
            managementResult(command.action, "refused", "management_busy")
            return
        }
        managementJob = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            var staged: AppUpdater.Staged? = null
            // Installs legitimately take a while; nothing legitimately takes longer than this.
            val watchdog = launch { delay(MANAGEMENT_TIMEOUT_MS); Log.w(TAG, "Management timed out: ${command.action}"); managementJob?.cancel() }
            try {
                check(DeviceAdmin.isDeviceOwner(this@WozwayService)) { "Device owner required" }
                if (command is Command.SetVolume) {
                    require(command.percent in 0..100)
                    val audio = getSystemService(android.media.AudioManager::class.java)
                    check(!audio.isVolumeFixed) { "Volume fixed" }
                    val max = audio.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC)
                    val min = audio.getStreamMinVolume(android.media.AudioManager.STREAM_MUSIC)
                    audio.setStreamVolume(android.media.AudioManager.STREAM_MUSIC, (max * command.percent / 100).coerceIn(min, max), 0)
                    managementResult(command.action, "completed", "media_volume_set")
                } else {
                    val safety = maintenance()
                    safety.prepare()
                    managementResult(command.action, "accepted", "idle_verified")
                    val updater = AppUpdater(this@WozwayService)
                    if (command is Command.UpdateApp) staged = updater.stage(command.releaseId)
                    safety.release()
                    when (command) {
                        Command.RebootPhone -> {
                            managementResult(command.action, "accepted", "reboot_requested")
                            getSystemService(android.app.admin.DevicePolicyManager::class.java).reboot(android.content.ComponentName(this@WozwayService, DeviceAdmin::class.java))
                            // Keep the reservation if the platform returns before reboot.
                            installing = true
                        }
                        is Command.UpdateApp -> {
                            installing = true
                            val token = java.util.UUID.randomUUID().toString().also { installToken = it }
                            withContext(Dispatchers.IO) { updater.install(checkNotNull(staged), token) }
                            managementResult(command.action, "accepted", "install_committed")
                        }
                        else -> error("Invalid management operation")
                    }
                }
            } catch (_: Exception) {
                installing = false
                managementResult(command.action, "refused", "safety_or_operation_failed")
            } finally {
                watchdog.cancel()
                staged?.file?.delete()
                if (!installing) { installToken = null; management.leave() }
                else watchManagementConfirmation(command)
            }
        }.also { it.start() }
    }

    private var confirmationWatch: Job? = null
    /** A submitted platform operation can outlive its coroutine. Never silently retain its lease. */
    private fun watchManagementConfirmation(command: Command) {
        confirmationWatch?.cancel()
        confirmationWatch = scope.launch {
            delay(MANAGEMENT_TIMEOUT_MS)
            val token = installToken
            if (command is Command.UpdateApp && token != null) onInstallResult(token)
            else if (installing) managementResult(command.action, "failed", "reboot_confirmation_unresolved")
        }
    }

    private fun onInstallResult(attempt: String) {
        if (attempt != installToken) { reportStoredUpdate(); return }
        val committing = managementJob
        scope.launch {
            // A fast installer callback must not unlock commands while commit/finally is still
            // running, nor may an old callback release a later maintenance reservation.
            committing?.join()
            synchronized(this@WozwayService) {
                if (!installing || attempt != installToken) return@synchronized
                // Installer STATUS_SUCCESS alone is not proof across package/process replacement.
                // The durable intent and current PackageManager identity determine the report.
                val pending = runCatching { PendingUpdates.load(this@WozwayService) }.getOrNull()
                val outcome = runCatching { pending?.let { p -> PendingUpdatePolicy.outcome(p,
                    PendingUpdates.installed(this@WozwayService),
                    packageManager.packageInstaller.getSessionInfo(p.sessionId) != null, System.currentTimeMillis()) } }.getOrNull()
                reportStoredUpdate()
                if (outcome?.status !in listOf("completed", "failed")) {
                    managementResult("update_app", "failed", "install_confirmation_unresolved")
                    return@synchronized // An uncertain platform commit is not permission to mutate the rig.
                }
                confirmationWatch?.cancel(); confirmationWatch = null
                installing = false; installToken = null
                management.leave()
                if (!shuttingDown) {
                    if (speech == null) speech = Speech(this@WozwayService, ::report)
                    if (sensors == null) sensors = Sensors(this@WozwayService, ::report)
                    enterForeground()
                }
            }
        }
    }

    private fun reportStoredUpdate() {
        scope.launch {
            if (control?.state?.value != ControlClient.State.CONNECTED) return@launch
            runCatching { PendingUpdates.reserveReport(this@WozwayService)?.let { sendToControl(PendingUpdates.message(it)) } }
        }
    }

    private fun cameraUpJson(report: com.wozway.camera.CameraLevelEstimator.Report?): Any = report?.let { r ->
        JSONObject().put("profile", r.profile).put("status", r.status)
            .put("up", r.up?.let { JSONArray(listOf(it.x,it.y,it.z)) } ?: JSONObject.NULL)
            .put("cameraTimeMs", r.cameraTimeMs ?: JSONObject.NULL)
            .put("alignmentTimeMs", r.alignmentTimeMs ?: JSONObject.NULL)
    } ?: JSONObject.NULL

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
            .put("session", mutableSession.value.phase)
            .put("cameraUsb", InstaUsbSession.usbPresence(application))
            .put("cameraPhase", camera.phase.name)
            .put("cameraAutoConnect", !Prefs.usbAttachSuppressed(this))
        if (::workflow.isInitialized && workflow.liveOnly) message.put("liveOnly", true) // Demo session: no SD recording.
        if (::operations.isInitialized) JSONObject(operations.state.value).optString("ownedId").takeIf { it.isNotBlank() && it != "null" }?.let { message.put("masterRecordingId", it) }
        if (battery in 0..100) message.put("phoneBattery", battery)
        stream.startedAt?.let { message.put("streamStartTime", it) }
        stream.firstFrameCameraMs?.let { message.put("cameraTimestampMs", it) }
        stream.videoTrackId?.let { message.put("videoTrackId", it) }
        message.put("cameraUp", cameraUpJson(stream.cameraUp))
        stream.micRoute?.let { message.put("micRoute", it) }
        // Bounded, and only what a projection needs: no identifiers, no free-form camera text.
        stream.calibration?.let { c ->
            message.put("calibration", JSONObject()
                .put("offsetV1", c.offsetV1?.takeIf { it.length <= 400 } ?: JSONObject.NULL)
                .put("offsetV2", c.offsetV2?.takeIf { it.length <= 400 } ?: JSONObject.NULL)
                .put("offsetV3", c.offsetV3?.takeIf { it.length <= 400 } ?: JSONObject.NULL)
                .put("offsetV6", c.offsetV6?.takeIf { it.length <= 400 } ?: JSONObject.NULL)
                .put("state", c.state).put("detectedType", c.detectedType)
                .put("srcWidth", c.srcWidth).put("srcHeight", c.srcHeight)
                .put("dstWidth", c.dstWidth).put("dstHeight", c.dstHeight)
                .put("cropOffsetX", c.cropOffsetX).put("cropOffsetY", c.cropOffsetY)
                .put("stabOffset", c.stabOffset?.takeIf { it.length <= 400 } ?: JSONObject.NULL)
                .put("previewWidth", c.previewWidth).put("previewHeight", c.previewHeight).put("previewFps", c.previewFps))
        }
        (reconnectMessage ?: camera.error ?: mutableSession.value.error ?: stream.error)?.let { error ->
            // A dead publication with a hot camera is a cause, not a coincidence: say both.
            val thermal = if (::operations.isInitialized) operations.thermalNote() else null
            message.put("error", if (thermal != null && stream.stream == "error") "$error · $thermal" else error)
        }
        client.send(message)
    }

    /** Stop the connection and service (not camera power); nothing may restart it implicitly. */
    private fun shutdown() {
        Prefs.suppressUsbAttach(this, true)
        reconnect.reset(); reconnectMessage = null
        shuttingDown = true
        streaming.stop()
        scope.launch {
            workflow.cancelAndJoin()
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
        if (!ownsConfigurationBoundary) { scope.cancel(); super.onDestroy(); return }
        mutableRunning.value = false
        if (observingUsb) { unregisterReceiver(usbPresenceReceiver); observingUsb = false }
        diagnostics.add("service_stopped")
        if (instance === this) instance = null
        sensors?.stop(); sensors = null
        speech?.shutdown(); speech = null
        phoneLogs.close() // the part stays open/; the next service run closes or continues the recording
        control?.stop(); control = null
        mutableControl.value = ControlClient.State.STOPPED
        streaming.stop()
        // Cancellation runs both owners' NonCancellable cleanup, including media startup failure.
        scope.cancel()
        // onDestroy is not a cleanup barrier. Keep setup locked until non-cancellable SDK/media
        // cleanup has joined; failed cleanup deliberately retains the lock until process restart.
        CoroutineScope(Dispatchers.Default).launch {
            scope.coroutineContext[Job]?.join()
            // Owner destruction may have superseded an earlier preview-close timeout.
            streaming.recoverReleasedPreview()
            File(cacheDir, "staged-update.apk").delete()
            val released = ConnectionRelease.confirmed(owner.state.value.phase.name, runCatching { streaming.requireReleased() }.isSuccess)
            runCatching { ConnectionRelease.write(this@WozwayService, serviceInstance, if (released) "released" else "unconfirmed") }
                .onFailure { Log.w(TAG, "Connection lifecycle receipt unavailable") }
            if (released) configurationBoundary.leave()
        }
        releaseWakeLock()
        mutableCamera.value = CameraConnectionOwner.State(CameraConnectionOwner.Phase.IDLE)
        mutableStream.value = Streaming.State("idle")
        mutableOperations.value = "{}"
        mutableSession.value = SessionWorkflow.State()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld != true) {
            val pm = getSystemService(PowerManager::class.java)
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wozway:camera").apply { acquire() }
        }
        acquireWifiLock()
    }

    private val HOT_CAMERA = setOf("ALERT", "HIGH", "HIGH_SHUTDOWN")

    /** What the system is currently doing to us, asked fresh rather than remembered. */
    private fun protections(): RuntimeProtections {
        val wifi = getSystemService(WifiManager::class.java)
        val power = getSystemService(PowerManager::class.java)
        val connectivity = getSystemService(ConnectivityManager::class.java)
        val onWifi = runCatching {
            connectivity?.getNetworkCapabilities(connectivity.activeNetwork)
                ?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
        }.getOrDefault(false)
        return RuntimeProtections(
            wakeLockHeld = wakeLock?.isHeld == true,
            wifiLockHeld = wifiLock?.isHeld == true,
            onWifi = onWifi,
            batteryOptimizationExempt = runCatching { power?.isIgnoringBatteryOptimizations(packageName) == true }.getOrDefault(false),
            backgroundDataRestricted = runCatching {
                connectivity?.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED
            }.getOrDefault(false),
            standbyBucket = runCatching {
                RuntimeProtections.bucketName(getSystemService(UsageStatsManager::class.java).appStandbyBucket)
            }.getOrDefault("UNKNOWN"),
            thermal = runCatching { RuntimeProtections.thermalName(power?.currentThermalStatus ?: -1) }.getOrDefault("UNKNOWN"),
            working = owner.state.value.phase == CameraConnectionOwner.Phase.CONNECTED || workflow.state.value.phase == "active",
        )
    }

    /** Keeps the radio out of power save while publishing; cellular sessions simply see no Wi-Fi. */
    private fun acquireWifiLock() {
        if (wifiLock?.isHeld == true) return
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) WifiManager.WIFI_MODE_FULL_LOW_LATENCY
        else @Suppress("DEPRECATION") WifiManager.WIFI_MODE_FULL_HIGH_PERF
        wifiLock = runCatching {
            getSystemService(WifiManager::class.java)?.createWifiLock(mode, "wozway:stream")?.apply { acquire() }
        }.getOrNull()
    }

    private fun releaseWakeLock() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        wifiLock?.let { if (it.isHeld) it.release() }
        wifiLock = null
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
