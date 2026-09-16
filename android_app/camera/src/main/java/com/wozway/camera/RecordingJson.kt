package com.wozway.camera

import kotlinx.serialization.json.*

/** Versioned on-disk journal; public manifests omit the full pre-capture inventory. */
object RecordingJson {
    fun encode(r: MasterRecording, privateJournal: Boolean = true): String = buildJsonObject {
        put("version", 1); put("id", r.id); put("serial", r.serial); put("firmware", r.firmware)
        put("streamId", r.streamId); put("profile", r.profile); put("phase", r.phase)
        if (privateJournal) put("beforeFiles", JsonArray(r.beforeFiles.map(::JsonPrimitive)))
        put("files", JsonArray(r.files.map(::JsonPrimitive))); put("start", anchor(r.start))
        r.stop?.let { put("stop", anchor(it)) }; r.publicationStartMs?.let { put("publicationStartMs", it) }
        r.error?.let { put("error", it.take(1500)) }
    }.toString()
    private fun anchor(a: ClockAnchor) = buildJsonObject {
        put("phoneBeforeMs", a.phoneBeforeMs); put("phoneAfterMs", a.phoneAfterMs); put("cameraMediaTime", a.cameraMediaTime.toString()); put("cameraTimeUnit", "sdk-native")
    }
    fun decode(value: String): MasterRecording {
        val j = Json.parseToJsonElement(value).jsonObject
        require(j["version"]?.jsonPrimitive?.int == 1) { "Unknown recording journal version" }
        fun str(k: String) = j.getValue(k).jsonPrimitive.content
        fun array(k: String) = j.getValue(k).jsonArray.map { it.jsonPrimitive.content }
        fun readAnchor(k: String): ClockAnchor {
            val a = j.getValue(k).jsonObject
            require(a.getValue("cameraTimeUnit").jsonPrimitive.content == "sdk-native")
            return ClockAnchor(a.getValue("phoneBeforeMs").jsonPrimitive.long, a.getValue("phoneAfterMs").jsonPrimitive.long, a.getValue("cameraMediaTime").jsonPrimitive.long).also {
                require(it.phoneBeforeMs > 0 && it.phoneAfterMs >= it.phoneBeforeMs && it.cameraMediaTime >= 0)
            }
        }
        val id = str("id"); require(id.matches(Regex("[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}")))
        require(str("phase") in listOf("preparing", "recording", "stopping", "finalized", "uncertain"))
        require(RecordingProfile.parse(str("profile")) != null)
        require(array("beforeFiles").size <= 10_000 && array("files").size <= 128)
        (array("beforeFiles") + array("files")).forEach { require(InstaCameraControls.sourcePath(it) == it) }
        if (str("phase") == "finalized") require(array("files").isNotEmpty() && j["stop"] != null)
        return MasterRecording(id, str("serial"), j["firmware"]?.jsonPrimitive?.contentOrNull, str("streamId"), str("profile"), str("phase"),
            array("beforeFiles"), array("files"), readAnchor("start"), j["stop"]?.let { readAnchor("stop") },
            j["publicationStartMs"]?.jsonPrimitive?.long, j["error"]?.jsonPrimitive?.contentOrNull)
    }
}
