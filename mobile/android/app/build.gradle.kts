import java.io.FileInputStream
import java.util.Properties

plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// FCM: تُطبَّق إضافة Google Services شرطياً عند وجود google-services.json —
// بهذا يبقى البناء يعمل في بيئة التطوير بلا ملف Firebase، وبمجرد وضع
// الملف في مكانه تُنشَّط الإعدادات تلقائياً (docs/PUSH-SETUP.md).
// بلوك plugins في Kotlin DSL لا يتيح استدعاء file() (Unresolved reference:
// اكتشفه بناء AAB الأول) — التطبيق الشرطي هنا هو النمط الصحيح لأن
// الإضافة معلنة في settings.gradle.kts بـ apply false.
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}

val keystoreProperties = Properties()
val keystorePropertiesFile = rootProject.file("key.properties")
if (keystorePropertiesFile.exists()) {
    FileInputStream(keystorePropertiesFile).use { keystoreProperties.load(it) }
}

fun propOrEnv(key: String, envName: String): String? =
    (keystoreProperties.getProperty(key) ?: System.getenv(envName))?.trim()?.takeIf { it.isNotEmpty() }

val releaseStoreFilePath = propOrEnv("storeFile", "ANDROID_KEYSTORE_PATH")
val releaseStorePassword = propOrEnv("storePassword", "ANDROID_KEYSTORE_PASSWORD")
val releaseKeyAlias = propOrEnv("keyAlias", "ANDROID_KEY_ALIAS")
val releaseKeyPassword = propOrEnv("keyPassword", "ANDROID_KEY_PASSWORD")
val hasReleaseSigning = listOf(
    releaseStoreFilePath,
    releaseStorePassword,
    releaseKeyAlias,
    releaseKeyPassword,
).all { !it.isNullOrBlank() }

android {
    namespace = "com.rasan.rasan_mobile"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
        // flutter_local_notifications يتطلب Java 8+ API desugaring —
        // اكتشفه بناء AAB (checkReleaseAarMetadata).
        isCoreLibraryDesugaringEnabled = true
    }

    defaultConfig {
        applicationId = "com.rasan.rasan_mobile"
        // firebase_core 3.x يتطلب minSdk ≥ 23 (Firebase Android SDK requirements).
        minSdk = maxOf(23, flutter.minSdkVersion)
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        create("release") {
            if (hasReleaseSigning) {
                storeFile = file(releaseStoreFilePath!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

dependencies {
    // يلزم مع isCoreLibraryDesugaringEnabled — أعلى إصدار مطلوب بواسطة
    // flutter_local_notifications (java.time وغيرها على minSdk 23).
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")
}
