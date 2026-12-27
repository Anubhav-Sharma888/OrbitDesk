package com.orbitdesk.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Insets;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * OrbitDesk Android WebView wrapper with:
 * - Android 15/16 (API 35-36) edge-to-edge WindowInsets padding + WebView-synced system bar polarity.
 * - Slim non-overlapping native top strip shown ONLY in offline demo mode.
 * - Real Chrome Custom Tabs + orbitdesk://auth OAuth 2.1 + mandatory PKCE (S256).
 * - 30-day silent refresh token exchange (single-flight, delegated to TokenVault AES-256-GCM).
 * - Haven v3.0 Saved Servers picker (delegated to ServerDialog).
 * - window.OrbitDeskNative JS bridge with strict committed-origin trust checks.
 */
public class MainActivity extends Activity {
    private static final String OAUTH_CLIENT_ID = "orbitdesk-android";
    static final String OAUTH_REDIRECT_URI = "orbitdesk://auth";
    static final String OAUTH_APP_LINK_PATH = "/oauth/android-callback";
    private static final String OAUTH_SCOPES = "orbitdesk:read orbitdesk:write orbitdesk:sync";
    private static final String LOCAL_DEMO_URL = "file:///android_asset/orbitdesk.html";
    static final String LOCAL_DEMO_PATH = "/android_asset/orbitdesk.html";

    private static final int TOKEN_HTTP_CONNECT_TIMEOUT_MS = 8000;
    private static final int TOKEN_HTTP_READ_TIMEOUT_MS = 10000;
    private static final int REQ_AUDIO_PERMISSION = 1001;

    // Demo strip colors (main palette lives in ServerDialog) — hex literals keep <clinit> pure Java for JVM tests
    private static final int COLOR_DEMO_BG_LIGHT = 0xFFE0F2EF;
    private static final int COLOR_DEMO_FG_LIGHT = 0xFF142624;
    private static final int COLOR_DEMO_BG_DARK = 0xFF193533;
    private static final int COLOR_DEMO_FG_DARK = 0xFFE8F1EF;

    private final ExecutorService executor = Executors.newFixedThreadPool(2);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final SecureRandom secureRandom = new SecureRandom();
    private final Object refreshLock = new Object();

    private TokenVault tokenVault;
    private LinearLayout rootLayout;
    private WebView webView;
    private LinearLayout demoBar;
    private TextView demoLabel;
    private TextView connectBtn;
    private OnBackInvokedCallback backCallback;
    private volatile String lastCommittedOrigin = "";
    private volatile boolean lastCommittedIsLocalDemo = false;
    private volatile boolean lastLoadFailed = false;
    private volatile String webThemeOverride = null;
    private volatile boolean authCallbackInProgress = false;
    private PermissionRequest pendingAudioPermissionRequest;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        tokenVault = new TokenVault(this);

        String savedTheme = tokenVault.getThemeMode();
        if ("dark".equals(savedTheme) || "light".equals(savedTheme)) {
            webThemeOverride = savedTheme;
        }

        // Auto-migrate existing KEY_SERVER_URL into Saved Servers on first launch.
        ServerDialog.loadSavedServers(tokenVault);

        rootLayout = new LinearLayout(this);
        rootLayout.setOrientation(LinearLayout.VERTICAL);

