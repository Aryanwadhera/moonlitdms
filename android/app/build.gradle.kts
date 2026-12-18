import java.io.File
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release signing material is NEVER committed. It comes from the environment or from
// ~/.moonlit-secrets/android/keystore.properties (keys: storeFile, storePassword, keyAlias, keyPassword).
val secretsFile = File(System.getProperty("user.home"), ".moonlit-secrets/android/keystore.properties")
val secretProps = Properties().apply {
    if (secretsFile.exists()) secretsFile.inputStream().use { load(it) }
}

fun secret(envName: String, propName: String): String? =
    System.getenv(envName)?.takeIf { it.isNotBlank() } ?: secretProps.getProperty(propName)?.takeIf { it.isNotBlank() }

val releaseStoreFile = secret("MOONLIT_AGENT_KEYSTORE", "storeFile")
val releaseStorePassword = secret("MOONLIT_AGENT_KEYSTORE_PASSWORD", "storePassword")
val releaseKeyAlias = secret("MOONLIT_AGENT_KEY_ALIAS", "keyAlias")
val releaseKeyPassword = secret("MOONLIT_AGENT_KEY_PASSWORD", "keyPassword")
// Build-time allowlist of moonlitdms hosts the agent will ever enroll with or talk to (comma separated).
// Debug builds default to the production host; RELEASE builds fail unless -PmoonlitDmsHosts=... is given.
val defaultDmsHosts = "nautical-seahorse-233.convex.site"
val dmsHostsProp: String? = providers.gradleProperty("moonlitDmsHosts").orNull?.trim()?.takeIf { it.isNotEmpty() }
val dmsHostsValue = (dmsHostsProp ?: defaultDmsHosts)
require(dmsHostsValue.split(",").all { it.trim().matches(Regex("[A-Za-z0-9.-]+")) }) {
    "moonlitDmsHosts must be a comma-separated list of bare host names"
}

val haveReleaseKey = releaseStoreFile != null && releaseStorePassword != null &&
    releaseKeyAlias != null && releaseKeyPassword != null

android {
    namespace = "company.moonlit.agent"
    compileSdk = 35

    defaultConfig {
        applicationId = "company.moonlit.agent"
        minSdk = 28
        targetSdk = 35
        versionCode = 10
        versionName = "1.5.0"
    }

    defaultConfig {
        buildConfigField("String", "DMS_HOSTS", "\"" + dmsHostsValue.split(",").joinToString(",") { it.trim().lowercase() } + "\"")
    }

    signingConfigs {
        if (haveReleaseKey) {
            create("release") {
                storeFile = File(releaseStoreFile!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        debug {
            // Uses the default debug keystore. Debug builds are for test tablets only.
            applicationIdSuffix = null
        }
        release {
            isMinifyEnabled = false
            if (haveReleaseKey) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    lint {
        abortOnError = true
        warningsAsErrors = false
        checkReleaseBuilds = false
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

val checkMoonlitDmsHosts = tasks.register("checkMoonlitDmsHosts") {
    val provided = dmsHostsProp
    doLast {
        if (provided == null) {
            throw GradleException(
                "Release builds require -PmoonlitDmsHosts=<host[,host]> (the moonlitdms host allowlist baked into the APK). " +
                    "Example: -PmoonlitDmsHosts=$defaultDmsHosts",
            )
        }
    }
}
tasks.matching { it.name == "preReleaseBuild" }.configureEach { dependsOn(checkMoonlitDmsHosts) }

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.work:work-runtime-ktx:2.9.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
    testImplementation("org.json:json:20240303")
}
