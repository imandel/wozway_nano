plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
}

// Thin app shell: one foreground service owns the camera; UI and remote commands call it.
// Same application ID as the legacy :app so `adb install -r` replaces it and keeps app data.
android {
    namespace = "com.wozway.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.wozway.app"
        minSdk = 29
        targetSdk = 35
        versionCode = 59
        versionName = libs.versions.wozway.get()
        ndk { abiFilters += listOf("arm64-v8a") }
    }

    buildTypes {
        release { isMinifyEnabled = false }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlin {
        compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) }
    }
    packaging {
        resources.excludes += "META-INF/rxjava.properties"
        jniLibs.pickFirsts += "lib/arm64-v8a/libc++_shared.so"
    }
}

dependencies {
    implementation(project(":camera"))
    implementation(project(":media"))
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.google.android.gms:play-services-location:21.3.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
}
