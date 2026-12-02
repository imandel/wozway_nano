package com.wozway.app

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger

class ManagementPolicyTest {
    private fun refused(block: () -> Unit) { assertTrue(runCatching(block).isFailure) }
    private val config = RigConfiguration("wss://rig.example:443", "test-only-not-a-real-key", "TESTSERIAL", "live/stream")
    private val metadata = ReleaseMetadata("release_60", "com.wozway.app", 60, "a".repeat(64), 1234)
    @Test fun configValidatesBeforeSavingAndNeverRendersSecrets() {
        config.validate(false)
        assertEquals("RigConfiguration(redacted)", config.toString())
        for (url in listOf("https://rig.example", "ws://rig.example", "wss://user:password@rig.example", "wss://rig.example/path", "wss://rig.example?key=x", "wss://rig.example#x", "wss://rig.example:0", "wss://"))
            refused { config.copy(serverUrl = url).validate(false) }
        config.copy(serverUrl = "ws://localhost:3002").validate(true)
        for (key in listOf("", "short", "x".repeat(513), "x".repeat(20)+"\n")) refused { config.copy(rigKey = key).validate(true) }
        for (serial in listOf("SHORT", "HAS_UNDERSCORE", "HAS-DASH", "x".repeat(65))) refused { config.copy(serial = serial).validate(true) }
        config.copy(serial = "A".repeat(7)).validate(true)
        config.copy(serial = "").validate(true) // any X5: the serial is optional
        for (path in listOf("../secret", "live/../x", "live/x?secret", "live/a/b", "")) refused { config.copy(streamPath = path).validate(true) }
    }
    @Test fun managementRequiresAllIndependentIdleProofs() {
        for (bits in 0..15) {
            val result = runCatching { ManagementPolicy.requireIdle(bits and 1 != 0, bits and 2 != 0, if (bits and 4 != 0) null else "sync_recordings", bits and 8 != 0) }
            assertEquals(bits == 15, result.isSuccess)
        }
        refused { ManagementPolicy.requireCameraIdle(false, true, false) } // stale connected cache cannot prove disconnect safe
        refused { ManagementPolicy.requireCameraIdle(true, false, true) } // prior release cannot prove new connection safe
        ManagementPolicy.requireCameraIdle(false, false, true)
        ManagementPolicy.requireCameraIdle(true, true, false)
    }
    @Test fun unsafeReleaseMetadataCannotSelectUrlOrPackageOrDowngrade() {
        fun check(m: ReleaseMetadata) = ManagementPolicy.requireRelease(m, "release_60", "com.wozway.app", 59)
        check(metadata)
        listOf(metadata.copy(releaseId = "../x"), metadata.copy(packageName = "other.app"), metadata.copy(versionCode = 59),
            metadata.copy(versionCode = -1), metadata.copy(sha256 = "abcd"), metadata.copy(sizeBytes = 0), metadata.copy(sizeBytes = ManagementPolicy.MAX_APK_BYTES + 1)).forEach { refused { check(it) } }
        for (id in listOf("https://example/a.apk", "../x", "a/b", "a?key=x", "", "a".repeat(81))) assertFalse(ManagementPolicy.validReleaseId(id))
    }
    @Test fun apkMustMatchEveryPinIncludingCurrentlyInstalledSigners() {
        fun check(pkg: String? = metadata.packageName, version: Long = 60, installed: Set<String> = setOf("pin"), apk: Set<String> = setOf("pin"), hash: String = metadata.sha256, bytes: Long = 1234) =
            ManagementPolicy.requireApk(metadata, pkg, version, installed, apk, hash, bytes)
        check()
        refused { check(pkg = "other.app") }; refused { check(version = 61) }; refused { check(installed = emptySet()) }
        refused { check(apk = setOf("replacement-signature")) }; refused { check(apk = setOf("pin", "extra")) }
        refused { check(hash = "b".repeat(64)) }; refused { check(bytes = 1233) }
    }
    @Test fun malformedMetadataAndAdditionalUrlAreRejected() {
        val raw = """{"releaseId":"release_60","packageName":"com.wozway.app","versionCode":60,"sha256":"${metadata.sha256}","sizeBytes":1234}"""
        assertEquals(metadata, AppUpdater.decodeMetadata(JSONObject(raw)))
        refused { AppUpdater.decodeMetadata(JSONObject(raw).put("url", "https://other/apk")) }
        refused { AppUpdater.decodeMetadata(JSONObject(raw).put("versionCode", "60")) }
        refused { AppUpdater.decodeMetadata(JSONObject(raw).put("sizeBytes", 12.5)) }
    }
    @Test fun managementCommandsRejectExtraKeysCoercionsAndArbitraryArguments() {
        fun parse(s: String) = Command.parse(JSONObject(s))
        assertEquals(Command.RebootPhone, parse("""{"type":"command","action":"reboot_phone"}"""))
        assertEquals(Command.CollectDiagnostics, parse("""{"type":"command","action":"collect_diagnostics"}"""))
        assertEquals(Command.SetVolume(0), parse("""{"type":"command","action":"set_volume","percent":0}"""))
        assertEquals(Command.UpdateApp("r_60"), parse("""{"type":"command","action":"update_app","releaseId":"r_60"}"""))
        for (value in listOf("-1", "101", "1.5", "\"50\"", "null", "true")) assertNull(parse("""{"type":"command","action":"set_volume","percent":$value}"""))
        assertNull(parse("""{"type":"command","action":"reboot_phone","force":true}"""))
        assertNull(parse("""{"type":"command","action":"collect_diagnostics","command":"logcat"}"""))
        assertNull(parse("""{"type":"command","action":"update_app","releaseId":"../x"}"""))
        assertNull(parse("""{"type":"command","action":"update_app","releaseId":"r","url":"https://other"}"""))
        assertNull(parse("""{"type":"command","action":"list_camera_files","offset":"1"}"""))
    }
    @Test fun diagnosticsAreAllowlistedBoundedAndNeverAcceptRawText() {
        val ring = DiagnosticRing()
        for (secret in listOf("rig-key-123", "serial=SECRET", "https://user:pass@host", "SDK raw error", "service_started\nsecret")) ring.add(secret)
        assertTrue(ring.snapshot().isEmpty())
        repeat(200) { ring.add("service_started") }
        assertEquals(128, ring.snapshot().size)
        assertTrue(ring.snapshot().all { it.event == "service_started" })
    }
    @Test fun simultaneousSetupAndLifecycleReservationsHaveExactlyOneWinner() {
        val boundary = ExclusiveBoundary()
        val start = CountDownLatch(1)
        val count = AtomicInteger()
        val threads = (1..32).map { Thread { start.await(); if (boundary.enter()) count.incrementAndGet() }.apply { start() } }
        start.countDown(); threads.forEach { it.join() }
        assertEquals(1, count.get())
        assertFalse(boundary.enter()) // while cleanup waits, never queue/apply another config
        boundary.leave()
        assertTrue(boundary.enter())
    }
}

