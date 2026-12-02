package com.wozway.camera

import org.junit.Assert.*
import org.junit.Test

class AutoImagingTest {
    private val auto = AutoImaging.Current(program = "AUTO", supportedPrograms = listOf("AUTO", "ISO_PRIORITY", "SHUTTER_PRIORITY", "MANUAL"), iso = 0, shutterAuto = true,
        whiteBalance = 0, exposureBias = 0.0, isoTopLimit = 3200, supportedIsoTopLimits = listOf(400, 800, 1600, 3200),
        colorMode = "STANDARD", supportedColorModes = listOf("STANDARD", "LOG", "VIVID"), iLog = false)
    private fun plan(c: AutoImaging.Current) = AutoImaging.plan(c).map { it.toString() }

    @Test fun aCameraAlreadyOnAutoIsLeftAlone() = assertEquals(emptyList<String>(), plan(auto))

    @Test fun lockedExposureWhiteBalanceEvIsoCapAndLogAreAllReturnedToAuto() {
        val locked = auto.copy(program = "MANUAL", iso = 3200, shutterAuto = false, whiteBalance = 5600, exposureBias = -0.7, isoTopLimit = 400, colorMode = "LOG", iLog = true)
        assertEquals(listOf("exposureProgram=AUTO", "iso=auto", "shutter=auto", "whiteBalance=auto", "exposureBias=0", "isoTopLimit=3200", "colorMode=STANDARD", "iLog=off"), plan(locked))
        // The real X5 on 2026-12-02: setting only the program left the shutter at 1/400 ("shutter priority").
        assertEquals(listOf("exposureProgram=AUTO", "shutter=auto"), plan(auto.copy(program = "SHUTTER_PRIORITY", shutterAuto = false)))
        assertEquals(listOf("exposureProgram=AUTO", "iso=auto"), plan(auto.copy(program = "ISO_PRIORITY", iso = 800)))
        // An ISO ceiling of 0 is the camera's own "no ceiling".
        assertEquals(emptyList<String>(), plan(auto.copy(isoTopLimit = 0)))
    }

    @Test fun otherAutomaticProgramsAndStylisticColourAreRespected() {
        for (p in listOf("FULL_AUTO", "ADAPTIVE")) assertEquals(emptyList<String>(), plan(auto.copy(program = p)))
        assertEquals(emptyList<String>(), plan(auto.copy(colorMode = "VIVID")))
    }

    @Test fun onlySettingsTheCameraOffersAreChangedAndUnknownValuesAreNotGuessed() {
        assertEquals(listOf("exposureProgram=FULL_AUTO"), plan(auto.copy(program = "MANUAL", supportedPrograms = listOf("FULL_AUTO", "MANUAL"))))
        assertEquals(emptyList<String>(), plan(auto.copy(program = "MANUAL", supportedPrograms = listOf("MANUAL"))))
        assertEquals(emptyList<String>(), plan(auto.copy(program = null, whiteBalance = null, exposureBias = null, isoTopLimit = null, colorMode = null, iLog = null)))
        assertEquals(emptyList<String>(), plan(auto.copy(isoTopLimit = 400, supportedIsoTopLimits = emptyList())))
        assertEquals(emptyList<String>(), plan(auto.copy(colorMode = "LOG", supportedColorModes = listOf("LOG"))))
    }

    @Test fun eachLensExposesOnItsOwnAndHdrIsOffForAMovingCar() {
        val rig = auto.copy(perLensExposure = "OFF", supportedPerLensExposure = listOf("OFF", "LIGHT_INDIVIDUAL", "INDIVIDUAL"), hdr = true)
        assertEquals(listOf("perLensExposure=INDIVIDUAL", "hdr=off"), plan(rig))
        assertEquals(listOf("perLensExposure=INDIVIDUAL"), plan(rig.copy(perLensExposure = "LIGHT_INDIVIDUAL", hdr = false)))
        assertEquals(emptyList<String>(), plan(rig.copy(perLensExposure = "INDIVIDUAL", hdr = false)))
        assertEquals(emptyList<String>(), plan(rig.copy(supportedPerLensExposure = listOf("OFF"), hdr = null)))
    }
    @Test fun summaryNamesWhatAnOperatorNeedsToKnow() {
        assertEquals("auto exposure, auto WB, standard colour", AutoImaging.summary(mapOf("exposureProgram" to "AUTO", "whiteBalance" to "0", "exposureBias" to "0.0", "colorMode" to "STANDARD")))
        assertEquals("exposure manual (ISO 400, shutter 1.0/60.0), WB 5600K, EV -0.7, log colour",
            AutoImaging.summary(mapOf("exposureProgram" to "MANUAL", "iso" to "400", "shutter" to "1.0/60.0", "whiteBalance" to "5600", "exposureBias" to "-0.7", "colorMode" to "LOG")))
        assertEquals("exposure unknown, WB unknown", AutoImaging.summary(emptyMap()))
        assertEquals("auto exposure, auto WB, standard colour, per-lens exposure", AutoImaging.summary(mapOf("exposureProgram" to "AUTO", "whiteBalance" to "0", "colorMode" to "STANDARD", "perLensExposure" to "INDIVIDUAL", "hdr" to "false")))
        assertEquals("auto exposure, auto WB, shared exposure, HDR on", AutoImaging.summary(mapOf("exposureProgram" to "AUTO", "whiteBalance" to "0", "perLensExposure" to "OFF", "hdr" to "true")))
    }
}
