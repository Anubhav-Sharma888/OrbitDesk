package com.orbitdesk.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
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
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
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
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * OrbitDesk Android WebView wrapper with:
 * - Android 15/16 (API 35-36) edge-to-edge WindowInsets padding + WebView-synced system bar polarity.
 * - Slim non-overlapping native top strip shown ONLY in offline demo mode.
 * - Real Chrome Custom Tabs + orbitdesk://auth OAuth 2.1 + mandatory PKCE (delegated to OAuthPkceHelper).
 * - 30-day silent refresh token exchange (single-flight, delegated to TokenVault AES-256-GCM).
 * - Haven v3.0 Saved Servers picker (delegated to ServerDialog).
 * - Origin-scoped voice capture permissions (delegated to VoicePermissionHelper).
 * - window.OrbitDeskNative JS bridge with strict committed-origin trust checks.
 */
public class MainActivity extends Activity {
    static final String OAUTH_REDIRECT_URI = OAuthPkceHelper.OAUTH_REDIRECT_URI;
    static final String OAUTH_APP_LINK_PATH = OAuthPkceHelper.OAUTH_APP_LINK_PATH;
    static final String LOCAL_DEMO_PATH = OrbitDeskOriginUtils.LOCAL_DEMO_PATH;

    // Demo strip colors (main palette lives in ServerDialog) — hex literals keep <clinit> pure Java for JVM tests
    private static final int COLOR_DEMO_BG_LIGHT = 0xFFE0F2EF;
    private static final int COLOR_DEMO_FG_LIGHT = 0xFF142624;
    private static final int COLOR_DEMO_BG_DARK = 0xFF193533;
    private static final int COLOR_DEMO_FG_DARK = 0xFFE8F1EF;

    private final ExecutorService executor = Executors.newFixedThreadPool(2);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Object refreshLock = new Object();
    private final VoicePermissionHelper voicePermissionHelper = new VoicePermissionHelper();

    private TokenVault tokenVault;
    private OAuthPkceHelper oauthHelper;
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

