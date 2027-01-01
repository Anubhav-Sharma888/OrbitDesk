# Preserve WebView JavaScript bridge methods under R8/ProGuard optimization.
-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.workenvoy.app.MainActivity$NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
