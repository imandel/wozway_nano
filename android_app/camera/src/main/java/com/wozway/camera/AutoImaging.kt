package com.wozway.camera

/**
 * The rig's camera settings, decided from what the camera reports. Any X5 may arrive with settings left
 * from manual use (locked ISO and shutter, fixed white balance, Log colour); a study recording should not
 * depend on that. Exposure and colour go to auto. Each lens exposes independently (road and cabin differ
 * by several stops; the cost is a brightness seam in the stitched sphere only). HDR video is off: it blends
 * exposures and ghosts on motion from a moving car. Stabilisation and field of view are reported but left
 * alone. Pure so every decision is testable.
 *
 * Full auto exposure on the X5 is program AUTO with ISO 0 and shutter 0/0 (the SDK's AUTO_SHUTTER_SPEED):
 * setting only the program keeps a previously fixed shutter, which the camera then reports as shutter priority.
 */
object AutoImaging {
    /** Programs in which the camera chooses ISO and shutter itself. */
    val AUTOMATIC_PROGRAMS = setOf("AUTO", "FULL_AUTO", "ADAPTIVE")
    /** Colour modes that need grading before they look normal. */
    val GRADED_COLOR = setOf("LOG", "FLAT")

    data class Current(
        val program: String?, val supportedPrograms: List<String>,
        val iso: Int? = null, val shutterAuto: Boolean? = null,
        val whiteBalance: Int?, val exposureBias: Double?,
        val isoTopLimit: Int?, val supportedIsoTopLimits: List<Int>,
        val colorMode: String?, val supportedColorModes: List<String>,
        val iLog: Boolean?,
        val perLensExposure: String? = null, val supportedPerLensExposure: List<String> = emptyList(),
        val hdr: Boolean? = null,
    )
    sealed class Change(val setting: String, val value: String) {
        class Program(val name: String) : Change("exposureProgram", name)
        object IsoAuto : Change("iso", "auto")
        object ShutterAuto : Change("shutter", "auto")
        object WhiteBalanceAuto : Change("whiteBalance", "auto")
        object NoExposureBias : Change("exposureBias", "0")
        class IsoTopLimit(val limit: Int) : Change("isoTopLimit", limit.toString())
        class ColorMode(val name: String) : Change("colorMode", name)
        object ILogOff : Change("iLog", "off")
        class PerLensExposure(val name: String) : Change("perLensExposure", name)
        object HdrOff : Change("hdr", "off")
        override fun toString() = "$setting=$value"
    }

    fun plan(c: Current): List<Change> = buildList {
        val target = listOf("AUTO", "FULL_AUTO").firstOrNull { it in c.supportedPrograms }
        if (c.program != null && c.program !in AUTOMATIC_PROGRAMS && target != null) {
            add(Change.Program(target))
            if (c.iso != null && c.iso != 0) add(Change.IsoAuto)
            if (c.shutterAuto == false) add(Change.ShutterAuto)
        }
        if (c.whiteBalance != null && c.whiteBalance != 0) add(Change.WhiteBalanceAuto)
        if (c.exposureBias != null && c.exposureBias != 0.0) add(Change.NoExposureBias)
        // 0 is the camera's own "no ceiling"; only a low explicit cap is raised.
        val ceiling = c.supportedIsoTopLimits.maxOrNull()
        if (ceiling != null && c.isoTopLimit != null && c.isoTopLimit != 0 && c.isoTopLimit < ceiling) add(Change.IsoTopLimit(ceiling))
        if (c.colorMode in GRADED_COLOR && "STANDARD" in c.supportedColorModes) add(Change.ColorMode("STANDARD"))
        if (c.iLog == true) add(Change.ILogOff)
        if (c.perLensExposure != null && c.perLensExposure != PER_LENS && PER_LENS in c.supportedPerLensExposure) add(Change.PerLensExposure(PER_LENS))
        if (c.hdr == true) add(Change.HdrOff)
    }
    const val PER_LENS = "INDIVIDUAL"

    /** Readable one-line summary for operators: what the camera will do with exposure and colour. */
    fun summary(settings: Map<String, String?>): String {
        val program = settings["exposureProgram"]
        val exposure = when {
            program == null -> "exposure unknown"
            program in AUTOMATIC_PROGRAMS -> "auto exposure"
            else -> "exposure ${program.lowercase().replace('_', ' ')} (ISO ${settings["iso"] ?: "?"}, shutter ${settings["shutter"] ?: "?"})"
        }
        val wb = when (settings["whiteBalance"]) { null -> "WB unknown"; "0" -> "auto WB"; else -> "WB ${settings["whiteBalance"]}K" }
        val ev = settings["exposureBias"]?.takeIf { it != "0.0" && it != "0" }?.let { ", EV $it" } ?: ""
        val colour = settings["colorMode"]?.let { ", ${it.lowercase()} colour" } ?: ""
        val lenses = when (settings["perLensExposure"]) { null -> ""; PER_LENS -> ", per-lens exposure"; "LIGHT_INDIVIDUAL" -> ", partly per-lens exposure"; else -> ", shared exposure" }
        val hdr = if (settings["hdr"] == "true") ", HDR on" else ""
        return "$exposure, $wb$ev$colour$lenses$hdr"
    }
}
