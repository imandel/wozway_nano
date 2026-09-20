package com.wozway.camera

import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull

/** Actual process handles, not the disposed SDK's cached connection flag. */
internal suspend fun verifyUsbRelease(timeoutMs: Long = 5_000, readLinks: () -> List<String>) {
    val closed = withTimeoutOrNull(timeoutMs) {
        while (readLinks().any { it.startsWith("/dev/bus/usb/") && !it.endsWith(" (deleted)") }) delay(50)
        true
    }
    check(closed == true) { "Native USB cleanup unconfirmed" }
}
