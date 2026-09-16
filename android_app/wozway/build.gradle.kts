import java.util.Properties
import java.io.File

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
}

// Opt-in only. Debug/unsigned builds never require signing material. Keep the property file
// outside the working copy; no credentials or keystores are bundled by this project.
val signedReleaseRequested = gradle.startParameter.taskNames.any { it.substringAfterLast(':') == "assembleSignedRelease" }
val signingValues = Properties()
if (signedReleaseRequested) {
    System.getenv("WOZWAY_SIGNING_PROPERTIES")?.let { path ->
        val privateFile = file(path)
        require(privateFile.isFile && !privateFile.canonicalPath.startsWith(rootProject.projectDir.parentFile.canonicalPath + File.separator)) {
            "Signing properties must be a private file outside the working copy"
        }
        privateFile.inputStream().use { signingValues.load(it) }
    }
}
fun signingValue(name: String): String? = System.getenv("WOZWAY_$name") ?: signingValues.getProperty(name)
if (signedReleaseRequested) {
    require(listOf("KEYSTORE", "STORE_PASSWORD", "KEY_ALIAS", "KEY_PASSWORD").all { !signingValue(it).isNullOrBlank() }) { "Private release signing configuration is required" }
    val keystore = File(signingValue("KEYSTORE")!!)
    val workingCopy = rootProject.projectDir.parentFile.canonicalPath + File.separator
    require(keystore.isAbsolute && keystore.isFile &&
        !keystore.absoluteFile.normalize().path.startsWith(workingCopy) && !keystore.canonicalPath.startsWith(workingCopy)) {
        "Release keystore must be an absolute private path outside the working copy"
    }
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
        versionCode = providers.environmentVariable("WOZWAY_VERSION_CODE").orNull?.toInt()?.also { require(it >= 60) } ?: 61
        versionName = libs.versions.wozway.get()
        ndk { abiFilters += listOf("arm64-v8a") }
    }

    if (signedReleaseRequested) {
        signingConfigs.create("privateRelease") {
            storeFile = file(signingValue("KEYSTORE")!!)
            storePassword = signingValue("STORE_PASSWORD")
            keyAlias = signingValue("KEY_ALIAS")
            keyPassword = signingValue("KEY_PASSWORD")
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            if (signedReleaseRequested) signingConfig = signingConfigs.getByName("privateRelease")
        }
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
    testImplementation("org.json:json:20240303")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
}

tasks.register("assembleSignedRelease") {
    group = "build"
    description = "Build with private release signing; fail closed if signing material is absent. Never installs."
    dependsOn("assembleRelease")
    doFirst { check(signedReleaseRequested) { "Invoke :wozway:assembleSignedRelease explicitly; unsigned aliases are refused" } }
}
