package com.wozway.app

import android.content.Context
import android.content.pm.PackageManager
import android.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

/** One bounded atomic private record. No re-commit, reboot or capture authority survives. */
object PendingUpdates {
    private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, "pending-update.json"))
    fun installed(context: Context): InstalledIdentity {
        val info = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        val pins = info.signingInfo?.apkContentsSigners.orEmpty().map {
            MessageDigest.getInstance("SHA-256").digest(it.toByteArray()).joinToString("") { byte -> "%02x".format(byte) }
        }.toSet()
        return InstalledIdentity(info.packageName, info.longVersionCode, pins)
    }
    @Synchronized fun load(context: Context): PendingUpdate? {
        val record = file(context)
        if (!record.baseFile.exists() && !File(record.baseFile.path + ".bak").exists()) return null
        return record.openRead().use { decode(JSONObject(AppUpdater.readBounded(it, 4096).toString(Charsets.UTF_8))) }
    }
    @Synchronized private fun save(context: Context, p: PendingUpdate) {
        PendingUpdatePolicy.validate(p)
        val bytes = encode(p).toString().toByteArray(Charsets.UTF_8)
        check(bytes.size <= 4096)
        val record = file(context)
        val output = record.startWrite()
        try { output.write(bytes); record.finishWrite(output) }
        catch (e: Exception) { record.failWrite(output); throw e }
    }
    @Synchronized fun begin(context: Context, nonce: String, sessionId: Int, version: Long) {
        val previous = load(context)
        check(previous == null || context.packageManager.packageInstaller.getSessionInfo(previous.sessionId) == null) { "Previous installer session unresolved" }
        val current = installed(context)
        check(version > current.version && current.signerPins.isNotEmpty())
        save(context, PendingUpdate(nonce, sessionId, current.packageName, version, current.signerPins, System.currentTimeMillis(),
            resumeConnection = !Prefs.usbAttachSuppressed(context)))
    }
    /** Unmatched/late callbacks cannot alter a newer intent or abandon its session. */
    @Synchronized fun callback(context: Context, nonce: String?, sessionId: Int, failed: Boolean): Boolean {
        val p = load(context) ?: return false
        if (!PendingUpdatePolicy.matchesCallback(p, nonce, sessionId)) return false
        if (failed) save(context, p.copy(installerFailed = true))
        return true
    }
    @Synchronized fun fail(context: Context, nonce: String, sessionId: Int) { callback(context, nonce, sessionId, true) }
    @Synchronized fun reserveReport(context: Context): UpdateOutcome? {
        val p = load(context) ?: return null
        val outcome = PendingUpdatePolicy.outcome(p, installed(context),
            context.packageManager.packageInstaller.getSessionInfo(p.sessionId) != null, System.currentTimeMillis())
        val reserved = PendingUpdatePolicy.reserveReport(p, outcome) ?: return null
        save(context, reserved) // reserve before network I/O: process death cannot cause unbounded retry
        return outcome
    }
    @Synchronized fun cancelConnectionResume(context: Context) {
        val p = load(context) ?: return
        if (p.resumeConnection && !p.resumeClaimed) save(context, p.copy(resumeClaimed = true))
    }
    /** Claim before issuing anything. Explicit Disconnect still wins at the service boundary. */
    @Synchronized fun claimConnectionResume(context: Context, nonce: String): Boolean {
        val p = load(context)?.takeIf { it.nonce == nonce } ?: return false
        val next = PendingUpdatePolicy.reserveConnectionResume(p, installed(context), System.currentTimeMillis()) ?: return false
        save(context, next)
        return true
    }
    fun message(outcome: UpdateOutcome) = JSONObject().put("type", "management_result").put("action", "update_app")
        .put("status", outcome.status).put("code", outcome.code)

    fun encode(p: PendingUpdate): JSONObject = JSONObject().put("nonce", p.nonce).put("sessionId", p.sessionId)
        .put("packageName", p.packageName).put("expectedVersion", p.expectedVersion)
        .put("signerPins", JSONArray(p.signerPins.sorted())).put("createdAt", p.createdAt)
        .put("installerFailed", p.installerFailed).put("lastReport", p.lastReport).put("reportAttempts", p.reportAttempts)
        .put("resumeConnection", p.resumeConnection).put("resumeClaimed", p.resumeClaimed)
    fun decode(j: JSONObject): PendingUpdate {
        val oldKeys = setOf("nonce", "sessionId", "packageName", "expectedVersion", "signerPins", "createdAt", "installerFailed", "lastReport", "reportAttempts")
        require(j.keys().asSequence().toSet() in listOf(oldKeys, oldKeys + setOf("resumeConnection", "resumeClaimed")))
        fun flag(k: String) = if (!j.has(k)) false else j.get(k) as? Boolean ?: error("Invalid pending update intent")
        fun text(k: String) = j.get(k) as? String ?: error("Invalid pending update intent")
        fun integer(k: String): Long { val v = j.get(k); require(v is Int || v is Long); return (v as Number).toLong() }
        val sessionId = integer("sessionId"); val attempts = integer("reportAttempts")
        require(sessionId in 0..Int.MAX_VALUE && attempts in 0..3)
        val pins = j.getJSONArray("signerPins")
        require(pins.length() in 1..4)
        return PendingUpdate(text("nonce"), sessionId.toInt(), text("packageName"), integer("expectedVersion"),
            (0 until pins.length()).map { pins.get(it) as? String ?: error("Invalid signer pin") }.toSet(), integer("createdAt"),
            j.get("installerFailed") as? Boolean ?: error("Invalid pending update intent"), text("lastReport"), attempts.toInt(),
            flag("resumeConnection"), flag("resumeClaimed"))
            .also(PendingUpdatePolicy::validate)
    }
}
