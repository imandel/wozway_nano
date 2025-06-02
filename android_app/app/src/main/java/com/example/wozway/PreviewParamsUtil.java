package com.example.wozway;

import com.arashivision.graphicpath.render.source.AssetInfo;
import com.arashivision.insta360.basemedia.asset.WindowCropInfo;
import com.arashivision.insta360.basemedia.model.offset.OffsetData;
import com.arashivision.sdkcamera.camera.InstaCameraManager;
import com.arashivision.sdkmedia.player.capture.CaptureParamsBuilder;

public class PreviewParamsUtil {

    public static CaptureParamsBuilder getCaptureParamsBuilder() {
        AssetInfo assetInfo = InstaCameraManager.getInstance().getConvertAssetInfo();
        AssetInfo stabAssetInfo = InstaCameraManager.getInstance().getStabConvertAssetInfo();

        return new CaptureParamsBuilder()
                .setCameraType(InstaCameraManager.getInstance().getCameraType())
                .setRenderModelType(InstaCameraManager.getInstance().getSupportRenderModelType())
                .setMediaOffset(InstaCameraManager.getInstance().getMediaOffset())
                .setMediaOffsetV2(InstaCameraManager.getInstance().getMediaOffsetV2())
                .setMediaOffsetV3(InstaCameraManager.getInstance().getMediaOffsetV3())
                .setOffsetData(getPlayerOffsetData(assetInfo))
                .setAssetInfo(assetInfo)
                .setStabOffset(getPlayerOffsetData(stabAssetInfo) != null ? getPlayerOffsetData(stabAssetInfo).getOffsetV1() : null)
                .setCameraSelfie(InstaCameraManager.getInstance().isCameraSelfie())
                .setGyroTimeStamp(InstaCameraManager.getInstance().getGyroTimeStamp())
                .setBatteryType(InstaCameraManager.getInstance().getBatteryType())
                .setWindowCropInfo(windowCropInfoConversion(InstaCameraManager.getInstance().getWindowCropInfo()));
    }

    public static WindowCropInfo windowCropInfoConversion(com.arashivision.onecamera.camerarequest.WindowCropInfo cameraWindowCropInfo) {
        if (cameraWindowCropInfo == null) return null;
        WindowCropInfo windowCropInfo = new WindowCropInfo();
        windowCropInfo.setDesHeight(cameraWindowCropInfo.getDstHeight());
        windowCropInfo.setDesWidth(cameraWindowCropInfo.getDstWidth());
        windowCropInfo.setSrcHeight(cameraWindowCropInfo.getSrcHeight());
        windowCropInfo.setSrcWidth(cameraWindowCropInfo.getSrcWidth());
        windowCropInfo.setOffsetX(cameraWindowCropInfo.getOffsetX());
        windowCropInfo.setOffsetY(cameraWindowCropInfo.getOffsetY());
        return windowCropInfo;
    }

    public static OffsetData getPlayerOffsetData(AssetInfo assetInfo) {
        if (assetInfo == null) {
            return null;
        }

        // Simple implementation - just create with the basic offsets
        return new OffsetData(
                InstaCameraManager.getInstance().getMediaOffset(),
                InstaCameraManager.getInstance().getMediaOffsetV2(),
                InstaCameraManager.getInstance().getMediaOffsetV3(),
                null
        );
    }
}