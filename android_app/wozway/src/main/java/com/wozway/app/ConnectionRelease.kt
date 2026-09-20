package com.wozway.app

import android.content.Context
import android.util.AtomicFile
import org.json.JSONObject
import java.io.File

/** A management tool can prove THIS service's cleanup, not infer it from onDestroy/disappearance. */
object ConnectionRelease {
    fun confirmed(cameraPhase: String, mediaReleased: Boolean) = mediaReleased && cameraPhase in setOf("IDLE", "FAILED", "SHUTDOWN")
    fun write(context: Context, instance: String, phase: String) {
        require(phase in setOf("running", "released", "unconfirmed"))
        val file = AtomicFile(File(context.filesDir, "connection-lifecycle.json"))
        val bytes = JSONObject().put("instance", instance).put("phase", phase).put("at", System.currentTimeMillis())
            .toString().toByteArray(Charsets.UTF_8)
        val output = file.startWrite()
        try { output.write(bytes); file.finishWrite(output) }
        catch (e: Exception) { file.failWrite(output); throw e }
    }
}
