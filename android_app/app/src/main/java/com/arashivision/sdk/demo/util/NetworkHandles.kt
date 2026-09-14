package com.arashivision.sdk.demo.util

/** Track identities, not capabilities queried after a network has already vanished. */
internal class NetworkHandles<N> {
    @Volatile var wifi: N? = null
        private set
    @Volatile var cellular: N? = null
        private set

    @Synchronized fun update(network: N, isWifi: Boolean, isCellular: Boolean) {
        if (isWifi) wifi = network else if (wifi == network) wifi = null
        if (isCellular) cellular = network else if (cellular == network) cellular = null
    }

    @Synchronized fun lost(network: N) {
        if (wifi == network) wifi = null
        if (cellular == network) cellular = null
    }
}
