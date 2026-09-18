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
        if (device.capture.lensType.fetchValue().getOrThrow() != SensorMode.ALL) {
            ShutdownCaptureGuard.requireIdle(raw())
            device.capture.lensType.setValue(SensorMode.ALL).getOrThrow()
        }
        if (device.capture.functionMode.fetchValue().getOrThrow() != FunctionMode.VIDEO_NORMAL) {
            ShutdownCaptureGuard.requireIdle(raw())
            device.capture.functionMode.setValue(FunctionMode.VIDEO_NORMAL).getOrThrow()
        }
        val selected = device.capture.videoResolution.getSupported().getOrThrow().firstOrNull { matches(profile, it) }
            ?: error("Recording profile ${profile.id} is unsupported by this camera")
        ShutdownCaptureGuard.requireIdle(raw())
        device.capture.videoResolution.setValue(selected).getOrThrow()
        check(health().profile == profile) { "Camera did not apply the requested profile" }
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
