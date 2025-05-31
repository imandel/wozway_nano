package com.example.wozway;

import android.app.Application;
import com.arashivision.sdkcamera.InstaCameraSDK;
import com.arashivision.sdkmedia.InstaMediaSDK;

public class MyApp extends Application {

    private static MyApp sInstance;

    @Override
    public void onCreate() {
        super.onCreate();
        sInstance = this;

        // Initialize Insta360 Camera SDK
        InstaCameraSDK.init(this);

        // Initialize Insta360 Media SDK
        InstaMediaSDK.init(this);
    }

    public static MyApp getInstance() {
        return sInstance;
    }
}