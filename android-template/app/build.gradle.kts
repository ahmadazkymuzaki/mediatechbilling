import java.io.File

plugins {
    alias(libs.plugins.android.application)
    id("com.google.gms.google-services")
}

fun prop(name: String, defaultVal: String): String =
    (project.findProperty(name)?.toString()?.takeIf { it.isNotBlank() }) ?: defaultVal

fun escapeJavaStr(raw: String): String =
    "\"" + raw.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

val targetPortal = prop("mtPortalFlavor", "")
val overrideAppId = prop("mtAppId", "")
val overrideAppName = prop("mtAppName", "")
val overridePortalUrl = prop("mtPortalUrl", "")
val overrideVersionName = prop("mtVersionName", "1.0.0")
val overrideVersionCode = prop("mtVersionCode", "1").toIntOrNull() ?: 1
val overrideMinSdk = prop("mtMinSdk", "24").toIntOrNull() ?: 24
val overrideTargetSdk = prop("mtTargetSdk", "36").toIntOrNull() ?: 36
val overrideChannelId = prop("mtNotifChannelId", "sibango_fcm_notifications")
val overrideChannelName = prop("mtNotifChannelName", "MediaTech Push Notifications")

val envKeystorePath = System.getenv("MT_KEYSTORE_PATH") ?: ""
val envStorePassword = System.getenv("MT_KEYSTORE_PASSWORD") ?: ""
val envKeyAlias = System.getenv("MT_KEY_ALIAS") ?: ""
val envKeyPassword = System.getenv("MT_KEY_PASSWORD") ?: ""

android {
    namespace = "com.sibango.net"
    compileSdk {
        version = release(36) {
            minorApiLevel = 1
        }
    }

    defaultConfig {
        applicationId = "com.sibango.net"
        minSdk = overrideMinSdk
        targetSdk = overrideTargetSdk
        versionCode = overrideVersionCode
        versionName = overrideVersionName

        buildConfigField("String", "NOTIF_CHANNEL_ID", escapeJavaStr(overrideChannelId))
        buildConfigField("String", "NOTIF_CHANNEL_NAME", escapeJavaStr(overrideChannelName))
        manifestPlaceholders["notifChannelId"] = overrideChannelId

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (envKeystorePath.isNotBlank() && File(envKeystorePath).exists()) {
            create("portalRelease") {
                storeFile = File(envKeystorePath)
                storePassword = envStorePassword
                keyAlias = envKeyAlias
                keyPassword = if (envKeyPassword.isNotBlank()) envKeyPassword else envStorePassword
                enableV1Signing = true
                enableV2Signing = true
            }
        }
    }

    flavorDimensions += "version"
    productFlavors {
        val defaultFlavors = listOf(
            Triple("customer", "com.sibango.net.customer", Pair("MediaTech Customer", "https://sibango.net/customer/login")),
            Triple("admin", "com.sibango.net.admin", Pair("MediaTech Admin", "https://sibango.net/admin/login")),
            Triple("collector", "com.sibango.net.collector", Pair("MediaTech Kolektor", "https://sibango.net/collector/login")),
            Triple("teknisi", "com.sibango.net.teknisi", Pair("Portal Teknisi", "https://sibango.net/technician/login"))
        )

        for ((flavorName, defPkg, meta) in defaultFlavors) {
            // Strict 1 Portal = 1 Build: when mtPortalFlavor is set, register ONLY that portal's flavor!
            if (targetPortal.isNotBlank() && targetPortal != flavorName) continue

            create(flavorName) {
                dimension = "version"
                applicationId = if (targetPortal == flavorName && overrideAppId.isNotBlank()) overrideAppId else defPkg
                val finalAppName = if (targetPortal == flavorName && overrideAppName.isNotBlank()) overrideAppName else meta.first
                val finalUrl = if (targetPortal == flavorName && overridePortalUrl.isNotBlank()) overridePortalUrl else meta.second
                resValue("string", "app_name", finalAppName)
                buildConfigField("String", "BASE_URL", escapeJavaStr(finalUrl))
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfigs.findByName("portalRelease")?.let {
                signingConfig = it
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }

    buildFeatures {
        viewBinding = true
        buildConfig = true
        resValues = true
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.core.splashscreen)
    implementation(libs.androidx.appcompat)
    implementation(libs.material)
    implementation(libs.androidx.recyclerview)
    implementation(libs.androidx.constraintlayout)
    implementation(libs.androidx.lifecycle.livedata.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.ktx)
    implementation(libs.androidx.navigation.fragment.ktx)
    implementation(libs.androidx.navigation.ui.ktx)

    // Firebase Cloud Messaging
    implementation(platform("com.google.firebase:firebase-bom:33.9.0"))
    implementation("com.google.firebase:firebase-messaging-ktx")
    implementation("com.google.firebase:firebase-analytics-ktx")

    testImplementation(libs.junit)
    androidTestImplementation(libs.androidx.junit)
    androidTestImplementation(libs.androidx.espresso.core)
}