        // Edge-to-edge WindowInsets padding (Android 15/16 API 35-36 safe).
        rootLayout.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Insets bars = insets.getInsets(
                        WindowInsets.Type.statusBars()
                                | WindowInsets.Type.displayCutout()
                                | WindowInsets.Type.navigationBars()
                                | WindowInsets.Type.ime()
                );
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            } else {
                v.setPadding(
                        insets.getSystemWindowInsetLeft(),
                        insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(),
                        insets.getSystemWindowInsetBottom()
                );
                return insets.consumeSystemWindowInsets();
            }
        });

        // Slim non-overlapping utility strip shown ONLY in offline demo mode (above WebView).
        demoBar = new LinearLayout(this);
        demoBar.setOrientation(LinearLayout.HORIZONTAL);
        demoBar.setGravity(Gravity.CENTER_VERTICAL);
        demoBar.setPadding(ServerDialog.dp(this, 14), ServerDialog.dp(this, 8),
                ServerDialog.dp(this, 14), ServerDialog.dp(this, 8));

        demoLabel = new TextView(this);
        demoLabel.setText("Offline demo \u00b7 Sample data");
        demoLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        demoBar.addView(demoLabel, new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
        ));

        connectBtn = new TextView(this);
        connectBtn.setText("Connect server");
        connectBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        connectBtn.setPadding(ServerDialog.dp(this, 10), ServerDialog.dp(this, 4),
                ServerDialog.dp(this, 2), ServerDialog.dp(this, 4));
        connectBtn.setOnClickListener(v -> showServerDialog());
        demoBar.addView(connectBtn);

        rootLayout.addView(demoBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        webView = new WebView(this);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            settings.setSafeBrowsingEnabled(true);
        }
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setBuiltInZoomControls(false);
        settings.setSupportMultipleWindows(true);

        applyThemeColors();

        webView.addJavascriptInterface(new NativeBridge(), "OrbitDeskNative");
        webView.setWebChromeClient(createWebChromeClient());
        webView.setWebViewClient(createWebViewClient());

        rootLayout.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
        ));

        setContentView(rootLayout);
        // Apply status & navigation bar icon polarity and insets AFTER setContentView attaches DecorView (Android 16 safe).
        applySystemBarsPolarity();
        rootLayout.post(() -> {
            applySystemBarsPolarity();
            rootLayout.requestApplyInsets();
        });
        registerBackNavigation();

        Intent launchIntent = getIntent();
        if (launchIntent != null && isAuthCallbackUri(launchIntent.getData())) {
            handleAuthCallback(launchIntent.getData());
        } else {
            triggerProactiveRefreshIfNeeded();
            loadCurrentTarget();
        }
    }

    private WebChromeClient createWebChromeClient() {
        return new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                if (isFinishing() || isDestroyed()) {
                    result.cancel();
                    return true;
                }
                AlertDialog dialog = new AlertDialog.Builder(
                        MainActivity.this, ServerDialog.dialogThemeResId(isDarkMode()))
                        .setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.cancel())
                        .create();
                dialog.show();
                ServerDialog.styleDialogButtons(dialog, isDarkMode());
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                if (isFinishing() || isDestroyed()) {
                    result.cancel();
                    return true;
                }
                AlertDialog dialog = new AlertDialog.Builder(
                        MainActivity.this, ServerDialog.dialogThemeResId(isDarkMode()))
                        .setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setNegativeButton("Cancel", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel())
                        .create();
                dialog.show();
                ServerDialog.styleDialogButtons(dialog, isDarkMode());
                return true;
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                WebView.HitTestResult hit = view.getHitTestResult();
                String extra = hit != null ? hit.getExtra() : null;
                if (extra != null && isValidHttpsUrl(extra)) {
                    openExternalBrowser(Uri.parse(extra));
                }
                return false;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                if (request == null) return;
                if (isFinishing() || isDestroyed() || !isTrustedServerOrigin()) {
                    request.deny();
                    return;
                }
                String requestOrigin = normalizeHttpsOrigin(request.getOrigin());
                String expectedOrigin = normalizeHttpsOrigin(tokenVault.getServerUrl());
                if (requestOrigin.isEmpty() || !requestOrigin.equals(expectedOrigin)
                        || !requestOrigin.equals(lastCommittedOrigin)) {
                    request.deny();
                    return;
                }
                String[] resources = request.getResources();
                boolean requestsAudio = false;
                if (resources != null) {
                    for (String res : resources) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                            requestsAudio = true;
                            break;
                        }
                    }
                }
                if (!requestsAudio) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[]{ PermissionRequest.RESOURCE_AUDIO_CAPTURE });
                } else {
                    clearPendingAudioPermissionRequest();
                    pendingAudioPermissionRequest = request;
                    requestPermissions(new String[]{ Manifest.permission.RECORD_AUDIO }, REQ_AUDIO_PERMISSION);
                }
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (request != null && request == pendingAudioPermissionRequest) {
                    pendingAudioPermissionRequest = null;
                }
                super.onPermissionRequestCanceled(request);
            }
        };
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_AUDIO_PERMISSION) return;
        PermissionRequest pending = pendingAudioPermissionRequest;
        pendingAudioPermissionRequest = null;
        if (pending == null) return;

        boolean granted = false;
        if (permissions != null && grantResults != null) {
            for (int i = 0; i < permissions.length && i < grantResults.length; i++) {
                if (Manifest.permission.RECORD_AUDIO.equals(permissions[i])
                        && grantResults[i] == PackageManager.PERMISSION_GRANTED) {
                    granted = true;
                    break;
                }
            }
        }

        if (!granted || isFinishing() || isDestroyed() || webView == null || !isTrustedServerOrigin()) {
            try {
                pending.deny();
            } catch (Exception ignored) {
                // Request may already be closed by WebView
            }
            return;
        }
        String requestOrigin = normalizeHttpsOrigin(pending.getOrigin());
        String expectedOrigin = normalizeHttpsOrigin(tokenVault.getServerUrl());
        if (requestOrigin.isEmpty() || !requestOrigin.equals(expectedOrigin)
                || !requestOrigin.equals(lastCommittedOrigin)) {
            try {
                pending.deny();
            } catch (Exception ignored) {
                // Request may already be closed by WebView
            }
            return;
        }
        pending.grant(new String[]{ PermissionRequest.RESOURCE_AUDIO_CAPTURE });
    }

    private void clearPendingAudioPermissionRequest() {
        PermissionRequest stale = pendingAudioPermissionRequest;
        pendingAudioPermissionRequest = null;
        if (stale != null) {
            try {
                stale.deny();
            } catch (Exception ignored) {
                // Request may already be closed by WebView
            }
        }
    }

    private WebViewClient createWebViewClient() {
        return new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                // Do not trust an origin until Chromium commits the navigation (onPageCommitVisible).
                clearCommittedOrigin(false);
                super.onPageStarted(view, url, favicon);
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                if (!lastLoadFailed) {
                    updateCommittedOrigin(url);
                }
                super.onPageCommitVisible(view, url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (!lastLoadFailed) {
                    updateCommittedOrigin(url);
                }
                super.onPageFinished(view, url);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    clearCommittedOrigin(true);
                }
                super.onReceivedError(view, request, error);
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
                if (request != null && request.isForMainFrame() && errorResponse != null
                        && errorResponse.getStatusCode() >= 400) {
                    clearCommittedOrigin(true);
                }
                super.onReceivedHttpError(view, request, errorResponse);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                if ("file".equalsIgnoreCase(scheme)) {
                    String fileHost = uri.getHost();
                    String filePath = uri.getPath();
                    return !((fileHost == null || fileHost.isEmpty()) && LOCAL_DEMO_PATH.equals(filePath));
                }
                if (isAuthCallbackUri(uri)) {
                    handleAuthCallback(uri);
                    return true;
                }
                String targetOrigin = normalizeHttpsOrigin(uri);
                if (targetOrigin.isEmpty()) {
                    return true;
                }
                String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.ROOT) : "";
                String path = uri.getPath() != null ? uri.getPath() : "";

                // Never run Google OAuth inside embedded WebView (403 disallowed_useragent).
                if (host.equals("accounts.google.com") || path.startsWith("/oauth/")) {
                    openCustomTab(uri);
                    return true;
                }

                String savedOrigin = normalizeHttpsOrigin(tokenVault.getServerUrl());
                if (!savedOrigin.isEmpty() && targetOrigin.equals(savedOrigin)) {
                    return false;
                }
                openExternalBrowser(uri);
                return true;
            }
        };
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (!authCallbackInProgress) {
            triggerProactiveRefreshIfNeeded();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        Uri data = intent != null ? intent.getData() : null;
        if (isAuthCallbackUri(data)) {
            handleAuthCallback(data);
        }
    }

    private void registerBackNavigation() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            backCallback = () -> {
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    finish();
                }
            };
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback
            );
        }
    }

    @Override
    protected void onDestroy() {
        clearPendingAudioPermissionRequest();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && backCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
            backCallback = null;
        }
        mainHandler.removeCallbacksAndMessages(null);
        if (tokenVault != null) {
            tokenVault.invalidateCache();
        }
        executor.shutdownNow();
        if (webView != null) {
            try {
                webView.stopLoading();
                webView.setWebChromeClient(null);
                webView.setWebViewClient(new WebViewClient());
                webView.removeJavascriptInterface("OrbitDeskNative");
                ViewGroup parent = (ViewGroup) webView.getParent();
                if (parent != null) {
                    parent.removeView(webView);
                }
                webView.removeAllViews();
                webView.destroy();
            } catch (Exception ignored) {
                // Best-effort cleanup during Activity teardown
            } finally {
                webView = null;
            }
        }
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applyThemeColors();
        applySystemBarsPolarity();
    }

    private boolean isDarkMode() {
        String override = webThemeOverride;
        if ("dark".equals(override)) return true;
        if ("light".equals(override)) return false;
        int nightMask = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return nightMask == Configuration.UI_MODE_NIGHT_YES;
    }

    private void applyThemeColors() {
        boolean dark = isDarkMode();
        int bg = dark ? ServerDialog.COLOR_DARK_BG : ServerDialog.COLOR_LIGHT_BG;
        if (getWindow() != null) {
            getWindow().setBackgroundDrawable(new ColorDrawable(bg));
        }
        if (rootLayout != null) {
            rootLayout.setBackgroundColor(bg);
        }
        if (webView != null) {
            webView.setBackgroundColor(bg);
        }
        if (demoBar != null) {
            demoBar.setBackgroundColor(dark ? COLOR_DEMO_BG_DARK : COLOR_DEMO_BG_LIGHT);
        }
        if (demoLabel != null) {
            demoLabel.setTextColor(dark ? COLOR_DEMO_FG_DARK : COLOR_DEMO_FG_LIGHT);
        }
        if (connectBtn != null) {
            connectBtn.setTextColor(dark ? ServerDialog.COLOR_ERROR_DARK : ServerDialog.COLOR_ACCENT);
        }
    }

    @SuppressWarnings("deprecation")
    private void applySystemBarsPolarity() {
        if (getWindow() == null) return;
        boolean dark = isDarkMode();
        int barColor = dark ? ServerDialog.COLOR_DARK_BG : ServerDialog.COLOR_LIGHT_BG;
        getWindow().setBackgroundDrawable(new ColorDrawable(barColor));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // Prevent Android 10-16 from painting a translucent light scrim behind 3-button nav icons.
            getWindow().setNavigationBarContrastEnforced(false);
            getWindow().setStatusBarContrastEnforced(false);
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            getWindow().setStatusBarColor(barColor);
            getWindow().setNavigationBarColor(barColor);
        }
        if (getWindow().peekDecorView() == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(dark ? 0 : mask, mask);
            }
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            View decor = getWindow().getDecorView();
            int flags = decor.getSystemUiVisibility();
            int lightFlags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                    | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            flags = dark ? (flags & ~lightFlags) : (flags | lightFlags);
            decor.setSystemUiVisibility(flags);
        } else {
            View decor = getWindow().getDecorView();
            int flags = decor.getSystemUiVisibility();
            int lightFlags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            flags = dark ? (flags & ~lightFlags) : (flags | lightFlags);
            decor.setSystemUiVisibility(flags);
        }
    }

    private void loadCurrentTarget() {
        if (webView == null || isFinishing() || isDestroyed()) return;
        String saved = tokenVault.getServerUrl();
        clearCommittedOrigin(false);
        if (isValidHttpsUrl(saved)) {
            demoBar.setVisibility(View.GONE);
            webView.loadUrl(saved);
        } else {
            demoBar.setVisibility(View.VISIBLE);
            webView.loadUrl(LOCAL_DEMO_URL);
        }
    }

    private void showServerDialog() {
        ServerDialog.show(this, tokenVault, new ServerDialog.Callbacks() {
            @Override
            public boolean isDarkMode() {
                return MainActivity.this.isDarkMode();
            }

            @Override
            public void onConnectServer(String label, String url) {
                connectToServer(label, url);
            }

            @Override
            public void onSelectOfflineDemo() {
                synchronized (refreshLock) {
                    tokenVault.clearStoredTokens();
                }
                tokenVault.clearServerUrl();
                loadCurrentTarget();
            }
        });
    }

    private void connectToServer(String label, String rawUrl) {
        String candidate = stripTrailingSlash(rawUrl);
        if (!isValidHttpsUrl(candidate)) return;
        String previousOrigin = normalizeHttpsOrigin(tokenVault.getServerUrl());
        String nextOrigin = normalizeHttpsOrigin(candidate);
        boolean sameOrigin = !previousOrigin.isEmpty() && previousOrigin.equals(nextOrigin);
        if (!sameOrigin) {
            synchronized (refreshLock) {
                tokenVault.clearStoredTokens();
            }
        }
        ServerDialog.upsertSavedServer(tokenVault, label, candidate);
        tokenVault.setServerUrl(candidate);
        triggerProactiveRefreshIfNeeded();
        loadCurrentTarget();
    }

    // -------------------------------------------------------------------------
    // OAuth 2.1 PKCE + 30-Day Silent Refresh + Sign Out
    // -------------------------------------------------------------------------

    static String sanitizeLoginHint(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > 200) return null;
        if (!trimmed.matches("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$")) return null;
        return trimmed;
    }

    private String getConfiguredAppLinkHost() {
        try {
            int resId = getResources().getIdentifier("orbitdesk_app_link_host", "string", getPackageName());
            if (resId == 0) return "";
            String host = getString(resId);
            return host != null ? host.trim().toLowerCase(Locale.ROOT) : "";
        } catch (Exception ignored) {
            return "";
        }
    }

    static String resolveOAuthRedirectUri(String serverBaseUrl, String configuredAppLinkHost) {
        if (configuredAppLinkHost != null) {
            String expectedHost = configuredAppLinkHost.trim().toLowerCase(Locale.ROOT);
            if (!expectedHost.isEmpty() && !expectedHost.endsWith(".invalid")) {
                String normalizedOrigin = normalizeHttpsOrigin(serverBaseUrl);
                if (normalizedOrigin.equals("https://" + expectedHost)) {
                    return normalizedOrigin + OAUTH_APP_LINK_PATH;
                }
            }
        }
        return OAUTH_REDIRECT_URI;
    }

    static boolean isAuthCallbackUrl(String rawUrl, String configuredAppLinkHost) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        try {
            URI parsed = new URI(rawUrl.trim());
            String scheme = parsed.getScheme();
            String host = parsed.getHost();
            if ("orbitdesk".equalsIgnoreCase(scheme) && "auth".equalsIgnoreCase(host)) {
                return true;
            }
            if (!"https".equalsIgnoreCase(scheme) || host == null) return false;
            if (parsed.getUserInfo() != null) return false;
            int port = parsed.getPort();
            if (port != -1 && port != 443) return false;
            String expectedHost = configuredAppLinkHost != null
                    ? configuredAppLinkHost.trim().toLowerCase(Locale.ROOT)
                    : "";
            if (expectedHost.isEmpty() || expectedHost.endsWith(".invalid")) return false;
            if (!expectedHost.equals(host.toLowerCase(Locale.ROOT))) return false;
            String path = parsed.getPath();
            return OAUTH_APP_LINK_PATH.equals(path);
        } catch (URISyntaxException ignored) {
            return false;
        }
    }

    private boolean isAuthCallbackUri(Uri uri) {
        return uri != null && isAuthCallbackUrl(uri.toString(), getConfiguredAppLinkHost());
    }

    private void startNativePkceAuth(String serverBaseUrl, String loginHint) {
        try {
            byte[] verifierBytes = new byte[32];
            secureRandom.nextBytes(verifierBytes);
            String verifier = base64UrlNoPad(verifierBytes);

            byte[] stateBytes = new byte[18];
            secureRandom.nextBytes(stateBytes);
            String state = base64UrlNoPad(stateBytes);

            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(verifier.getBytes(StandardCharsets.US_ASCII));
            String challenge = base64UrlNoPad(digest);

            String redirectUri = resolveOAuthRedirectUri(serverBaseUrl, getConfiguredAppLinkHost());
            tokenVault.savePkceState(verifier, state, redirectUri);

            Uri.Builder authUriBuilder = Uri.parse(stripTrailingSlash(serverBaseUrl) + "/oauth/authorize")
                    .buildUpon()
                    .appendQueryParameter("client_id", OAUTH_CLIENT_ID)
                    .appendQueryParameter("response_type", "code")
                    .appendQueryParameter("redirect_uri", redirectUri)
                    .appendQueryParameter("scope", OAUTH_SCOPES)
                    .appendQueryParameter("state", state)
                    .appendQueryParameter("code_challenge", challenge)
                    .appendQueryParameter("code_challenge_method", "S256");
            if (loginHint != null && !loginHint.isEmpty()) {
                authUriBuilder.appendQueryParameter("login_hint", loginHint);
            }
            openCustomTab(authUriBuilder.build());
        } catch (Exception e) {
            Toast.makeText(this, "Could not start Google sign-in.", Toast.LENGTH_LONG).show();
        }
    }

    private void handleAuthCallback(Uri uri) {
        String error = uri.getQueryParameter("error");
        if (error != null && !error.isEmpty()) {
            tokenVault.clearPkceState();
            Toast.makeText(this, "Sign-in cancelled or denied.", Toast.LENGTH_LONG).show();
            loadCurrentTarget();
            return;
        }
        String code = uri.getQueryParameter("code");
        String returnedState = uri.getQueryParameter("state");
        String savedState = tokenVault.getPkceState();
        String verifier = tokenVault.getPkceVerifier();
        String savedRedirectUri = tokenVault.getPkceRedirectUri();
        String redirectUri = (savedRedirectUri != null && !savedRedirectUri.isEmpty())
                ? savedRedirectUri
                : OAUTH_REDIRECT_URI;
        String server = stripTrailingSlash(tokenVault.getServerUrl());

        tokenVault.clearPkceState();

        if (code == null || code.isEmpty() || returnedState == null || savedState.isEmpty()
                || !constantTimeEquals(returnedState, savedState) || verifier.isEmpty() || !isValidHttpsUrl(server)) {
            Toast.makeText(this, "Invalid or expired sign-in state. Please try again.", Toast.LENGTH_LONG).show();
            loadCurrentTarget();
            return;
        }

        if (executor.isShutdown()) return;
        authCallbackInProgress = true;
        executor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                String body = "grant_type=authorization_code"
                        + "&client_id=" + URLEncoder.encode(OAUTH_CLIENT_ID, "UTF-8")
                        + "&redirect_uri=" + URLEncoder.encode(redirectUri, "UTF-8")
                        + "&code=" + URLEncoder.encode(code, "UTF-8")
                        + "&code_verifier=" + URLEncoder.encode(verifier, "UTF-8");
                conn = openHttpsPost(server + "/oauth/token", body);
                int status = conn.getResponseCode();
                InputStream is = status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream();
                String respText = readAll(is);
                if (status != 200) {
                    throw new IllegalStateException("Token exchange failed (" + status + ")");
                }
                JSONObject json = new JSONObject(respText);
                String accessToken = json.optString("access_token", "");
                String refreshToken = json.optString("refresh_token", "");
                long expiresInSec = json.optLong("expires_in", TokenVault.DEFAULT_ACCESS_TTL_SECONDS);
                if (accessToken.isEmpty()) {
                    throw new IllegalStateException("Server did not return an access token");
                }
                synchronized (refreshLock) {
                    tokenVault.saveTokens(accessToken, refreshToken, expiresInSec, normalizeHttpsOrigin(server));
                }
                ServerDialog.upsertSavedServer(tokenVault, null, server);
                mainHandler.post(() -> {
                    authCallbackInProgress = false;
                    if (!isFinishing() && !isDestroyed()) {
                        Toast.makeText(MainActivity.this, "Signed in to OrbitDesk.", Toast.LENGTH_SHORT).show();
                        loadCurrentTarget();
                    }
                });
            } catch (Exception e) {
                mainHandler.post(() -> {
                    authCallbackInProgress = false;
                    if (!isFinishing() && !isDestroyed()) {
                        Toast.makeText(MainActivity.this, "Could not complete sign-in. Try again.", Toast.LENGTH_LONG).show();
                        loadCurrentTarget();
                    }
                });
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    private void triggerProactiveRefreshIfNeeded() {
        if (!tokenVault.needsProactiveRefresh(tokenVault.getServerUrl()) || executor.isShutdown()) return;
        try {
            executor.execute(() -> {
                if (tokenVault.needsProactiveRefresh(tokenVault.getServerUrl())) {
                    refreshAccessTokenBlocking();
                }
            });
        } catch (Exception ignored) {
            // Executor shutting down
        }
    }

    /**
     * Thread-safe, single-flight silent refresh token exchange.
     * NEVER call on the Android main/UI thread.
     * - On HTTP 200: encrypts & stores new access token, optional rotated refresh token, and expiry.
     * - On HTTP 400 or 401: clears stored auth tokens (revoked/expired refresh token).
     * - On transient network / 5xx error: preserves KEY_REFRESH_ENC so offline blips do not log the user out.
     */
    private String refreshAccessTokenBlocking() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return "";
        }
        String initialOrigin = normalizeHttpsOrigin(tokenVault.getServerUrl());
        String preLockAccess = tokenVault.getAccessTokenCached(initialOrigin);
        synchronized (refreshLock) {
            String server = stripTrailingSlash(tokenVault.getServerUrl());
            String origin = normalizeHttpsOrigin(server);
            // Single-flight coalescing: if another thread already refreshed while we waited, reuse the fresh token.
            String currentAccess = tokenVault.getAccessTokenCached(origin);
            if (!currentAccess.isEmpty()
                    && !currentAccess.equals(preLockAccess)
                    && tokenVault.isAccessTokenFresh()) {
                return currentAccess;
            }

            String refreshToken = tokenVault.readRefreshToken();
            if (refreshToken.isEmpty() || !isValidHttpsUrl(server)) {
                return "";
            }

            HttpURLConnection conn = null;
            try {
                String body = "grant_type=refresh_token"
                        + "&client_id=" + URLEncoder.encode(OAUTH_CLIENT_ID, "UTF-8")
                        + "&refresh_token=" + URLEncoder.encode(refreshToken, "UTF-8");
                conn = openHttpsPost(server + "/oauth/token", body);
                int status = conn.getResponseCode();
                InputStream is = status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream();
                String respText = readAll(is);

                if (status == 200) {
                    JSONObject json = new JSONObject(respText);
                    String newAccess = json.optString("access_token", "");
                    String newRefresh = json.optString("refresh_token", "");
                    long expiresInSec = json.optLong("expires_in", TokenVault.DEFAULT_ACCESS_TTL_SECONDS);
                    if (newAccess.isEmpty()) {
                        return "";
                    }
                    tokenVault.saveTokens(newAccess, newRefresh, expiresInSec, origin);
                    return newAccess;
                }

                if (status == 400 || status == 401) {
                    // Refresh token is revoked, reused, or expired -> clear stored auth tokens.
                    tokenVault.clearStoredTokens();
                    return "";
                }

                // Transient 5xx / 429 / redirect error: preserve refresh token!
                return "";
            } catch (Exception e) {
                // Transient network/timeout/keystore error: do NOT wipe KEY_REFRESH_ENC.
                return "";
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
    }

    private void revokeTokenBestEffort(String server, String token, String tokenTypeHint) {
        if (token == null || token.isEmpty() || !isValidHttpsUrl(server)) return;
        HttpURLConnection conn = null;
        try {
            String body = "token=" + URLEncoder.encode(token, "UTF-8")
                    + "&token_type_hint=" + URLEncoder.encode(tokenTypeHint, "UTF-8")
                    + "&client_id=" + URLEncoder.encode(OAUTH_CLIENT_ID, "UTF-8");
            conn = openHttpsPost(stripTrailingSlash(server) + "/oauth/revoke", body);
            conn.getResponseCode();
        } catch (Exception ignored) {
            // Best-effort revocation only
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static HttpURLConnection openHttpsPost(String urlString, String formBody) throws Exception {
        URL url = new URL(urlString);
        if (!"https".equalsIgnoreCase(url.getProtocol())) {
            throw new IllegalStateException("HTTPS required");
        }
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setConnectTimeout(TOKEN_HTTP_CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(TOKEN_HTTP_READ_TIMEOUT_MS);
        conn.setInstanceFollowRedirects(false);
        conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        conn.setRequestProperty("Accept", "application/json");
        try (OutputStream os = conn.getOutputStream()) {
            os.write(formBody.getBytes(StandardCharsets.UTF_8));
        }
        return conn;
    }

    private void clearCookiesForOrigin(String serverUrl) {
        String origin = normalizeHttpsOrigin(serverUrl);
        if (origin.isEmpty()) return;
        try {
            CookieManager cm = CookieManager.getInstance();
            String existing = cm.getCookie(origin);
            if (existing != null && !existing.isEmpty()) {
                for (String part : existing.split(";")) {
                    int eq = part.indexOf('=');
                    if (eq <= 0) continue;
                    String name = part.substring(0, eq).trim();
                    if (!name.isEmpty()) {
                        expireCookieOnOrigin(cm, origin, name);
                    }
                }
            }
            expireCookieOnOrigin(cm, origin, "orbitdesk_session");
            expireCookieOnOrigin(cm, origin, "orbitdesk_csrf");
            cm.flush();
        } catch (Exception ignored) {
            // Best-effort cookie cleanup
        }
    }

    private static void expireCookieOnOrigin(CookieManager cm, String origin, String name) {
        String base = name + "=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Secure";
        cm.setCookie(origin, base + "; Path=/");
        cm.setCookie(origin, base + "; Path=/; HttpOnly");
        cm.setCookie(origin, base + "; Path=/oauth");
        cm.setCookie(origin, base + "; Path=/oauth; HttpOnly");
    }

    private void openCustomTab(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            Bundle extras = new Bundle();
            extras.putBinder("android.support.customtabs.extra.SESSION", null);
            intent.putExtras(extras);
            intent.putExtra("android.support.customtabs.extra.TOOLBAR_COLOR",
                    isDarkMode() ? ServerDialog.COLOR_DARK_BG : ServerDialog.COLOR_LIGHT_BG);
            startActivity(intent);
        } catch (Exception e) {
            openExternalBrowser(uri);
        }
    }

    private void openExternalBrowser(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception ignored) {
            Toast.makeText(this, "No browser available to open link.", Toast.LENGTH_SHORT).show();
        }
    }

    private static String base64UrlNoPad(byte[] data) {
        return Base64.encodeToString(data, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    static boolean constantTimeEquals(String a, String b) {
        byte[] ab = a.getBytes(StandardCharsets.UTF_8);
        byte[] bb = b.getBytes(StandardCharsets.UTF_8);
        if (ab.length != bb.length) return false;
        int diff = 0;
        for (int i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
        return diff == 0;
    }

    private static String readAll(InputStream is) throws Exception {
        if (is == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
        }
        return sb.toString();
    }

    // -------------------------------------------------------------------------
    // Origin Trust & Pure-Java URL Normalization Helpers
    // -------------------------------------------------------------------------

    static String stripTrailingSlash(String raw) {
        String s = raw == null ? "" : raw.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    static boolean isValidHttpsUrl(String raw) {
        return !normalizeHttpsOrigin(raw).isEmpty();
    }

    private void updateCommittedOrigin(String url) {
        if (isExactLocalDemoUrl(url)) {
            lastCommittedOrigin = "";
            lastCommittedIsLocalDemo = true;
            clearPendingAudioPermissionRequest();
        } else {
            String nextOrigin = normalizeHttpsOrigin(url);
            if (!nextOrigin.equals(lastCommittedOrigin)) {
                clearPendingAudioPermissionRequest();
            }
            lastCommittedOrigin = nextOrigin;
            lastCommittedIsLocalDemo = false;
        }
    }

    private void clearCommittedOrigin(boolean failed) {
        lastCommittedOrigin = "";
        lastCommittedIsLocalDemo = false;
        lastLoadFailed = failed;
        clearPendingAudioPermissionRequest();
    }

    static boolean isExactLocalDemoUrl(String raw) {
        if (raw == null || raw.isEmpty()) return false;
        try {
            URI uri = new URI(raw);
            if (!"file".equalsIgnoreCase(uri.getScheme())) return false;
            String authority = uri.getRawAuthority();
            String host = uri.getHost();
            String path = uri.getPath();
            return (authority == null || authority.isEmpty())
                    && (host == null || host.isEmpty())
                    && LOCAL_DEMO_PATH.equals(path);
        } catch (Exception e) {
            return false;
        }
    }

    private boolean isTrustedServerOrigin() {
        if (lastLoadFailed) return false;
        String current = lastCommittedOrigin;
        if (current == null || current.isEmpty()) return false;
        String expected = normalizeHttpsOrigin(tokenVault.getServerUrl());
        return !expected.isEmpty() && current.equals(expected);
    }

    private boolean isTrustedLocalDemo() {
        return lastCommittedIsLocalDemo && !lastLoadFailed && !isValidHttpsUrl(tokenVault.getServerUrl());
    }

    /**
     * Checks whether the current WebView document is trusted for theme sync on the main thread.
     * Allows initial-boot script execution that fires slightly before onPageCommitVisible() by
     * falling back strictly to Chromium's committed WebView.getUrl() when no load has failed.
     */
    private boolean isTrustedThemeOriginOnMainThread() {
        if (lastLoadFailed) return false;
        if (isTrustedServerOrigin() || isTrustedLocalDemo()) return true;
        if (lastCommittedOrigin.isEmpty() && !lastCommittedIsLocalDemo && webView != null) {
            String liveUrl = webView.getUrl();
            String expected = normalizeHttpsOrigin(tokenVault.getServerUrl());
            if (!expected.isEmpty()) {
                return expected.equals(normalizeHttpsOrigin(liveUrl));
            }
            return isExactLocalDemoUrl(liveUrl);
        }
        return false;
    }

    static boolean hasRawAuthorityUserInfo(String raw) {
        if (raw == null || raw.isEmpty()) return false;
        int schemeSep = raw.indexOf("://");
        if (schemeSep < 0) return false;
        int authStart = schemeSep + 3;
        int authEnd = raw.length();
        for (int i = authStart; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c == '/' || c == '?' || c == '#') {
                authEnd = i;
                break;
            }
        }
        return raw.substring(authStart, authEnd).indexOf('@') >= 0;
    }

    private static boolean hasUserInfo(Uri uri) {
        String userInfo = uri.getUserInfo();
        if (userInfo != null && !userInfo.isEmpty()) return true;
        String authority = uri.getAuthority();
        return authority != null && authority.indexOf('@') >= 0;
    }

    static String normalizeHttpsOrigin(String raw) {
        if (raw == null || raw.isEmpty() || hasRawAuthorityUserInfo(raw)) return "";
        try {
            URI uri = new URI(raw);
            if (!"https".equalsIgnoreCase(uri.getScheme())) return "";
            if (uri.getRawUserInfo() != null && !uri.getRawUserInfo().isEmpty()) return "";
            String rawAuthority = uri.getRawAuthority();
            if (rawAuthority != null && (rawAuthority.indexOf('@') >= 0 || rawAuthority.indexOf('\\') >= 0)) {
                return "";
            }
            return formatHttpsOrigin(uri.getHost(), uri.getPort());
        } catch (Exception e) {
            return "";
        }
    }

    private static String normalizeHttpsOrigin(Uri uri) {
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme()) || hasUserInfo(uri)) return "";
        return formatHttpsOrigin(uri.getHost(), uri.getPort());
    }

    private static String formatHttpsOrigin(String host, int port) {
        if (host == null || host.isEmpty()) return "";
        for (int i = 0; i < host.length(); i++) {
            char c = host.charAt(i);
            if (c <= 0x20 || c == '\\' || c == '@' || c == '/' || c == '?' || c == '#') {
                return "";
            }
        }
        String normalizedHost = host.toLowerCase(Locale.ROOT);
        if (port == -1 || port == 443) {
            return "https://" + normalizedHost;
        }
        if (port > 0 && port <= 65535) {
            return "https://" + normalizedHost + ":" + port;
        }
        return "";
    }

    // -------------------------------------------------------------------------
    // window.OrbitDeskNative JS Bridge
    // -------------------------------------------------------------------------

    private final class NativeBridge {
        @JavascriptInterface
        public boolean isNative() {
            return true;
        }

        @JavascriptInterface
        public String getServerUrl() {
            if (!isTrustedServerOrigin()) {
                return "";
            }
            return tokenVault.getServerUrl();
        }

        @JavascriptInterface
        public String getSessionToken() {
            if (!isTrustedServerOrigin()) {
                return "";
            }
            return tokenVault.getAccessTokenCached(normalizeHttpsOrigin(tokenVault.getServerUrl()));
        }

        @JavascriptInterface
        public String refreshSession() {
            if (!isTrustedServerOrigin()) {
                return "";
            }
            return refreshAccessTokenBlocking();
        }

        @JavascriptInterface
        public void refreshSessionAsync() {
            if (!isTrustedServerOrigin() || executor.isShutdown()) {
                return;
            }
            final String expectedOrigin = normalizeHttpsOrigin(tokenVault.getServerUrl());
            if (expectedOrigin.isEmpty()) {
                return;
            }
            try {
                executor.execute(() -> {
                    final String refreshed = refreshAccessTokenBlocking();
                    final boolean ok = !refreshed.isEmpty();
                    mainHandler.post(() -> {
                        if (isFinishing() || isDestroyed() || webView == null) return;
                        String currentOrigin = normalizeHttpsOrigin(tokenVault.getServerUrl());
                        if (!expectedOrigin.equals(currentOrigin) || !isTrustedServerOrigin()) return;
                        webView.evaluateJavascript(
                                "window.dispatchEvent(new CustomEvent('orbitdesk:session-refreshed',{detail:{ok:" + ok + "}}));",
                                null
                        );
                    });
                });
            } catch (Exception ignored) {
                // Executor shutting down
            }
        }

        @JavascriptInterface
        public void signOut() {
            if (!isTrustedServerOrigin()) {
                return;
            }
            final String server;
            final String refreshToken;
            final String accessToken;
            synchronized (refreshLock) {
                if (!isTrustedServerOrigin()) {
                    return;
                }
                server = stripTrailingSlash(tokenVault.getServerUrl());
                refreshToken = tokenVault.readRefreshToken();
                accessToken = tokenVault.readAccessToken();
                tokenVault.clearStoredTokens();
            }

            if (!executor.isShutdown() && isValidHttpsUrl(server)) {
                try {
                    executor.execute(() -> {
                        if (!refreshToken.isEmpty()) {
                            // Revoking refresh_token revokes the entire token family on the server.
                            revokeTokenBestEffort(server, refreshToken, "refresh_token");
                        } else if (!accessToken.isEmpty()) {
                            revokeTokenBestEffort(server, accessToken, "access_token");
                        }
                    });
                } catch (Exception ignored) {
                    // Best-effort revocation only
                }
            }

            mainHandler.post(() -> {
                if (isFinishing() || isDestroyed()) return;
                clearCookiesForOrigin(server);
                loadCurrentTarget();
            });
        }

        @JavascriptInterface
        public void setThemeMode(String mode) {
            if (mode == null) return;
            final String normalized = mode.trim().toLowerCase(Locale.ROOT);
            if (!"dark".equals(normalized) && !"light".equals(normalized)) {
                return;
            }
            mainHandler.post(() -> {
                if (isFinishing() || isDestroyed() || !isTrustedThemeOriginOnMainThread()) return;
                webThemeOverride = normalized;
                tokenVault.setThemeMode(normalized);
                applyThemeColors();
                applySystemBarsPolarity();
            });
        }

        @JavascriptInterface
        public void openAuth(String rawUrl) {
            if (rawUrl == null || rawUrl.isEmpty() || !isTrustedServerOrigin()) {
                return;
            }
            mainHandler.post(() -> {
                if (isFinishing() || isDestroyed() || !isTrustedServerOrigin()) {
                    return;
                }
                String saved = stripTrailingSlash(tokenVault.getServerUrl());
                String savedOrigin = normalizeHttpsOrigin(saved);
                if (savedOrigin.isEmpty() || !isValidHttpsUrl(rawUrl)) {
                    return;
                }
                Uri parsed = Uri.parse(rawUrl);
                String targetOrigin = normalizeHttpsOrigin(parsed);
                String path = parsed.getPath() != null ? parsed.getPath() : "";
                if (savedOrigin.equals(targetOrigin) && path.startsWith("/oauth/login")) {
                    String loginHint = sanitizeLoginHint(parsed.getQueryParameter("login_hint"));
                    startNativePkceAuth(saved, loginHint);
                } else if ("https://accounts.google.com".equals(targetOrigin)
                        && path.startsWith("/o/oauth2/")
                        && !path.contains("..")) {
                    openCustomTab(parsed);
                }
            });
        }

        @JavascriptInterface
        public void openServerDialog() {
            if (!isTrustedServerOrigin() && !isTrustedLocalDemo()) {
                return;
            }
            mainHandler.post(() -> {
                if (isFinishing() || isDestroyed() || (!isTrustedServerOrigin() && !isTrustedLocalDemo())) {
                    return;
                }
                showServerDialog();
            });
        }

        @JavascriptInterface
        public void clearSession() {
            if (!isTrustedServerOrigin()) {
                return;
            }
            mainHandler.post(() -> {
                if (!isTrustedServerOrigin()) {
                    return;
                }
                synchronized (refreshLock) {
                    tokenVault.clearStoredTokens();
                }
            });
        }

        @JavascriptInterface
        public boolean copyText(String text) {
            if (text == null || !isTrustedServerOrigin()) return false;
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm == null) return false;
                cm.setPrimaryClip(ClipData.newPlainText("OrbitDesk", text));
                return true;
            } catch (Exception e) {
                return false;
            }
        }
    }
}