class DiagnosticRingPersistenceTest {
    /**
     * On the road the session ended at 14:48 and the only record was a memory ring inside a
     * process nobody could ask. The ring now outlives the process; a restart reads it back.
     */
    @Test fun eventsSurviveAProcessRestart() {
        val file = java.io.File.createTempFile("ring", ".log").also { it.deleteOnExit() }
        val first = DiagnosticRing()
        first.add("service_started")                 // recorded before persistence attached
        first.persistTo(file)
        first.add("discontinuity_camera_lost")
        first.add("not_an_allowed_event")            // never stored, before or after persistence

        val second = DiagnosticRing()                // a fresh process
        second.persistTo(file)
        assertEquals(listOf("service_started", "discontinuity_camera_lost"), second.snapshot().map { it.event })

        // Entries recorded before the file attaches are kept and ordered after what was on disk.
        val third = DiagnosticRing()
        third.add("management_refused")
        third.persistTo(file)
        assertEquals(listOf("service_started", "discontinuity_camera_lost", "management_refused"), third.snapshot().map { it.event })
    }

    @Test fun aCorruptOrForeignFileYieldsNothingRatherThanTrustedHistory() {
        val file = java.io.File.createTempFile("ring", ".log").also { it.deleteOnExit() }
        file.writeText("garbage\n123 rm_rf_everything\nnot-a-number service_started\n456 service_stopped\n")
        val ring = DiagnosticRing()
        ring.persistTo(file)
        assertEquals(listOf("service_stopped"), ring.snapshot().map { it.event })
    }

    @Test fun theRingStaysBoundedOnDisk() {
        val file = java.io.File.createTempFile("ring", ".log").also { it.deleteOnExit() }
        val ring = DiagnosticRing(); ring.persistTo(file)
        repeat(300) { ring.add("management_completed") }
        assertEquals(128, ring.snapshot().size)
        assertEquals(128, file.readLines().count { it.isNotBlank() })
    }

    /** The service was re-created inside one process and the ring re-appended its own history. */
    @Test fun persistingTwiceInOneProcessDoesNotDuplicate() {
        val file = java.io.File.createTempFile("ring", ".log").also { it.deleteOnExit() }
        val ring = DiagnosticRing()
        ring.add("service_started"); ring.persistTo(file)
        ring.add("service_stopped"); ring.persistTo(file)
        ring.add("service_started")
        assertEquals(listOf("service_started", "service_stopped", "service_started"), ring.snapshot().map { it.event })
        assertEquals(3, file.readLines().count { it.isNotBlank() })
    }
}
