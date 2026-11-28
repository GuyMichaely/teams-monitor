plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}

val appVersionCode = providers.gradleProperty("appVersionCode").orNull?.toInt() ?: 1
val appVersionName = providers.gradleProperty("appVersionName").orNull ?: "1.0"

android {
    namespace = "com.guymichaely.teamsmonitor"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.guymichaely.teamsmonitor"
        minSdk = 26
        targetSdk = 34
        versionCode = appVersionCode
        versionName = appVersionName
    }

    // Two apps that install side by side (user decision, November 28, 2026): prod is the
    // live app built from main; mvp has its own ID, name, icon and release stream.
    flavorDimensions += "stream"
    productFlavors {
        create("prod") { dimension = "stream" }
        create("mvp") {
            dimension = "stream"
            applicationIdSuffix = ".mvp"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.work:work-runtime:2.9.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation(platform("com.google.firebase:firebase-bom:34.18.0"))
    implementation("com.google.firebase:firebase-messaging")
}
