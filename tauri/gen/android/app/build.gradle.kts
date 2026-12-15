import groovy.json.JsonSlurper
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// Built by scripts/package_android.py: it puts libhopline_shell.so per ABI in src/main/jniLibs,
// the page and tauri.conf.json in src/main/assets, and the launcher icons in src/main/res.
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val tauriConfig = JsonSlurper().parse(file("../../../tauri.conf.json")) as Map<*, *>
val androidConfig = (tauriConfig["bundle"] as Map<*, *>)["android"] as Map<*, *>

android {
    compileSdk = 36
    namespace = "dev.hopline.app"
    defaultConfig {
        applicationId = "dev.hopline.app"
        minSdk = (androidConfig["minSdkVersion"] as Number).toInt()
        // 35 keeps the hand-built app's layout: Android 15 lets apps at 35 opt out of
        // edge-to-edge (values-v35/themes.xml); at 36 the opt-out is ignored.
        targetSdk = 35
        // Above the hand-built app's 46, so this installs as an update over it.
        versionCode = (androidConfig["versionCode"] as Number).toInt()
        versionName = tauriConfig["version"] as String
        // Emulator test builds only (package_android.py --e2e): lets the test read the page's
        // console over chrome://inspect. Always false in the APK people install.
        buildConfigField("boolean", "E2E", if (System.getenv("HOPLINE_E2E_BUILD") == "1") "true" else "false")
    }
    signingConfigs {
        // The existing Hopline key, converted to PKCS#12 in a private temporary folder by
        // package_android.py. Never stored in the project.
        create("hopline") {
            val store = System.getenv("HOPLINE_KEYSTORE")
            if (store != null) {
                storeFile = file(store)
                storeType = "PKCS12"
                storePassword = System.getenv("HOPLINE_KEYSTORE_PASSWORD")
                keyAlias = "hopline"
                keyPassword = System.getenv("HOPLINE_KEYSTORE_PASSWORD")
            }
        }
    }
    buildTypes {
        getByName("release") {
            isDebuggable = false
            isJniDebuggable = false
            isMinifyEnabled = true
            isShrinkResources = true
            signingConfig = signingConfigs.getByName("hopline")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
                "proguard-tauri.pro",
                "src/main/java/dev/hopline/app/generated/proguard-wry.pro",
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
    packaging {
        // The Rust library is already stripped; keep it compressed in the APK like 1.45.
        jniLibs.useLegacyPackaging = true
    }
    lint {
        checkReleaseBuilds = true
        abortOnError = true
        fatal += "NewApi"
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
}

apply(from = file("tauri.build.gradle.kts"))
