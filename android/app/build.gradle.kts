plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val runNumber = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()
// 发布流程传入的版本号（单调递增，应用内更新据此判断新旧）
val versionCodeEnv = System.getenv("VERSION_CODE")?.toIntOrNull() ?: runNumber
val versionNameEnv = System.getenv("VERSION_NAME") ?: "1.0.$runNumber"
// 构建时写入默认服务器地址（GitHub 仓库变量 SERVER_URL），电视上就不用手输
val defaultServer = (System.getenv("DEFAULT_SERVER_URL") ?: "").trim().replace("\"", "")

android {
    namespace = "com.libretv.box"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.libretv.box"
        minSdk = 21
        targetSdk = 35
        versionCode = versionCodeEnv
        versionName = versionNameEnv
        buildConfigField("String", "DEFAULT_SERVER_URL", "\"$defaultServer\"")
    }

    buildFeatures {
        buildConfig = true
    }

    // 固定签名：以后新版本可以直接覆盖安装，播放记录等数据不丢
    signingConfigs {
        create("release") {
            storeFile = file("tv-release.keystore")
            storePassword = "libretvbox"
            keyAlias = "libretvbox"
            keyPassword = "libretvbox"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName("release")
        }
        debug {
            signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }
}
