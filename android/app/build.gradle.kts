plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "it.castboard.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "eu.castboard.lim"
        minSdk = 26
        targetSdk = 34
        versionCode = 3
        versionName = "1.2"
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }   // tutti i telefoni reali; APK più leggero
    }
    // La chiave di firma arriva dal workflow (variabili d'ambiente) e non viene mai salvata nel repository.
    val ksFile = System.getenv("CB_KEYSTORE")?.let { file(it) }
    val ksPass = System.getenv("CB_KEYPASS")
    signingConfigs {
        if (ksFile != null && ksFile.exists() && ksPass != null) {
            create("castboard") {
                storeFile = ksFile
                storePassword = ksPass
                keyAlias = "castboard"
                keyPassword = ksPass
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            isDebuggable = false
            signingConfig = signingConfigs.findByName("castboard") ?: signingConfigs.getByName("debug")
        }
    }
    buildFeatures { buildConfig = true }
    flavorDimensions += "tipo"
    productFlavors {
        // Si installa ovunque: schermo + audio, niente servizio Accessibilità (Play Protect non la blocca)
        create("standard") {
            dimension = "tipo"
            buildConfigField("boolean", "TOUCH", "false")
        }
        // Con il tocco dalla LIM: usa il servizio Accessibilità
        create("touch") {
            dimension = "tipo"
            versionNameSuffix = "-touch"
            buildConfigField("boolean", "TOUCH", "true")
        }
    }
    packaging {
        jniLibs { useLegacyPackaging = true }   // librerie native estratte all'installazione: più compatibile
    }
    lint { checkReleaseBuilds = false }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("io.getstream:stream-webrtc-android:1.1.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
}
