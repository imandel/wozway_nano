package com.arashivision.sdk.demo.util

import org.junit.Assert.*
import org.junit.Test

class NetworkHandlesTest {
    @Test fun losingWifiDoesNotClearCellular() {
        val handles = NetworkHandles<String>()
        handles.update("wifi", true, false)
        handles.update("cell", false, true)
        handles.lost("wifi")
        assertNull(handles.wifi)
        assertEquals("cell", handles.cellular)
    }

    @Test fun losingCellularDoesNotClearWifi() {
        val handles = NetworkHandles<String>()
        handles.update("wifi", true, false)
        handles.update("cell", false, true)
        handles.lost("cell")
        assertNull(handles.cellular)
        assertEquals("wifi", handles.wifi)
    }

    @Test fun lateLossOfOldNetworkDoesNotClearItsReplacement() {
        val handles = NetworkHandles<String>()
        handles.update("old", false, true)
        handles.update("new", false, true)
        handles.lost("old")
        assertEquals("new", handles.cellular)
    }

    @Test fun capabilityChangesUpdateTheSameIdentity() {
        val handles = NetworkHandles<String>()
        handles.update("network", true, false)
        handles.update("network", false, true)
        assertNull(handles.wifi)
        assertEquals("network", handles.cellular)
        handles.lost("unrelated")
        assertEquals("network", handles.cellular)
    }
}