    private final VoicePermissionHelper.Host voicePermissionHost = new VoicePermissionHelper.Host() {
        @Override
        public boolean isTrustedServerOrigin() {
            return MainActivity.this.isTrustedServerOrigin();
        }

        @Override
        public boolean hasActiveWebView() {
            return webView != null;
        }

        @Override
        public String expectedServerOrigin() {
            return normalizeHttpsOrigin(tokenVault.getServerUrl());
        }

        @Override
        public String lastCommittedOrigin() {
            return lastCommittedOrigin;
        }
    };

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        tokenVault = new TokenVault(this);
        oauthHelper = new OAuthPkceHelper(tokenVault, executor, mainHandler, refreshLock);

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
        if (launchIntent != null && OAuthPkceHelper.isAuthCallbackUri(this, launchIntent.getData())) {
            oauthHelper.handleAuthCallback(this, launchIntent.getData(), this::loadCurrentTarget);
        } else {
            oauthHelper.triggerProactiveRefreshIfNeeded();
            loadCurrentTarget();
        }
    }

    private WebChromeClient createWebChromeClient() {
        return new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                return showJsDialog(message, false, result);
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                return showJsDialog(message, true, result);
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                WebView.HitTestResult hit = view.getHitTestResult();
                String extra = hit != null ? hit.getExtra() : null;
                if (extra != null && isValidHttpsUrl(extra)) {
                    OAuthPkceHelper.openExternalBrowser(MainActivity.this, Uri.parse(extra));
                }
                return false;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                voicePermissionHelper.onPermissionRequest(MainActivity.this, request, voicePermissionHost);
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                voicePermissionHelper.onPermissionRequestCanceled(request);
                super.onPermissionRequestCanceled(request);
            }
        };
    }

    private boolean showJsDialog(String message, boolean withCancel, JsResult result) {
        if (isFinishing() || isDestroyed()) {
            result.cancel();
            return true;
        }
        AlertDialog.Builder builder = new AlertDialog.Builder(
                this, ServerDialog.dialogThemeResId(isDarkMode()))
                .setMessage(message)
                .setPositiveButton("OK", (d, w) -> result.confirm())
                .setOnCancelListener(d -> result.cancel());
        if (withCancel) {
            builder.setNegativeButton("Cancel", (d, w) -> result.cancel());
        }
        AlertDialog dialog = builder.create();
        dialog.show();
        ServerDialog.styleDialogButtons(dialog, isDarkMode());
        return true;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        voicePermissionHelper.onRequestPermissionsResult(
                this, requestCode, permissions, grantResults, voicePermissionHost);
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
                if (OAuthPkceHelper.isAuthCallbackUri(MainActivity.this, uri)) {
                    oauthHelper.handleAuthCallback(MainActivity.this, uri, MainActivity.this::loadCurrentTarget);
                    return true;
                }
                String targetOrigin = OrbitDeskOriginUtils.normalizeHttpsOrigin(uri);
                if (targetOrigin.isEmpty()) {
                    return true;
                }
                String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.ROOT) : "";
                String path = uri.getPath() != null ? uri.getPath() : "";

                // Never run Google OAuth inside embedded WebView (403 disallowed_useragent).
                if (host.equals("accounts.google.com") || path.startsWith("/oauth/")) {
                    OAuthPkceHelper.openCustomTab(MainActivity.this, uri, isDarkMode());
                    return true;
                }

                String savedOrigin = normalizeHttpsOrigin(tokenVault.getServerUrl());
                if (!savedOrigin.isEmpty() && targetOrigin.equals(savedOrigin)) {
                    return false;
                }
                OAuthPkceHelper.openExternalBrowser(MainActivity.this, uri);
                return true;
            }
        };
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (!oauthHelper.isAuthCallbackInProgress()) {
            oauthHelper.triggerProactiveRefreshIfNeeded();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        Uri data = intent != null ? intent.getData() : null;
        if (OAuthPkceHelper.isAuthCallbackUri(this, data)) {
            oauthHelper.handleAuthCallback(this, data, this::loadCurrentTarget);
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
        voicePermissionHelper.clearPending();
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
            webView.loadUrl(OrbitDeskOriginUtils.LOCAL_DEMO_URL);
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
        oauthHelper.triggerProactiveRefreshIfNeeded();
        loadCurrentTarget();
    }

    // -------------------------------------------------------------------------
    // Committed-origin trust tracking
    // -------------------------------------------------------------------------

    private void updateCommittedOrigin(String url) {
        if (isExactLocalDemoUrl(url)) {
            lastCommittedOrigin = "";
            lastCommittedIsLocalDemo = true;
            voicePermissionHelper.clearPending();
        } else {
            String nextOrigin = normalizeHttpsOrigin(url);
            if (!nextOrigin.equals(lastCommittedOrigin)) {
                voicePermissionHelper.clearPending();
            }
            lastCommittedOrigin = nextOrigin;
            lastCommittedIsLocalDemo = false;
        }
    }

    private void clearCommittedOrigin(boolean failed) {
        lastCommittedOrigin = "";
        lastCommittedIsLocalDemo = false;
        lastLoadFailed = failed;
        voicePermissionHelper.clearPending();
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

    // -------------------------------------------------------------------------
    // Package-private delegating helpers (preserves API for tests & peers)
    // -------------------------------------------------------------------------

    static String sanitizeLoginHint(String raw) { return OAuthPkceHelper.sanitizeLoginHint(raw); }
    static String resolveOAuthRedirectUri(String serverBaseUrl, String configuredAppLinkHost) {
        return OAuthPkceHelper.resolveOAuthRedirectUri(serverBaseUrl, configuredAppLinkHost);
    }
    static boolean isAuthCallbackUrl(String rawUrl, String configuredAppLinkHost) {
        return OAuthPkceHelper.isAuthCallbackUrl(rawUrl, configuredAppLinkHost);
    }
    static boolean constantTimeEquals(String a, String b) { return OAuthPkceHelper.constantTimeEquals(a, b); }
    static String stripTrailingSlash(String raw) { return OrbitDeskOriginUtils.stripTrailingSlash(raw); }
    static boolean isValidHttpsUrl(String raw) { return OrbitDeskOriginUtils.isValidHttpsUrl(raw); }
    static boolean isExactLocalDemoUrl(String raw) { return OrbitDeskOriginUtils.isExactLocalDemoUrl(raw); }
    static boolean hasRawAuthorityUserInfo(String raw) { return OrbitDeskOriginUtils.hasRawAuthorityUserInfo(raw); }
    static String normalizeHttpsOrigin(String raw) { return OrbitDeskOriginUtils.normalizeHttpsOrigin(raw); }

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
            return oauthHelper.refreshAccessTokenBlocking();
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
                    final String refreshed = oauthHelper.refreshAccessTokenBlocking();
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
                            oauthHelper.revokeTokenBestEffort(server, refreshToken, "refresh_token");
                        } else if (!accessToken.isEmpty()) {
                            oauthHelper.revokeTokenBestEffort(server, accessToken, "access_token");
                        }
                    });
                } catch (Exception ignored) {
                    // Best-effort revocation only
                }
            }

            mainHandler.post(() -> {
                if (isFinishing() || isDestroyed()) return;
                OAuthPkceHelper.clearCookiesForOrigin(server);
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
                String targetOrigin = OrbitDeskOriginUtils.normalizeHttpsOrigin(parsed);
                String path = parsed.getPath() != null ? parsed.getPath() : "";
                if (savedOrigin.equals(targetOrigin) && path.startsWith("/oauth/login")) {
                    String loginHint = sanitizeLoginHint(parsed.getQueryParameter("login_hint"));
                    oauthHelper.startNativePkceAuth(MainActivity.this, saved, loginHint, isDarkMode());
                } else if ("https://accounts.google.com".equals(targetOrigin)
                        && path.startsWith("/o/oauth2/")
                        && !path.contains("..")) {
                    OAuthPkceHelper.openCustomTab(MainActivity.this, parsed, isDarkMode());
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
