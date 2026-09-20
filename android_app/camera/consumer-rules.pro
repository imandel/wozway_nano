# SDK 2.1.5 shutdown guard reads this context to observe unmapped capture-status replies.
-keepclassmembers class com.arashivision.sdk.camera.core.DeviceCoreImpl {
    com.arashivision.sdk.camera.core.DeviceContext context;
}
# SDK 2.1.5 read-only full-destruction barrier. Never infer release from isConnected().
-keepnames class com.arashivision.sdk.common.coroutine.BaseCoroutine
-keepnames class com.arashivision.sdk.camera.service.preview.CameraPreviewService
-keepnames class com.arashivision.sdk.camera.service.preview.PreviewStreamDispatcher
-keepnames class com.arashivision.sdk.camera.provider.CameraModuleProviderImpl
-keepclassmembers class com.arashivision.sdk.common.coroutine.BaseCoroutine {
    boolean isDestroyed;
    kotlinx.coroutines.sync.Mutex mutex;
    kotlinx.coroutines.CompletableJob parentJob;
}
-keepclassmembers class com.arashivision.sdk.camera.service.preview.CameraPreviewService {
    com.arashivision.sdk.camera.service.preview.PreviewStreamDispatcher streamDispatcher;
}
-keepclassmembers class com.arashivision.sdk.camera.service.preview.PreviewStreamDispatcher {
    kotlinx.coroutines.channels.Channel channel;
}
-keepclassmembers class com.arashivision.sdk.camera.provider.CameraModuleProviderImpl {
    static com.arashivision.sdk.camera.api.CameraDevice usbCamera;
}
