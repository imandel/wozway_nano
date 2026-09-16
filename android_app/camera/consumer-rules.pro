# SDK 2.1.5 shutdown guard reads this context to observe unmapped capture-status replies.
-keepclassmembers class com.arashivision.sdk.camera.core.DeviceCoreImpl {
    com.arashivision.sdk.camera.core.DeviceContext context;
}
