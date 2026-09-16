package com.wozway.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/** Reconciles own-package replacement without starting a foreground service or any camera work. */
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
                if (WozwayService.running.value) WozwayService.reportPendingUpdate()
                else UpdateReporter.report(context.applicationContext, missingIntent = replaced)
            } catch (_: Exception) {
                // Keep bounded private evidence for the next explicit service/control connection.
                // Never dump installer status text, signer pins, preferences or exception details.
            } finally { pending.finish() }
        }
    }
}
