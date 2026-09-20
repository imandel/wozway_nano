package com.wozway.app
import org.junit.Assert.*
import org.junit.Test
class ConnectionReleaseTest {
    @Test fun disappearingServiceOrFailedNativeReleaseNeverQualifiesCleanup() {
        for (phase in listOf("IDLE","FAILED","SHUTDOWN","RELEASE_FAILED","STOPPING","CONNECTING","CONNECTED","WAKING","SHUTTING_DOWN","unknown")) {
            assertFalse(ConnectionRelease.confirmed(phase, false))
            assertEquals(phase in setOf("IDLE","FAILED","SHUTDOWN"), ConnectionRelease.confirmed(phase, true))
        }
    }
}
