package com.wozway.camera

import com.arashivision.sdk.camera.api.CameraDevice
import com.arashivision.sdk.camera.api.param.listener.CaptureStatusListener
import com.arashivision.sdk.camera.api.param.listener.TemperatureListener
import com.arashivision.sdk.camera.core.model.FunctionMode
import com.arashivision.sdk.camera.core.model.capture.CameraCaptureStatus
import com.arashivision.sdk.camera.core.model.file.MediaFileType
import com.arashivision.sdk.camera.core.model.notify.TempState
import com.arashivision.sdk.camera.core.model.option.SensorMode
import com.arashivision.sdk.camera.core.model.option.StorageData
import com.arashivision.sdk.camera.core.model.photography.RecordResolution
import com.arashivision.sdk.camera.core.model.photography.Exposure
import com.arashivision.sdk.camera.core.model.photography.VideoGammaMode
import com.arashivision.sdk.camera.core.model.photography.PanoExposureMode
import com.arashivision.sdk.camera.api.param.CameraParam
import insta360.messages.CameraCaptureState
import insta360.messages.CaptureStateSubmode
import kotlinx.coroutines.*
import java.net.URI
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/** All calls are serialized by CameraConnectionOwner; capture callbacks only update continuity. */
internal class InstaCameraControls(private val device: CameraDevice, private val previewOpen: () -> Boolean,
    private val released: () -> Boolean) : CameraControls {
    private val connection = UUID.randomUUID().toString()
    private val generation = AtomicLong()
    override val captureGeneration: Long get() = generation.get()
    @Volatile private var temperature: String? = null
    @Volatile private var temperatureAt: Long? = null
    @Volatile private var working: CompletableDeferred<Unit>? = null
    @Volatile private var finished: CompletableDeferred<Unit>? = null
    private val temperatureListener = object : TemperatureListener {
        override fun onTemperatureUpdate(state: TempState) {
            temperature = state.name; temperatureAt = System.currentTimeMillis()
        }
    }
    private val captureListener = object : CaptureStatusListener {
        override fun onCaptureStarting(functionMode: FunctionMode) { generation.incrementAndGet() }
        override fun onCaptureWorking(functionMode: FunctionMode) {
            generation.incrementAndGet()
            if (functionMode == FunctionMode.VIDEO_NORMAL) working?.complete(Unit)
        }
        override fun onCaptureStopping(functionMode: FunctionMode) { generation.incrementAndGet() }
        override fun onCaptureFinish(functionMode: FunctionMode, filePaths: List<String>) {
            generation.incrementAndGet(); finished?.complete(Unit)
        }
        override fun onCaptureError(functionMode: FunctionMode, throwable: Throwable) {
            generation.incrementAndGet(); working?.completeExceptionally(throwable); finished?.completeExceptionally(throwable)
        }
        override fun onCaptureTimeChanged(functionMode: FunctionMode, captureTime: Long) {}
        override fun onCaptureCountChanged(functionMode: FunctionMode, captureCount: Int) {}
        /**
         * Sub-status moves within one capture (buffering, file auto-split on long records). It is
         * not a new capture, and counting it as one revoked ownership of a healthy recording.
         */
        override fun onCaptureSubStatusChanged(functionMode: FunctionMode, subStatus: CameraCaptureStatus.SubStatus) {}
    }
    init { device.capture.registerCaptureStatusListener(captureListener); device.system.registerTemperatureListener(temperatureListener) }
    fun close() {
        device.capture.unregisterCaptureStatusListener(captureListener)
        device.system.unregisterTemperatureListener(temperatureListener)
    }

    private suspend fun raw(): insta360.messages.CameraCaptureStatus {
        check(!released()) { "Camera session released" }
        val transport = SdkCaptureTransport.contextFrom(device).transport
        return ShutdownCaptureGuard.fetch(transport.events, transport::fetchCaptureState)
    }
    override suspend fun health(): CameraHealth = withTimeout(10_000) {
        check(!released())
        val serial = device.system.fetchSerialNumber().getOrThrow()
        val battery = device.system.fetchBatteryData().getOrNull()
        val storage = device.system.fetchStorageDataList().getOrNull()?.firstOrNull {
            it.fileLocation == StorageData.FileLocation.SD || it.fileLocation == StorageData.FileLocation.CAMERA
        }
        val resolution = device.capture.videoResolution.fetchValue().getOrNull()
        val normal = device.capture.functionMode.fetchValue().getOrNull() == FunctionMode.VIDEO_NORMAL &&
            device.capture.lensType.fetchValue().getOrNull() == SensorMode.ALL
        val remaining = device.capture.fetchRemaining(FunctionMode.VIDEO_NORMAL).getOrNull()?.takeIf { it >= 0 }
        val status = raw()
        val state = when {
            status.unknownFields.size > 0 -> CaptureState.UNKNOWN
            status.capture_submode in listOf(CaptureStateSubmode.get_capture_state_submod_record_save,
                CaptureStateSubmode.get_capture_state_submod_photo_save) -> CaptureState.SAVING
            status.state == CameraCaptureState.NOT_CAPTURE && status.capture_submode == CaptureStateSubmode.get_capture_state_submod_null -> CaptureState.IDLE
            status.state == CameraCaptureState.NORMAL_CAPTURE && status.capture_submode in listOf(
                CaptureStateSubmode.get_capture_state_submod_null, CaptureStateSubmode.get_capture_state_submod_running) -> CaptureState.RECORDING
            else -> CaptureState.BUSY
        }
        CameraHealth(serial, device.system.getFirmwareRevision().getOrNull(), connection, state, generation.get(),
            status.capture_time.toLong(), System.currentTimeMillis(), battery?.let { InstaUsbSession.verifiedBatteryPercent(it.level, it.scale) },
            battery?.isCharging, storage?.state?.name, storage?.free, temperature,
            if (normal) RecordingProfile.entries.firstOrNull { it.width == resolution?.width && it.height == resolution.height && it.fps == resolution.fps } else null,
            remaining, temperatureAt)
    }
    override suspend fun calibration(): CameraCalibration = withTimeout(15_000) {
        check(!released())
        CameraCalibration(
            mediaOffset = device.system.fetchMediaOffset().getOrNull(),
            mediaOffsetV2 = device.system.fetchMediaOffsetV2().getOrNull(),
            mediaOffsetV3 = device.system.fetchMediaOffsetV3().getOrNull(),
            mediaOffsetV6 = device.system.fetchMediaOffsetV6().getOrNull(),
            originOffset = device.system.fetchOriginOffset().getOrNull(),
            originOffsetV2 = device.system.fetchOriginOffsetV2().getOrNull(),
            originOffsetV3 = device.system.fetchOriginOffsetV3().getOrNull(),
            rollingShutterMs = device.system.fetchRollingShutterTime().getOrNull())
    }

    override suspend fun clock(): ClockAnchor {
        check(!released())
        val before = System.currentTimeMillis()
        val cameraMediaTime = device.system.fetchMediaTime().getOrThrow()
        return ClockAnchor(before, System.currentTimeMillis(), cameraMediaTime)
    }
    /** Camera path -> the exact SDK entry it came from; deletion only ever sends SDK entries back. */
    private suspend fun entries(): Map<String, String> {
        check(!released())
        val all = linkedMapOf<String, String>(); var offset = 0; var expectedTotal: Int? = null
        while (true) {
            val (page, total) = device.file.listMediaFiles(MediaFileType.VIDEO, offset, 200, false).getOrThrow()
            check(total in 0..10_000 && page.size <= 200) { "Camera inventory exceeds bounds; refusing a truncated baseline" }
            check(expectedTotal == null || expectedTotal == total) { "Camera inventory changed during pagination; retry" }
            expectedTotal = total
            check(page.none { it.isBlank() }) { "Invalid camera file entry" }
            page.forEach { all[sourcePath(it)] = it }
            offset += page.size
            check(all.size == offset && offset <= total) { "Duplicate/inconsistent camera inventory" }
            if (offset == total) break
            check(page.isNotEmpty()) { "Incomplete camera inventory" }
        }
        return all
    }
    override suspend fun files(): List<String> = withTimeout(20_000) { entries().keys.sorted() }
    override suspend fun deleteFiles(paths: Set<String>) {
        check(!released())
        require(paths.isNotEmpty() && paths.size <= 256) { "Refusing an empty or oversized delete request" }
        val requested = paths.map(::sourcePath).toSet()
        withTimeout(120_000) {
            ShutdownCaptureGuard.requireIdle(raw())
            val listed = entries()
            val missing = requested - listed.keys
            check(missing.isEmpty()) { "Camera no longer lists ${missing.size} requested file(s); nothing deleted" }
            ShutdownCaptureGuard.requireIdle(raw())
            // The SDK deletes by its own listed URI, never by a path we assembled.
            device.file.deleteMediaFiles(*requested.map { listed.getValue(it) }.toTypedArray()).getOrThrow()
            val remaining = requested intersect entries().keys
            check(remaining.isEmpty()) { "Camera still lists ${remaining.size} file(s) after deletion" }
        }
    }
    override suspend fun formatStorage() {
        check(!released())
        check(!previewOpen()) { "Close preview before formatting the card" }
        withTimeout(180_000) {
            ShutdownCaptureGuard.requireIdle(raw())
            device.system.formatSdCard().getOrThrow()
            // The card can report briefly stale contents; require an actually empty listing.
            var remaining = entries().keys
            repeat(10) { if (remaining.isNotEmpty()) { delay(1_000); remaining = entries().keys } }
            check(remaining.isEmpty()) { "Camera still lists ${remaining.size} file(s) after formatting" }
            ShutdownCaptureGuard.requireIdle(raw())
        }
    }
    override suspend fun profiles(): List<RecordingProfile> {
        ShutdownCaptureGuard.requireIdle(raw())
        device.capture.loadJson().getOrThrow()
        val supported = device.capture.videoResolution.getSupported().getOrThrow()
        return RecordingProfile.entries.filter { p -> supported.any { matches(p, it) } }
    }
    private fun matches(p: RecordingProfile, r: RecordResolution) = p.width == r.width && p.height == r.height && p.fps == r.fps
    override suspend fun applyProfile(profile: RecordingProfile) {
        check(!previewOpen()) { "Stop preview before changing the recording profile" }
        ShutdownCaptureGuard.requireIdle(raw())
        device.capture.loadJson().getOrThrow()
        // Lens type, then mode, always set: the SDK addresses per-mode settings only after both are selected.
        ShutdownCaptureGuard.requireIdle(raw())
        device.capture.lensType.setValue(SensorMode.ALL).getOrThrow()
        // Always set, even when already in video mode: the SDK only reads or writes per-mode settings
        // (exposure, white balance, ...) for a mode the app has selected by setting it.
        ShutdownCaptureGuard.requireIdle(raw())
        device.capture.functionMode.setValue(FunctionMode.VIDEO_NORMAL).getOrThrow()
        val selected = device.capture.videoResolution.getSupported().getOrThrow().firstOrNull { matches(profile, it) }
            ?: error("Recording profile ${profile.id} is unsupported by this camera")
        ShutdownCaptureGuard.requireIdle(raw())
        device.capture.videoResolution.setValue(selected).getOrThrow()
        check(health().profile == profile) { "Camera did not apply the requested profile" }
        // Whatever X5 is connected records on auto exposure/colour. A refusal is reported, never fatal:
        // a session with the camera's own settings beats no session.
        runCatching { setAuto() }.onFailure { autoWarning = "Could not set the camera to auto: ${it.message?.take(200)}" }
    }

    @Volatile private var autoWarning: String? = null
    override val imagingWarning: String? get() = autoWarning
    @Volatile private var lastRead: Map<String, String>? = null
    override val lastImaging: Map<String, String>? get() = lastRead

    override suspend fun imaging(): Map<String, String> = withTimeout(20_000) {
        check(!previewOpen()) { "Stop preview before reading camera settings" }
        ShutdownCaptureGuard.requireIdle(raw())
        device.capture.loadJson().getOrThrow()
        // Settings are per capture mode, and the SDK reads none until the app selects one by setting it.
        // Re-select the camera's current lens type and mode: nothing on the camera changes.
        val lens = device.capture.lensType.fetchValue().getOrThrow()
        val mode = device.capture.functionMode.fetchValue().getOrThrow()
        ShutdownCaptureGuard.requireIdle(raw())
        device.capture.lensType.setValue(lens).getOrThrow()
        device.capture.functionMode.setValue(mode).getOrThrow()
        readImaging()
    }
    override suspend fun applyAutoImaging(): Map<String, String> = withTimeout(30_000) {
        check(!previewOpen()) { "Stop preview before changing camera settings" }
        ShutdownCaptureGuard.requireIdle(raw())
        device.capture.loadJson().getOrThrow()
        // The rig records only normal video with both lenses: set the settings for that mode.
        ShutdownCaptureGuard.requireIdle(raw())
        device.capture.lensType.setValue(SensorMode.ALL).getOrThrow()
        device.capture.functionMode.setValue(FunctionMode.VIDEO_NORMAL).getOrThrow()
        setAuto()
    }
    // The SDK's declared value types are not always what it returns (EV is declared Double and arrives as
    // Integer), so settings are read and written untyped and converted here.
    @Suppress("UNCHECKED_CAST")
    private suspend fun read(p: CameraParam<*>): Any? = runCatching { (p as CameraParam<Any?>).fetchValue().getOrThrow() }.getOrNull()
    @Suppress("UNCHECKED_CAST")
    private suspend fun supported(p: CameraParam<*>): List<Any?> = runCatching { (p as CameraParam<Any?>).getSupported().getOrThrow() }.getOrDefault(emptyList())
    @Suppress("UNCHECKED_CAST")
    private suspend fun write(p: CameraParam<*>, value: Any): Boolean = runCatching { (p as CameraParam<Any>).setValue(value).getOrThrow() }.isSuccess
    private fun show(v: Any?): String? = when (v) { null -> null; is Enum<*> -> v.name; is Pair<*, *> -> "${v.first}/${v.second}"; else -> v.toString() }
    private suspend fun readImaging(): Map<String, String> {
        val c = device.capture; val out = linkedMapOf<String, String>()
        for ((name, param) in listOf("exposureProgram" to c.exposureProgram, "iso" to c.exposureISO, "shutter" to c.exposureShutterSpeed,
            "isoTopLimit" to c.videoISOTopLimit, "exposureBias" to c.exposureBias, "whiteBalance" to c.whiteBalance, "colorMode" to c.colorMode,
            "iLog" to c.iLogSwitch, "mode3A" to c.iq3AMode, "perLensExposure" to c.exposureIndividual, "flowState" to c.flowStateLevel,
            "hdr" to c.hdrSwitch, "fov" to c.fovType)) show(read(param))?.let { out[name] = it }
        lastRead = out
        return out
    }
    /** Applies [AutoImaging.plan], re-proving idle before each change, then reads everything back. */
    private suspend fun setAuto(): Map<String, String> {
        val c = device.capture
        val bias = read(c.exposureBias)
        val current = AutoImaging.Current(
            program = show(read(c.exposureProgram)), supportedPrograms = supported(c.exposureProgram).mapNotNull(::show),
            iso = (read(c.exposureISO) as? Number)?.toInt(),
            shutterAuto = (read(c.exposureShutterSpeed) as? Pair<*, *>)?.let { (it.first as? Number)?.toDouble() == 0.0 },
            whiteBalance = (read(c.whiteBalance) as? Number)?.toInt(), exposureBias = (bias as? Number)?.toDouble(),
            isoTopLimit = (read(c.videoISOTopLimit) as? Number)?.toInt(), supportedIsoTopLimits = supported(c.videoISOTopLimit).mapNotNull { (it as? Number)?.toInt() },
            colorMode = show(read(c.colorMode)), supportedColorModes = supported(c.colorMode).mapNotNull(::show),
            iLog = read(c.iLogSwitch) as? Boolean,
            perLensExposure = show(read(c.exposureIndividual)), supportedPerLensExposure = supported(c.exposureIndividual).mapNotNull(::show),
            hdr = read(c.hdrSwitch) as? Boolean)
        val refused = mutableListOf<String>()
        val plan = AutoImaging.plan(current)
        for (change in plan) {
            ShutdownCaptureGuard.requireIdle(raw())
            val ok = when (change) {
                is AutoImaging.Change.Program -> write(c.exposureProgram, Exposure.ExposureProgram.valueOf(change.name))
                AutoImaging.Change.IsoAuto -> write(c.exposureISO, 0)
                AutoImaging.Change.ShutterAuto -> write(c.exposureShutterSpeed, Exposure.AUTO_SHUTTER_SPEED)
                AutoImaging.Change.WhiteBalanceAuto -> write(c.whiteBalance, 0)
                AutoImaging.Change.NoExposureBias -> write(c.exposureBias, if (bias is Int) 0 else 0.0)
                is AutoImaging.Change.IsoTopLimit -> write(c.videoISOTopLimit, change.limit)
                is AutoImaging.Change.ColorMode -> write(c.colorMode, VideoGammaMode.valueOf(change.name))
                AutoImaging.Change.ILogOff -> write(c.iLogSwitch, false)
                is AutoImaging.Change.PerLensExposure -> write(c.exposureIndividual, PanoExposureMode.valueOf(change.name))
                AutoImaging.Change.HdrOff -> write(c.hdrSwitch, false)
            }
            if (!ok) refused += change.setting
        }
        val after = readImaging()
        val manual = after["exposureProgram"]?.let { it !in AutoImaging.AUTOMATIC_PROGRAMS } == true || (after["whiteBalance"] ?: "0") != "0"
        // Written without error but not taken: report it rather than claim the rig settings are in place.
        val untaken = buildList {
            if (after["hdr"] == "true") add("HDR still on")
            if (AutoImaging.PER_LENS in current.supportedPerLensExposure && after["perLensExposure"] != AutoImaging.PER_LENS) add("per-lens exposure not set")
        }
        autoWarning = when {
            after["exposureProgram"] == null && after["whiteBalance"] == null -> "Camera exposure settings unreadable; auto not confirmed"
            refused.isNotEmpty() -> "Camera refused: ${refused.joinToString()}"
            manual -> "Camera still reports manual exposure or white balance"
            untaken.isNotEmpty() -> "Camera: ${untaken.joinToString()}"
            else -> null
        }
        android.util.Log.i("WozwayCamera", "Rig camera settings: changed ${plan.map { it.setting }.ifEmpty { listOf("nothing") }.joinToString()}; " +
            "now ${AutoImaging.summary(after)}${autoWarning?.let { "; warning: $it" } ?: ""}")
        return after
    }
    override suspend fun startRecording(): CameraHealth {
        check(!released())
        device.capture.loadJson().getOrThrow()
        ShutdownCaptureGuard.requireIdle(raw())
        check(device.capture.functionMode.fetchValue().getOrThrow() == FunctionMode.VIDEO_NORMAL)
        check(device.capture.lensType.fetchValue().getOrThrow() == SensorMode.ALL)
        val ack = CompletableDeferred<Unit>().also { working = it }
        try {
            currentCoroutineContext().ensureActive()
            device.capture.startCapture()
            withTimeout(15_000) { ack.await() }
            return health().also { check(it.capture == CaptureState.RECORDING) { "SD start unconfirmed" } }
        } finally { working = null }
    }
    override suspend fun stopRecording(generation: Long) {
        val latest = health()
        check(latest.capture == CaptureState.RECORDING && latest.captureGeneration == generation) { "Recording continuity lost; stop refused" }
        val ack = CompletableDeferred<Unit>().also { finished = it }
        try {
            currentCoroutineContext().ensureActive()
            check(this.generation.get() == generation) { "Recording changed before stop" }
            device.capture.stopCapture()
            withTimeout(30_000) { ack.await() }
            withTimeout(15_000) {
                while (true) { if (runCatching { ShutdownCaptureGuard.requireIdle(raw()) }.isSuccess) break; delay(250) }
            }
        } finally { finished = null }
    }
    override suspend fun disableCameraWifi() {
        check(!released())
        withTimeout(15_000) { device.system.closeCameraWiFi().getOrThrow() }
    }
    override fun fileUrl(path: String): String {
        check(!released())
        val endpoint = URI(device.file.getEndpoint())
        check(endpoint.scheme == "http" && endpoint.host == "127.0.0.1" && endpoint.port in 1..65535) { "Expected camera USB loopback file endpoint" }
        val validated = sourcePath(path)
        return "http://127.0.0.1:${endpoint.port}$validated"
    }
    companion object {
        fun sourcePath(value: String): String {
            val uri = URI(value)
            val path = uri.rawPath?.let { "/" + it.trimStart('/') } ?: error("Invalid camera file path")
            require(uri.rawQuery == null && uri.rawFragment == null && path.length <= 256 &&
                !path.contains('%') && !path.contains('\\') && path.split('/').none { it == "." || it == ".." } &&
                path.matches(Regex("/[A-Za-z0-9_./-]+"))) { "Unsafe camera file path" }
            return path
        }
    }
}
