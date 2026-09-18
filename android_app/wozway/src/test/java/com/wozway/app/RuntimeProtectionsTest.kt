package com.wozway.app

import org.junit.Test
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue

class RuntimeProtectionsTest {
    private fun held(
        wake: Boolean = true, wifi: Boolean = true, onWifi: Boolean = true, exempt: Boolean = true,
        restricted: Boolean = false, bucket: String = "ACTIVE", thermal: String = "NONE",
    ) = RuntimeProtections(wake, wifi, onWifi, exempt, restricted, bucket, thermal)

    @Test fun anUnobstructedRigWarnsAboutNothing() {
        assertEquals(emptyList<String>(), held().warnings())
        assertEquals("protections held", held().summary())
    }

    /** The defect that cost an afternoon: screen off, radio in power save, every phase "healthy". */
    @Test fun aMissingWifiLockNamesTheSymptomTheOperatorIsSeeing() {
        val w = held(wifi = false).warnings()
        assertEquals(1, w.size)
        assertTrue(w.single(), w.single().contains("stutter"))
    }

    @Test fun wifiLockIsIrrelevantOnCellularSoItIsNotReported() {
        assertEquals(emptyList<String>(), held(wifi = false, onWifi = false).warnings())
    }

    @Test fun deferralAndThrottlingAreReportedBecauseNoCodeChangeFixesThem() {
        assertTrue(held(bucket = "RESTRICTED").warnings().single().contains("deferred"))
        assertTrue(held(bucket = "WORKING_SET").warnings().isEmpty())
        assertTrue(held(thermal = "SEVERE").warnings().single().contains("throttled"))
        assertTrue(held(thermal = "LIGHT").warnings().isEmpty())
        assertTrue(held(restricted = true).warnings().single().contains("Data Saver"))
    }

    @Test fun theMostConsequentialWarningIsTheOneSummarised() {
        val all = held(wake = false, wifi = false, exempt = false, bucket = "RARE", thermal = "CRITICAL")
        assertEquals("CPU may sleep: wake lock not held", all.summary())
        assertEquals(5, all.warnings().size)
    }

    @Test fun systemCodesAreTranslatedForPeopleAndUnknownsStaySafe() {
        assertEquals("NONE", RuntimeProtections.thermalName(0))
        assertEquals("SEVERE", RuntimeProtections.thermalName(3))
        assertEquals("UNKNOWN", RuntimeProtections.thermalName(99))
        assertEquals("ACTIVE", RuntimeProtections.bucketName(10))
        assertEquals("RESTRICTED", RuntimeProtections.bucketName(45))
        assertEquals("UNKNOWN", RuntimeProtections.bucketName(-1))
        assertTrue(held(thermal = "UNKNOWN", bucket = "UNKNOWN").warnings().isEmpty())
    }

    /**
     * Cellular is the deployment transport and has no app-held radio lock: Android manages the
     * modem. What can still obstruct a rig there is deferral, so those are the checks that matter.
     */
    @Test fun onCellularTheChecksThatMatterAreDeferralNotRadioLocks() {
        val cellular = held(wifi = false, onWifi = false)
        assertEquals(emptyList<String>(), cellular.warnings())
        assertEquals("protections held", cellular.summary())
        // Data Saver and standby are exactly what strand a background upload on mobile data.
        assertTrue(cellular.copy(backgroundDataRestricted = true).warnings().single().contains("cellular"))
        assertTrue(cellular.copy(standbyBucket = "RARE").warnings().single().contains("deferred"))
        // A CPU wake lock still matters: the modem staying up does not keep our encoder running.
        assertTrue(cellular.copy(wakeLockHeld = false).warnings().single().contains("CPU may sleep"))
    }

    /** Six false discontinuities in one afternoon: the wake lock is not owed while nothing is happening. */
    @Test fun locksAreOwedOnlyWhileTheRigIsWorking() {
        val idle = held(wake = false, wifi = false).copy(working = false)
        assertEquals(emptyList<String>(), idle.warnings())
        val busy = held(wake = false, wifi = false).copy(working = true)
        assertEquals(2, busy.warnings().size)
        // Deferral and thermal are reported regardless: they matter before the next session too.
        assertTrue(idle.copy(standbyBucket = "RARE").warnings().single().contains("deferred"))
    }
}
