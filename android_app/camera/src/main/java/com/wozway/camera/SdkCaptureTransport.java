package com.wozway.camera;

import com.arashivision.sdk.camera.api.CameraDevice;
import com.arashivision.sdk.camera.core.DeviceContext;
import com.arashivision.sdk.camera.core.DeviceCore;
import com.arashivision.sdk.camera.core.DeviceCoreImpl;
import com.arashivision.sdk.camera.service.CameraDeviceInternal;
import java.lang.reflect.Field;

/** Pinned SDK 2.1.5 bridge: no new connection, listener replacement or custom wire protocol. */
final class SdkCaptureTransport {
    static DeviceContext contextFrom(CameraDevice device) throws ReflectiveOperationException {
        // Java can name the SDK's public, Kotlin-internal getter. The context is private.
        // Fail closed if this SDK layout changes; never fall back to capture.isWorking(),
        // which returns false on query failure, or mapped enums which default unknown to idle.
        DeviceCore core = ((CameraDeviceInternal) device).getDeviceCore$verticalCamera_release();
        Field field = DeviceCoreImpl.class.getDeclaredField("context");
        field.setAccessible(true);
        return (DeviceContext) field.get(core);
    }
}
