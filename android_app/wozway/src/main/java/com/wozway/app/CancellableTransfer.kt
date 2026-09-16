package com.wozway.app

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Cancel the socket immediately, but do not finish the owning job until the reader has unwound.
 * A plain suspend callback would resume cancellation before its background file writer finishes. */
suspend fun <T> cancellableTransfer(abort: () -> Unit, transfer: suspend () -> T): T = withContext(Dispatchers.IO) {
    coroutineScope {
        val cancellation = launch(Dispatchers.Default, start = CoroutineStart.UNDISPATCHED) {
            try { awaitCancellation() } finally { abort() }
        }
        try { transfer() }
        finally { cancellation.cancelAndJoin() }
    }
}
