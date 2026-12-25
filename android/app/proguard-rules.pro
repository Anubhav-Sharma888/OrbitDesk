# Preserve WebView JavaScript bridge methods under R8/ProGuard optimization.
-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.orbitdesk.app.MainActivity$NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
