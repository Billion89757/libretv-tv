# 网页通过 window.LibreTVBox 调用的原生方法
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
