package com.wozway.app

import java.net.URI

/** Pure validation: never include untrusted values or secrets in exception text. */
data class RigConfiguration(val serverUrl: String, val rigKey: String, val serial: String, val streamPath: String) {
    fun validate(debug: Boolean) {
        val uri = try { URI(serverUrl) } catch (_: Exception) { error("Invalid server URL") }
        require(uri.scheme in (if (debug) listOf("wss", "ws") else listOf("wss")) &&
            !uri.host.isNullOrBlank() && uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null &&
            uri.rawPath in listOf("", "/") && (uri.port == -1 || uri.port in 1..65535)) { "Use a WSS server origin without path, credentials or query" }
        require(rigKey.length in 16..512 && rigKey.all { it.code in 33..126 }) { "Rig key must be 16–512 printable non-space characters" }
        // Optional: any X5 connects over USB; a serial only lets the phone wake a sleeping camera over Bluetooth.
        require(serial.isEmpty() || serial.matches(Regex("[A-Za-z0-9]{7,64}"))) { "Camera serial must be 7–64 letters or digits, or left blank" }
        require(streamPath.matches(Regex("[A-Za-z0-9_-]{1,80}/[A-Za-z0-9_-]{1,80}"))) { "Stream path must be namespace/name" }
    }
    override fun toString() = "RigConfiguration(redacted)"
}

object ManagementPolicy {
    const val MAX_APK_BYTES = 256L * 1024 * 1024
    fun validReleaseId(id: String) = id.matches(Regex("[A-Za-z0-9_-]{1,80}"))
    fun requireIdle(mediaReleased: Boolean, workflowIdle: Boolean, operation: String?, journalSafe: Boolean) {
        check(mediaReleased && workflowIdle && operation == null && journalSafe) { "Idle media, workflow, sync and reconciled journal required" }
    }
    fun requireCameraIdle(connected: Boolean, freshIdle: Boolean, releasedIdle: Boolean) {
        check(if (connected) freshIdle else releasedIdle) { "Fresh connected camera IDLE or explicitly idle released camera required" }
    }
    fun requireRelease(metadata: ReleaseMetadata, id: String, ownPackage: String, installedVersion: Long) {
        require(validReleaseId(id) && metadata.releaseId == id && metadata.packageName == ownPackage &&
            metadata.versionCode > installedVersion && metadata.sizeBytes in 1..MAX_APK_BYTES &&
            metadata.sha256.matches(Regex("[a-fA-F0-9]{64}"))) { "Invalid release metadata" }
    }
    fun requireApk(metadata: ReleaseMetadata, pkg: String?, version: Long, installedSigners: Set<String>, apkSigners: Set<String>, hash: String, bytes: Long) {
        require(pkg == metadata.packageName && version == metadata.versionCode && bytes == metadata.sizeBytes &&
            hash.equals(metadata.sha256, true) && installedSigners.isNotEmpty() && apkSigners == installedSigners) { "APK identity, signer, version or checksum rejected" }
    }
}
data class ReleaseMetadata(val releaseId: String, val packageName: String, val versionCode: Long, val sha256: String, val sizeBytes: Long)

/** Exclusive dispatcher lease; configuration and commands never queue across a transition. */
class ExclusiveBoundary {
    private var held = false
    @Synchronized fun enter(): Boolean { if (held) return false; held = true; return true }
    @Synchronized fun leave() { held = false }
    @Synchronized fun isHeld() = held
}

/** Allowlisted diagnostic events only. Raw messages, SDK errors, prefs, URLs and identifiers have no path here. */
class DiagnosticRing {
    data class Entry(val at: Long, val event: String, val seq: Long = 0)
    private val events = ArrayDeque<Entry>()
    @Volatile private var store: java.io.File? = null
    // Sequences survive restarts so a server copy can be ordered and its gaps counted.
    private var nextSeq = 1L

    /**
     * Persist from here on, and reload what a previous process recorded first. A memory-only ring
     * dies with the process, which is exactly when its contents were the only evidence.
     */
    @Synchronized fun persistTo(file: java.io.File) {
        if (store != null) { store = file; flush(); return }   // already persistent; a re-created service must not re-append
        val fresh = events.toList()
        events.clear()
        runCatching {
            file.takeIf { it.exists() }?.readLines()?.takeLast(128)?.forEach { line ->
                val parts = line.split(' ', limit = 3)
                val at = parts.getOrNull(0)?.toLongOrNull() ?: return@forEach
                // Older files carry "at event"; newer ones carry "at seq event".
                val seq = if (parts.size == 3) parts[1].toLongOrNull() ?: return@forEach else 0L
                val event = if (parts.size == 3) parts[2] else parts.getOrNull(1) ?: return@forEach
                if (event in ALLOWED) events.addLast(Entry(at, event, seq))
            }
        }
        // A ring written before sequences existed is numbered once, in the order it was recorded.
        if (events.any { it.seq <= 0 }) {
            val renumbered = events.mapIndexed { index, entry -> entry.copy(seq = index + 1L) }
            events.clear(); renumbered.forEach { events.addLast(it) }
        }
        nextSeq = (events.maxOfOrNull { it.seq } ?: 0L) + 1
        // Entries recorded before the store was known keep their order and take the next sequences.
        fresh.forEach { events.addLast(it.copy(seq = nextSeq++)) }
        while (events.size > 128) events.removeFirst()
        store = file
        flush()
    }
    @Volatile var persistenceError: String? = null
        private set
    private fun flush() {
        val file = store ?: return
        val temporary = java.io.File(file.parentFile, file.name + ".tmp")
        try {
            java.io.FileOutputStream(temporary).use { output ->
                output.write((events.joinToString("\n") { "${it.at} ${it.seq} ${it.event}" } + "\n").toByteArray(Charsets.UTF_8))
                output.fd.sync()
            }
            java.nio.file.Files.move(temporary.toPath(), file.toPath(),
                java.nio.file.StandardCopyOption.ATOMIC_MOVE, java.nio.file.StandardCopyOption.REPLACE_EXISTING)
            java.nio.channels.FileChannel.open(file.parentFile!!.toPath(), java.nio.file.StandardOpenOption.READ).use { it.force(true) }
            persistenceError = null
        } catch (e: Exception) {
            persistenceError = "diagnostic_store_${e.javaClass.simpleName}"
        } finally { temporary.delete() }
    }
    companion object {
        /**
         * Named discontinuities: moments the rig did not transition through but discovered
         * afterwards. They exist so an operator can see why state jumped, instead of inferring it.
         */
        val DISCONTINUITIES = setOf("discontinuity_camera_hot", "discontinuity_protection_missing", "discontinuity_unclean_restart", "discontinuity_camera_lost",
            "discontinuity_capture_unowned", "discontinuity_publication_lost",
            "discontinuity_start_boundary_held")
        val ALLOWED = setOf("service_started", "service_stopped", "management_accepted", "management_refused",
            "management_failed", "management_completed", "configuration_saved",
            "usb_attached", "usb_detached", "camera_reconnect_attempt") + DISCONTINUITIES
    }
    @Synchronized fun add(event: String) {
        if (event !in ALLOWED) return
        if (events.size == 128) events.removeFirst()
        events.addLast(Entry(System.currentTimeMillis(), event, nextSeq++))
        flush()
    }
    @Synchronized fun snapshot() = events.toList()
}
