package com.wozway.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/** Reconciles own-package replacement; only a verified, opted-in update can restore connection. */
class UpdateResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val replaced = intent.action == Intent.ACTION_MY_PACKAGE_REPLACED
        if (!replaced && intent.action != "com.wozway.app.UPDATE_RESULT") return
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                if (!replaced) {
                    val nonce = intent.getStringExtra("attempt") ?: return@launch
                    val id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, intent.getIntExtra("expectedSessionId", -1))
                    val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
                    val failed = status != PackageInstaller.STATUS_SUCCESS
                    if (!PendingUpdates.callback(context, nonce, id, failed)) return@launch
                    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION)
                        runCatching { context.packageManager.packageInstaller.abandonSession(id) }
                    if (WozwayService.running.value) {
                        WozwayService.installResult(nonce)
                        return@launch // active control connection reports after its commit job joins
                    }
                }
                val record = PendingUpdates.load(context)
                if (record != null && PendingUpdatePolicy.reserveConnectionResume(record,
                        PendingUpdates.installed(context), System.currentTimeMillis()) != null && !Prefs.usbAttachSuppressed(context)) {
                    // ADB/unrelated replacement without a matching record stays control-only.
                    // The service durably claims the nonce before its single connection attempt.
                    runCatching { WozwayService.afterVerifiedUpdate(context, record.nonce) }
                }
                if (WozwayService.running.value) WozwayService.reportPendingUpdate()
                else UpdateReporter.report(context.applicationContext, missingIntent = replaced)
            } catch (_: Exception) {
                // Keep bounded private evidence for the next explicit service/control connection.
                // Never dump installer status text, signer pins, preferences or exception details.
            } finally { pending.finish() }
        }
    }
}
