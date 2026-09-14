package com.arashivision.sdk.demo.util

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiInfo
import android.text.TextUtils
import com.arashivision.sdk.demo.InstaApp
import com.arashivision.sdk.demo.ext.connectivityManager
import com.arashivision.sdk.demo.ext.wifiManager
import com.elvishew.xlog.Logger
import com.elvishew.xlog.XLog


object NetworkManager {

    private val logger: Logger = XLog.tag(NetworkManager::class.java.getSimpleName()).build()

    private val handles = NetworkHandles<Network>()
    val mobileNet: Network? get() = handles.cellular
    val wifiNet: Network? get() = handles.wifi

    val cameraNet: Network?
        get() {
            connectivityManager.allNetworks.forEach { network ->
                connectivityManager.getNetworkCapabilities(network)?.let {
                    if (!it.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                        return@forEach
                    }
                    if (it.transportInfo is WifiInfo) {
                        val wifiInfoAddress =
                            parseIpAddress((it.transportInfo as WifiInfo).ipAddress)
                        val connectionInfoAddress =
                            parseIpAddress(wifiManager.connectionInfo.ipAddress)
                        if (TextUtils.equals(wifiInfoAddress, connectionInfoAddress)) {
                            return network
                        }
                    }
                }
            }
            return null
        }

    private var mNetworkCallback: ConnectivityManager.NetworkCallback? = null

    @Synchronized fun startNetworkListener() {
        if (mNetworkCallback != null) return
        val connManager: ConnectivityManager =
            InstaApp.instance.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .build()

        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                handles.update(
                    network,
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                )
            }

            override fun onLost(network: Network) {
                logger.d("onLost ==>" + network.networkHandle)
                handles.lost(network)
            }
        }
        connManager.registerNetworkCallback(request, callback)
        mNetworkCallback = callback
    }


    private fun parseIpAddress(ip: Int): String {
        return ((ip and 0xFF).toString() + "." +  // 提取第 4 字节（最低位）
                ((ip ushr 8) and 0xFF) + "." +  // 提取第 3 字节
                ((ip ushr 16) and 0xFF) + "." +  // 提取第 2 字节
                ((ip ushr 24) and 0xFF)) // 提取第 1 字节（最高位）
    }
}
