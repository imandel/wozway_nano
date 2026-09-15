package com.wozway.app

import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.Context

/** Required for device-owner provisioning. No policies are enforced by this receiver itself. */
class DeviceAdmin : DeviceAdminReceiver() {
    companion object {
        fun isDeviceOwner(context: Context): Boolean =
            context.getSystemService(DevicePolicyManager::class.java).isDeviceOwnerApp(context.packageName)
    }
}
