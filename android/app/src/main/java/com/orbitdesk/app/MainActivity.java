package com.orbitdesk.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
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
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * OrbitDesk Android WebView wrapper with:
 * - Android 15/16 (API 35-36) edge-to-edge WindowInsets padding + WebView-synced system bar polarity.
 * - Slim non-overlapping native top strip shown ONLY in offline demo mode.
 * - Real Chrome Custom Tabs + orbitdesk://auth OAuth 2.1 + mandatory PKCE (S256).
 * - 30-day silent refresh token exchange (single-flight, encrypted via Android Keystore AES-256-GCM).
 * - Quiet Studio Saved Servers picker (up to 10 HTTPS servers, inline validation, 1-tap switching).
 * - window.OrbitDeskNative JS bridge for seamless web UI integration.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "orbitdesk_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_SAVED_SERVERS = "saved_servers_json";
    private static final String KEY_THEME_MODE = "theme_mode";
    private static final String KEY_PKCE_VERIFIER = "pkce_verifier";
    private static final String KEY_PKCE_STATE = "pkce_state";
    private static final String KEY_ACCESS_ENC = "access_token_enc";
    private static final String KEY_ACCESS_IV = "access_token_iv";
    private static final String KEY_ACCESS_EXPIRES_AT = "access_token_expires_at";
    private static final String KEY_REFRESH_ENC = "refresh_token_enc";
    private static final String KEY_REFRESH_IV = "refresh_token_iv";
    private static final String KEYSTORE_ALIAS = "orbitdesk_token_key_v1";

    private static final String OAUTH_CLIENT_ID = "orbitdesk-android";
    private static final String OAUTH_REDIRECT_URI = "orbitdesk://auth";
    private static final String OAUTH_SCOPES = "orbitdesk:read orbitdesk:write orbitdesk:sync";
    private static final String LOCAL_DEMO_URL = "file:///android_asset/orbitdesk.html";
    private static final String LOCAL_DEMO_PATH = "/android_asset/orbitdesk.html";

    private static final long DEFAULT_ACCESS_TTL_SECONDS = 3600L;
    private static final long REFRESH_LEAD_MS = 5L * 60L * 1000L;
    private static final int MAX_SAVED_SERVERS = 10;

    // Haven v3.0 palette (Morning Mist / Deep Fjord)
    private static final int COLOR_LIGHT_BG = Color.parseColor("#F3F6F5");
    private static final int COLOR_LIGHT_INK = Color.parseColor("#142624");
    private static final int COLOR_LIGHT_MUTED = Color.parseColor("#4C6360");
    private static final int COLOR_LIGHT_SURFACE = Color.parseColor("#FFFFFF");
    private static final int COLOR_LIGHT_LINE = Color.parseColor("#DCE5E2");
    private static final int COLOR_LIGHT_ACTIVE_BG = Color.parseColor("#E6F2F0");
    private static final int COLOR_DARK_BG = Color.parseColor("#0F1616");
    private static final int COLOR_DARK_INK = Color.parseColor("#E8F1EF");
    private static final int COLOR_DARK_MUTED = Color.parseColor("#9BB2AE");
    private static final int COLOR_DARK_SURFACE = Color.parseColor("#172121");
    private static final int COLOR_DARK_LINE = Color.parseColor("#263534");
    private static final int COLOR_DARK_ACTIVE_BG = Color.parseColor("#1C2F2E");
    private static final int COLOR_ACCENT = Color.parseColor("#1A6F67");
    private static final int COLOR_ACCENT_DARK = Color.parseColor("#56BBAE");
    private static final int COLOR_ERROR_DARK = Color.parseColor("#F0939A");
    private static final int COLOR_DEMO_BG_LIGHT = Color.parseColor("#E0F2EF");
    private static final int COLOR_DEMO_FG_LIGHT = Color.parseColor("#142624");
    private static final int COLOR_DEMO_BG_DARK = Color.parseColor("#193533");
    private static final int COLOR_DEMO_FG_DARK = Color.parseColor("#E8F1EF");

    private final ExecutorService executor = Executors.newFixedThreadPool(2);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final SecureRandom secureRandom = new SecureRandom();
    private final Object refreshLock = new Object();

    private LinearLayout rootLayout;
    private WebView webView;
    private LinearLayout demoBar;
    private TextView demoLabel;
    private TextView connectBtn;
    private SharedPreferences prefs;
    private OnBackInvokedCallback backCallback;
    private volatile String lastCommittedOrigin = "";
    private volatile String webThemeOverride = null;
    private volatile boolean authCallbackInProgress = false;

    private static final class SavedServer {
        final String label;
        final String url;
        final long lastUsed;

        SavedServer(String label, String url, long lastUsed) {
            this.label = label;
            this.url = url;
            this.lastUsed = lastUsed;
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        String savedTheme = prefs.getString(KEY_THEME_MODE, "");
        if ("dark".equals(savedTheme) || "light".equals(savedTheme)) {
            webThemeOverride = savedTheme;
        }

        // Auto-migrate existing KEY_SERVER_URL into Saved Servers on first launch.
        loadSavedServers();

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
        demoBar.setPadding(dp(14), dp(8), dp(14), dp(8));

        demoLabel = new TextView(this);
        demoLabel.setText("Offline demo \u00b7 Sample data");
        demoLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams labelLp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
        );
        demoBar.addView(demoLabel, labelLp);

        connectBtn = new TextView(this);
        connectBtn.setText("Connect server");
        connectBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        connectBtn.setPadding(dp(10), dp(4), dp(2), dp(4));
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
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setBuiltInZoomControls(false);
        settings.setSupportMultipleWindows(true);

        applyThemeColors();

        webView.addJavascriptInterface(new NativeBridge(), "OrbitDeskNative");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                if (isFinishing() || isDestroyed()) {
                    result.cancel();
                    return true;
                }
                AlertDialog dialog = new AlertDialog.Builder(MainActivity.this, dialogThemeResId())
                        .setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.cancel())
                        .create();
                dialog.show();
                styleDialogButtons(dialog, isDarkMode());
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                if (isFinishing() || isDestroyed()) {
                    result.cancel();
                    return true;
                }
                AlertDialog dialog = new AlertDialog.Builder(MainActivity.this, dialogThemeResId())
                        .setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setNegativeButton("Cancel", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel())
                        .create();
                dialog.show();
                styleDialogButtons(dialog, isDarkMode());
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
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                lastCommittedOrigin = normalizeHttpsOrigin(url);
                super.onPageStarted(view, url, favicon);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                lastCommittedOrigin = normalizeHttpsOrigin(url);
                super.onPageFinished(view, url);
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
                if ("orbitdesk".equalsIgnoreCase(scheme) && "auth".equalsIgnoreCase(uri.getHost())) {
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

                String savedOrigin = normalizeHttpsOrigin(prefs.getString(KEY_SERVER_URL, ""));
                if (!savedOrigin.isEmpty() && targetOrigin.equals(savedOrigin)) {
                    return false;
                }
                openExternalBrowser(uri);
                return true;
            }
        });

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
        if (launchIntent != null && launchIntent.getData() != null
                && "orbitdesk".equalsIgnoreCase(launchIntent.getData().getScheme())) {
            handleAuthCallback(launchIntent.getData());
        } else {
            triggerProactiveRefreshIfNeeded();
            loadCurrentTarget();
        }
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
        if (data != null && "orbitdesk".equalsIgnoreCase(data.getScheme()) && "auth".equalsIgnoreCase(data.getHost())) {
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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && backCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
            backCallback = null;
        }
        mainHandler.removeCallbacksAndMessages(null);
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

    private int dialogThemeResId() {
        return isDarkMode()
                ? android.R.style.Theme_Material_Dialog_Alert
                : android.R.style.Theme_Material_Light_Dialog_Alert;
    }

    private void applyThemeColors() {
        boolean dark = isDarkMode();
        int bg = dark ? COLOR_DARK_BG : COLOR_LIGHT_BG;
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
            connectBtn.setTextColor(dark ? COLOR_ERROR_DARK : COLOR_ACCENT);
        }
    }

    @SuppressWarnings("deprecation")
    private void applySystemBarsPolarity() {
        if (getWindow() == null) return;
        boolean dark = isDarkMode();
        int barColor = dark ? COLOR_DARK_BG : COLOR_LIGHT_BG;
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
        String saved = prefs.getString(KEY_SERVER_URL, "");
        lastCommittedOrigin = "";
        if (isValidHttpsUrl(saved)) {
            demoBar.setVisibility(View.GONE);
            webView.loadUrl(saved);
        } else {
            demoBar.setVisibility(View.VISIBLE);
            webView.loadUrl(LOCAL_DEMO_URL);
        }
    }

    // -------------------------------------------------------------------------
    // Saved Servers persistence (JSON array in orbitdesk_prefs, max 10 entries)
    // -------------------------------------------------------------------------

    private List<SavedServer> loadSavedServers() {
        List<SavedServer> list = new ArrayList<>();
        boolean hasSavedKey = prefs.contains(KEY_SAVED_SERVERS);
        String raw = prefs.getString(KEY_SAVED_SERVERS, "");
        if (!raw.isEmpty()) {
            try {
                JSONArray arr = new JSONArray(raw);
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject obj = arr.optJSONObject(i);
                    if (obj == null) continue;
                    String url = stripTrailingSlash(obj.optString("url", ""));
                    if (!isValidHttpsUrl(url)) continue;
                    if (containsServerUrl(list, url)) continue;
                    String label = obj.optString("label", "").trim();
                    if (label.isEmpty()) label = deriveDefaultServerLabel(url);
                    long lastUsed = obj.optLong("lastUsed", 0L);
                    list.add(new SavedServer(label, url, lastUsed));
                }
            } catch (Exception ignored) {
                // Fall back to empty / migrated list on corrupt JSON
            }
        }

        // Auto-migrate existing KEY_SERVER_URL on first read so upgrading users see their server immediately.
        if (!hasSavedKey) {
            String currentUrl = stripTrailingSlash(prefs.getString(KEY_SERVER_URL, ""));
            if (isValidHttpsUrl(currentUrl) && !containsServerUrl(list, currentUrl)) {
                list.add(new SavedServer(
                        deriveDefaultServerLabel(currentUrl),
                        currentUrl,
                        System.currentTimeMillis()
                ));
            }
            saveSavedServers(list);
        }

        Collections.sort(list, (a, b) -> Long.compare(b.lastUsed, a.lastUsed));
        if (list.size() > MAX_SAVED_SERVERS) {
            list = new ArrayList<>(list.subList(0, MAX_SAVED_SERVERS));
            saveSavedServers(list);
        }
        return list;
    }

    private void saveSavedServers(List<SavedServer> list) {
        JSONArray arr = new JSONArray();
        int count = Math.min(list.size(), MAX_SAVED_SERVERS);
        for (int i = 0; i < count; i++) {
            SavedServer item = list.get(i);
            try {
                JSONObject obj = new JSONObject();
                obj.put("label", item.label);
                obj.put("url", item.url);
                obj.put("lastUsed", item.lastUsed);
                arr.put(obj);
            } catch (Exception ignored) {
                // Skip invalid entry
            }
        }
        prefs.edit().putString(KEY_SAVED_SERVERS, arr.toString()).apply();
    }

    private void upsertSavedServer(String label, String rawUrl) {
        String url = stripTrailingSlash(rawUrl);
        if (!isValidHttpsUrl(url)) return;
        List<SavedServer> list = loadSavedServers();
        String existingLabel = "";
        for (int i = list.size() - 1; i >= 0; i--) {
            if (sameServerUrl(list.get(i).url, url)) {
                if (existingLabel.isEmpty()) {
                    existingLabel = list.get(i).label;
                }
                list.remove(i);
            }
        }
        String resolvedLabel = label != null ? label.trim() : "";
        if (resolvedLabel.isEmpty()) {
            resolvedLabel = !existingLabel.isEmpty() ? existingLabel : deriveDefaultServerLabel(url);
        }
        list.add(0, new SavedServer(resolvedLabel, url, System.currentTimeMillis()));
        if (list.size() > MAX_SAVED_SERVERS) {
            list = new ArrayList<>(list.subList(0, MAX_SAVED_SERVERS));
        }
        saveSavedServers(list);
    }

    private void removeSavedServer(String rawUrl) {
        String url = stripTrailingSlash(rawUrl);
        List<SavedServer> list = loadSavedServers();
        boolean changed = false;
        for (int i = list.size() - 1; i >= 0; i--) {
            if (sameServerUrl(list.get(i).url, url)) {
                list.remove(i);
                changed = true;
            }
        }
        if (changed) {
            saveSavedServers(list);
        }
    }

    private static boolean containsServerUrl(List<SavedServer> list, String url) {
        for (SavedServer item : list) {
            if (sameServerUrl(item.url, url)) return true;
        }
        return false;
    }

    private static boolean sameServerUrl(String a, String b) {
        String na = normalizeServerComparable(a);
        String nb = normalizeServerComparable(b);
        return !na.isEmpty() && na.equals(nb);
    }

    private static String normalizeServerComparable(String raw) {
        String cleaned = stripTrailingSlash(raw);
        String origin = normalizeHttpsOrigin(cleaned);
        if (origin.isEmpty()) return "";
        try {
            Uri uri = Uri.parse(cleaned);
            String path = uri.getPath();
            if (path == null || path.isEmpty() || "/".equals(path)) {
                return origin;
            }
            return origin + stripTrailingSlash(path);
        } catch (Exception e) {
            return origin;
        }
    }

    private static String deriveDefaultServerLabel(String url) {
        try {
            Uri uri = Uri.parse(url);
            String host = uri.getHost();
            if (host != null && !host.isEmpty()) {
                String lower = host.toLowerCase(Locale.ROOT);
                return lower.startsWith("www.") ? lower.substring(4) : lower;
            }
        } catch (Exception ignored) {
            // Fall through
        }
        return "OrbitDesk Server";
    }

    private static String formatHostSummary(String url) {
        try {
            Uri uri = Uri.parse(url);
            String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.ROOT) : "";
            int port = uri.getPort();
            String path = uri.getPath();
            StringBuilder sb = new StringBuilder(host);
            if (port > 0 && port != 443) {
                sb.append(':').append(port);
            }
            if (path != null && !path.isEmpty() && !"/".equals(path)) {
                sb.append(stripTrailingSlash(path));
            }
            if (sb.length() > 0) return sb.toString();
        } catch (Exception ignored) {
            // Fall through
        }
        return url;
    }

    private void connectToServer(String label, String rawUrl) {
        String candidate = stripTrailingSlash(rawUrl);
        if (!isValidHttpsUrl(candidate)) return;
        String previousOrigin = normalizeHttpsOrigin(prefs.getString(KEY_SERVER_URL, ""));
        String nextOrigin = normalizeHttpsOrigin(candidate);
        boolean sameOrigin = !previousOrigin.isEmpty() && previousOrigin.equals(nextOrigin);
        if (!sameOrigin) {
            synchronized (refreshLock) {
                clearStoredTokens();
            }
        }
        upsertSavedServer(label, candidate);
        prefs.edit().putString(KEY_SERVER_URL, candidate).apply();
        triggerProactiveRefreshIfNeeded();
        loadCurrentTarget();
    }

    private String validateServerUrlError(String candidate) {
        if (candidate.isEmpty()) {
            return "Enter an https:// server URL or choose a saved server above.";
        }
        if (candidate.toLowerCase(Locale.ROOT).startsWith("http://")) {
            return "Only https:// URLs are allowed (http:// is blocked).";
        }
        try {
            Uri parsed = Uri.parse(candidate);
            if (!"https".equalsIgnoreCase(parsed.getScheme())) {
                return "Server URL must start with https://.";
            }
            if (hasUserInfo(parsed)) {
                return "Server URL must not include embedded credentials (@).";
            }
        } catch (Exception ignored) {
            return "Enter a valid https:// server URL.";
        }
        if (!isValidHttpsUrl(candidate)) {
            return "Enter a valid https:// server URL (e.g. https://your-worker.workers.dev).";
        }
        return null;
    }

    // -------------------------------------------------------------------------
    // Quiet Studio Saved Servers Picker Dialog
    // -------------------------------------------------------------------------

    private void showServerDialog() {
        if (isFinishing() || isDestroyed()) return;
        boolean dark = isDarkMode();
        int ink = dark ? COLOR_DARK_INK : COLOR_LIGHT_INK;
        int muted = dark ? COLOR_DARK_MUTED : COLOR_LIGHT_MUTED;
        int surface = dark ? COLOR_DARK_SURFACE : COLOR_LIGHT_SURFACE;
        int activeSurface = dark ? COLOR_DARK_ACTIVE_BG : COLOR_LIGHT_ACTIVE_BG;
        int line = dark ? COLOR_DARK_LINE : COLOR_LIGHT_LINE;
        int accent = dark ? COLOR_ACCENT_DARK : COLOR_ACCENT;
        int errorColor = dark ? COLOR_ERROR_DARK : COLOR_ACCENT;

        ScrollView scrollView = new ScrollView(this);
        scrollView.setFillViewport(true);

        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(dp(20), dp(12), dp(20), dp(8));
        scrollView.addView(container, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        TextView subtitle = new TextView(this);
        subtitle.setText("Switch saved HTTPS servers in one tap or add a new deployment. Sign-in uses Chrome Custom Tabs + PKCE.");
        subtitle.setTextColor(muted);
        subtitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        subtitle.setLineSpacing(0f, 1.3f);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        subLp.bottomMargin = dp(14);
        container.addView(subtitle, subLp);

        final TextView savedHeader = new TextView(this);
        savedHeader.setText("SAVED SERVERS");
        savedHeader.setTextColor(muted);
        savedHeader.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        savedHeader.setLetterSpacing(0.08f);
        LinearLayout.LayoutParams savedHeaderLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        savedHeaderLp.bottomMargin = dp(8);
        container.addView(savedHeader, savedHeaderLp);

        final LinearLayout savedListContainer = new LinearLayout(this);
        savedListContainer.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams listLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        listLp.bottomMargin = dp(14);
        container.addView(savedListContainer, listLp);

        View divider = new View(this);
        divider.setBackgroundColor(line);
        LinearLayout.LayoutParams divLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1))
        );
        divLp.bottomMargin = dp(14);
        container.addView(divider, divLp);

        TextView addHeader = new TextView(this);
        addHeader.setText("ADD SERVER");
        addHeader.setTextColor(muted);
        addHeader.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        addHeader.setLetterSpacing(0.08f);
        LinearLayout.LayoutParams addHeaderLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        addHeaderLp.bottomMargin = dp(8);
        container.addView(addHeader, addHeaderLp);

        TextView nameLabel = new TextView(this);
        nameLabel.setText("Label (optional)");
        nameLabel.setTextColor(ink);
        nameLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams nameLabelLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        nameLabelLp.bottomMargin = dp(6);
        container.addView(nameLabel, nameLabelLp);

        final EditText labelInput = new EditText(this);
        labelInput.setHint("e.g. Personal Worker");
        labelInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS);
        labelInput.setSingleLine(true);
        labelInput.setTextColor(ink);
        labelInput.setHintTextColor(muted);
        labelInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        labelInput.setBackground(makeRoundedBorderDrawable(surface, line, dp(8)));
        labelInput.setPadding(dp(12), dp(10), dp(12), dp(10));
        LinearLayout.LayoutParams labelInputLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        labelInputLp.bottomMargin = dp(12);
        container.addView(labelInput, labelInputLp);

        TextView urlLabel = new TextView(this);
        urlLabel.setText("Server URL");
        urlLabel.setTextColor(ink);
        urlLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams urlLabelLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        urlLabelLp.bottomMargin = dp(6);
        container.addView(urlLabel, urlLabelLp);

        final EditText urlInput = new EditText(this);
        urlInput.setHint("https://your-worker.workers.dev");
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        urlInput.setSingleLine(false);
        urlInput.setMinLines(1);
        urlInput.setMaxLines(3);
        urlInput.setHorizontallyScrolling(false);
        urlInput.setGravity(Gravity.TOP | Gravity.START);
        urlInput.setTextColor(ink);
        urlInput.setHintTextColor(muted);
        urlInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        urlInput.setBackground(makeRoundedBorderDrawable(surface, line, dp(8)));
        urlInput.setPadding(dp(12), dp(10), dp(12), dp(10));
        container.addView(urlInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        final TextView inlineError = new TextView(this);
        inlineError.setTextColor(errorColor);
        inlineError.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        inlineError.setVisibility(View.GONE);
        LinearLayout.LayoutParams errLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        errLp.topMargin = dp(6);
        container.addView(inlineError, errLp);

        urlInput.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
                if (inlineError.getVisibility() == View.VISIBLE) {
                    inlineError.setVisibility(View.GONE);
                    inlineError.setText("");
                    urlInput.setBackground(makeRoundedBorderDrawable(surface, line, dp(8)));
                }
            }

            @Override
            public void afterTextChanged(Editable s) {}
        });

        final AlertDialog dialog = new AlertDialog.Builder(this, dialogThemeResId())
                .setTitle("OrbitDesk Servers")
                .setView(scrollView)
                .setPositiveButton("Add & Connect", null)
                .setNeutralButton("Offline Demo", (d, w) -> {
                    synchronized (refreshLock) {
                        clearStoredTokens();
                    }
                    prefs.edit().remove(KEY_SERVER_URL).apply();
                    loadCurrentTarget();
                })
                .setNegativeButton("Cancel", null)
                .create();

        final Runnable[] rebuildRef = new Runnable[1];
        rebuildRef[0] = () -> {
            savedListContainer.removeAllViews();
            List<SavedServer> servers = loadSavedServers();
            String activeUrl = stripTrailingSlash(prefs.getString(KEY_SERVER_URL, ""));
            boolean hasAny = !servers.isEmpty();
            savedHeader.setVisibility(hasAny ? View.VISIBLE : View.GONE);
            savedListContainer.setVisibility(hasAny ? View.VISIBLE : View.GONE);
            divider.setVisibility(hasAny ? View.VISIBLE : View.GONE);

            for (int i = 0; i < servers.size(); i++) {
                final SavedServer server = servers.get(i);
                final boolean isActive = sameServerUrl(server.url, activeUrl);

                LinearLayout row = new LinearLayout(this);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setMinimumHeight(dp(50));
                row.setBackground(makeRoundedBorderDrawable(
                        isActive ? activeSurface : surface,
                        isActive ? accent : line,
                        dp(8)
                ));
                row.setPadding(dp(12), dp(8), dp(6), dp(8));
                LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                );
                if (i < servers.size() - 1) {
                    rowLp.bottomMargin = dp(8);
                }

                LinearLayout textCol = new LinearLayout(this);
                textCol.setOrientation(LinearLayout.VERTICAL);
                textCol.setClickable(true);
                textCol.setFocusable(true);
                textCol.setOnClickListener(v -> {
                    connectToServer(server.label, server.url);
                    dialog.dismiss();
                });

                LinearLayout titleRow = new LinearLayout(this);
                titleRow.setOrientation(LinearLayout.HORIZONTAL);
                titleRow.setGravity(Gravity.CENTER_VERTICAL);

                TextView serverName = new TextView(this);
                serverName.setText(server.label);
                serverName.setTextColor(ink);
                serverName.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
                serverName.setTypeface(null, isActive ? Typeface.BOLD : Typeface.NORMAL);
                serverName.setSingleLine(true);
                serverName.setEllipsize(TextUtils.TruncateAt.END);
                titleRow.addView(serverName, new LinearLayout.LayoutParams(
                        0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
                ));

                if (isActive) {
                    TextView activeBadge = new TextView(this);
                    activeBadge.setText("Active");
                    activeBadge.setTextColor(accent);
                    activeBadge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
                    activeBadge.setTypeface(null, Typeface.BOLD);
                    LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
                    );
                    badgeLp.leftMargin = dp(8);
                    titleRow.addView(activeBadge, badgeLp);
                }

                textCol.addView(titleRow, new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                ));

                TextView hostText = new TextView(this);
                hostText.setText(formatHostSummary(server.url));
                hostText.setTextColor(muted);
                hostText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                hostText.setSingleLine(true);
                hostText.setEllipsize(TextUtils.TruncateAt.END);
                LinearLayout.LayoutParams hostLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                );
                hostLp.topMargin = dp(2);
                textCol.addView(hostText, hostLp);

                row.addView(textCol, new LinearLayout.LayoutParams(
                        0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
                ));

                TextView removeBtn = new TextView(this);
                removeBtn.setText("\u00d7");
                removeBtn.setContentDescription("Remove " + server.label);
                removeBtn.setTextColor(muted);
                removeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
                removeBtn.setGravity(Gravity.CENTER);
                removeBtn.setClickable(true);
                removeBtn.setFocusable(true);
                removeBtn.setOnClickListener(v -> {
                    removeSavedServer(server.url);
                    rebuildRef[0].run();
                });
                LinearLayout.LayoutParams removeLp = new LinearLayout.LayoutParams(dp(44), dp(44));
                removeLp.leftMargin = dp(4);
                row.addView(removeBtn, removeLp);

                savedListContainer.addView(row, rowLp);
            }
        };
        rebuildRef[0].run();

        dialog.show();
        if (dialog.getWindow() != null) {
            GradientDrawable dialogBg = new GradientDrawable();
            dialogBg.setColor(dark ? COLOR_DARK_BG : COLOR_LIGHT_BG);
            dialogBg.setCornerRadius(dp(14));
            dialogBg.setStroke(dp(1), line);
            dialog.getWindow().setBackgroundDrawable(dialogBg);
        }
        styleDialogButtons(dialog, dark);

        // Keep dialog open on validation error and show inline red error message instead of toasting.
        Button posBtn = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        if (posBtn != null) {
            posBtn.setOnClickListener(v -> {
                String rawUrl = urlInput.getText() != null ? urlInput.getText().toString() : "";
                String candidate = stripTrailingSlash(rawUrl.replace("\r", "").replace("\n", "").trim());
                String err = validateServerUrlError(candidate);
                if (err != null) {
                    inlineError.setText(err);
                    inlineError.setVisibility(View.VISIBLE);
                    urlInput.setBackground(makeRoundedBorderDrawable(surface, errorColor, dp(8)));
                    urlInput.requestFocus();
                    return;
                }
                String labelText = labelInput.getText() != null ? labelInput.getText().toString().trim() : "";
                connectToServer(labelText, candidate);
                dialog.dismiss();
            });
        }
    }

    private GradientDrawable makeRoundedBorderDrawable(int fillColor, int strokeColor, int radiusPx) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fillColor);
        drawable.setCornerRadius(radiusPx);
        drawable.setStroke(Math.max(1, dp(1)), strokeColor);
        return drawable;
    }

    private void styleDialogButtons(AlertDialog dialog, boolean dark) {
        int muted = dark ? COLOR_DARK_MUTED : COLOR_LIGHT_MUTED;
        int ink = dark ? COLOR_DARK_INK : COLOR_LIGHT_INK;
        int accent = dark ? COLOR_ACCENT_DARK : COLOR_ACCENT;

        Button pos = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        if (pos != null) {
            pos.setAllCaps(false);
            pos.setTextColor(accent);
            pos.setTypeface(null, Typeface.BOLD);
        }
        Button neu = dialog.getButton(AlertDialog.BUTTON_NEUTRAL);
        if (neu != null) {
            neu.setAllCaps(false);
            neu.setTextColor(ink);
        }
        Button neg = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
        if (neg != null) {
            neg.setAllCaps(false);
            neg.setTextColor(muted);
        }
    }

    // -------------------------------------------------------------------------
    // OAuth 2.1 PKCE + 30-Day Silent Refresh + Sign Out
    // -------------------------------------------------------------------------

    private static String sanitizeLoginHint(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > 200) return null;
        if (!trimmed.matches("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$")) return null;
        return trimmed;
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

            prefs.edit()
                    .putString(KEY_PKCE_VERIFIER, verifier)
                    .putString(KEY_PKCE_STATE, state)
                    .apply();

            Uri.Builder authUriBuilder = Uri.parse(stripTrailingSlash(serverBaseUrl) + "/oauth/authorize")
                    .buildUpon()
                    .appendQueryParameter("client_id", OAUTH_CLIENT_ID)
                    .appendQueryParameter("response_type", "code")
                    .appendQueryParameter("redirect_uri", OAUTH_REDIRECT_URI)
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
            prefs.edit().remove(KEY_PKCE_VERIFIER).remove(KEY_PKCE_STATE).apply();
            Toast.makeText(this, "Sign-in cancelled or denied.", Toast.LENGTH_LONG).show();
            loadCurrentTarget();
            return;
        }
        String code = uri.getQueryParameter("code");
        String returnedState = uri.getQueryParameter("state");
        String savedState = prefs.getString(KEY_PKCE_STATE, "");
        String verifier = prefs.getString(KEY_PKCE_VERIFIER, "");
        String server = stripTrailingSlash(prefs.getString(KEY_SERVER_URL, ""));

        prefs.edit().remove(KEY_PKCE_VERIFIER).remove(KEY_PKCE_STATE).apply();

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
                        + "&redirect_uri=" + URLEncoder.encode(OAUTH_REDIRECT_URI, "UTF-8")
                        + "&code=" + URLEncoder.encode(code, "UTF-8")
                        + "&code_verifier=" + URLEncoder.encode(verifier, "UTF-8");
                URL tokenUrl = new URL(server + "/oauth/token");
                if (!"https".equalsIgnoreCase(tokenUrl.getProtocol())) {
                    throw new IllegalStateException("HTTPS required");
                }
                conn = (HttpURLConnection) tokenUrl.openConnection();
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(15000);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                conn.setRequestProperty("Accept", "application/json");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body.getBytes(StandardCharsets.UTF_8));
                }
                int status = conn.getResponseCode();
                InputStream is = status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream();
                String respText = readAll(is);
                if (status != 200) {
                    throw new IllegalStateException("Token exchange failed (" + status + ")");
                }
                JSONObject json = new JSONObject(respText);
                String accessToken = json.optString("access_token", "");
                String refreshToken = json.optString("refresh_token", "");
                long expiresInSec = json.optLong("expires_in", DEFAULT_ACCESS_TTL_SECONDS);
                if (accessToken.isEmpty()) {
                    throw new IllegalStateException("Server did not return an access token");
                }
                synchronized (refreshLock) {
                    saveTokensLocked(accessToken, refreshToken, expiresInSec);
                }
                upsertSavedServer(null, server);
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

    private void saveTokensLocked(String accessToken, String refreshToken, long expiresInSeconds) throws Exception {
        long ttlSec = expiresInSeconds > 0L ? expiresInSeconds : DEFAULT_ACCESS_TTL_SECONDS;
        long expiresAtMs = System.currentTimeMillis() + ttlSec * 1000L;
        saveEncryptedSecret(KEY_ACCESS_ENC, KEY_ACCESS_IV, accessToken);
        if (refreshToken != null && !refreshToken.isEmpty()) {
            saveEncryptedSecret(KEY_REFRESH_ENC, KEY_REFRESH_IV, refreshToken);
        }
        prefs.edit().putLong(KEY_ACCESS_EXPIRES_AT, expiresAtMs).apply();
    }

    private boolean isAccessTokenFresh() {
        String enc = prefs.getString(KEY_ACCESS_ENC, "");
        String iv = prefs.getString(KEY_ACCESS_IV, "");
        if (enc.isEmpty() || iv.isEmpty()) return false;
        long expiresAt = prefs.getLong(KEY_ACCESS_EXPIRES_AT, 0L);
        return expiresAt > System.currentTimeMillis() + REFRESH_LEAD_MS;
    }

    private boolean needsProactiveRefresh() {
        String server = stripTrailingSlash(prefs.getString(KEY_SERVER_URL, ""));
        if (!isValidHttpsUrl(server)) return false;
        String refreshEnc = prefs.getString(KEY_REFRESH_ENC, "");
        String refreshIv = prefs.getString(KEY_REFRESH_IV, "");
        if (refreshEnc.isEmpty() || refreshIv.isEmpty()) return false;
        return !isAccessTokenFresh();
    }

    private void triggerProactiveRefreshIfNeeded() {
        if (!needsProactiveRefresh() || executor.isShutdown()) return;
        try {
            executor.execute(() -> {
                if (needsProactiveRefresh()) {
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
        String preLockAccess = readEncryptedSecret(KEY_ACCESS_ENC, KEY_ACCESS_IV);
        synchronized (refreshLock) {
            // Single-flight coalescing: if another thread already refreshed while we waited, reuse the fresh token.
            String currentAccess = readEncryptedSecret(KEY_ACCESS_ENC, KEY_ACCESS_IV);
            if (!currentAccess.isEmpty()
                    && !currentAccess.equals(preLockAccess)
                    && isAccessTokenFresh()) {
                return currentAccess;
            }

            String refreshToken = readEncryptedSecret(KEY_REFRESH_ENC, KEY_REFRESH_IV);
            String server = stripTrailingSlash(prefs.getString(KEY_SERVER_URL, ""));
            if (refreshToken.isEmpty() || !isValidHttpsUrl(server)) {
                return "";
            }

            HttpURLConnection conn = null;
            try {
                String body = "grant_type=refresh_token"
                        + "&client_id=" + URLEncoder.encode(OAUTH_CLIENT_ID, "UTF-8")
                        + "&refresh_token=" + URLEncoder.encode(refreshToken, "UTF-8");
                URL tokenUrl = new URL(server + "/oauth/token");
                if (!"https".equalsIgnoreCase(tokenUrl.getProtocol())) {
                    return "";
                }
                conn = (HttpURLConnection) tokenUrl.openConnection();
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(15000);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                conn.setRequestProperty("Accept", "application/json");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body.getBytes(StandardCharsets.UTF_8));
                }

                int status = conn.getResponseCode();
                InputStream is = status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream();
                String respText = readAll(is);

                if (status == 200) {
                    JSONObject json = new JSONObject(respText);
                    String newAccess = json.optString("access_token", "");
                    String newRefresh = json.optString("refresh_token", "");
                    long expiresInSec = json.optLong("expires_in", DEFAULT_ACCESS_TTL_SECONDS);
                    if (newAccess.isEmpty()) {
                        return "";
                    }
                    saveTokensLocked(newAccess, newRefresh, expiresInSec);
                    return newAccess;
                }

                if (status == 400 || status == 401) {
                    // Refresh token is revoked, reused, or expired -> clear stored auth tokens.
                    clearStoredTokens();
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
            URL revokeUrl = new URL(stripTrailingSlash(server) + "/oauth/revoke");
            if (!"https".equalsIgnoreCase(revokeUrl.getProtocol())) return;
            conn = (HttpURLConnection) revokeUrl.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            conn.setRequestProperty("Accept", "application/json");
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.getBytes(StandardCharsets.UTF_8));
            }
            conn.getResponseCode();
        } catch (Exception ignored) {
            // Best-effort revocation only
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void clearCookiesForOrigin(String serverUrl) {
        String origin = normalizeHttpsOrigin(serverUrl);
        if (origin.isEmpty()) return;
        try {
            CookieManager cm = CookieManager.getInstance();
            String existing = cm.getCookie(origin);
            if (existing != null && !existing.isEmpty()) {
                String[] parts = existing.split(";");
                for (String part : parts) {
                    int eq = part.indexOf('=');
                    if (eq <= 0) continue;
                    String name = part.substring(0, eq).trim();
                    if (name.isEmpty()) continue;
                    expireCookieOnOrigin(cm, origin, name);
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

    // -------------------------------------------------------------------------
    // Android Keystore AES-256-GCM encrypted token storage
    // -------------------------------------------------------------------------

    private SecretKey getOrCreateKeystoreKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        KeyStore.Entry entry = ks.getEntry(KEYSTORE_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                KEYSTORE_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build();
        kg.init(spec);
        return kg.generateKey();
    }

    private void saveEncryptedSecret(String encKey, String ivKey, String plaintext) throws Exception {
        SecretKey key = getOrCreateKeystoreKey();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] iv = cipher.getIV();
        byte[] ciphertext = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
        prefs.edit()
                .putString(encKey, Base64.encodeToString(ciphertext, Base64.NO_WRAP))
                .putString(ivKey, Base64.encodeToString(iv, Base64.NO_WRAP))
                .apply();
    }

    private String readEncryptedSecret(String encKey, String ivKey) {
        String enc = prefs.getString(encKey, "");
        String ivB64 = prefs.getString(ivKey, "");
        if (enc.isEmpty() || ivB64.isEmpty()) return "";
        try {
            SecretKey key = getOrCreateKeystoreKey();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            byte[] iv = Base64.decode(ivB64, Base64.NO_WRAP);
            byte[] ct = Base64.decode(enc, Base64.NO_WRAP);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
            return new String(cipher.doFinal(ct), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }

    /**
     * Clears ONLY auth tokens & transient PKCE state.
     * Preserves KEY_SERVER_URL, KEY_SAVED_SERVERS, and KEY_THEME_MODE.
     */
    private void clearStoredTokens() {
        prefs.edit()
                .remove(KEY_ACCESS_ENC)
                .remove(KEY_ACCESS_IV)
                .remove(KEY_ACCESS_EXPIRES_AT)
                .remove(KEY_REFRESH_ENC)
                .remove(KEY_REFRESH_IV)
                .remove(KEY_PKCE_VERIFIER)
                .remove(KEY_PKCE_STATE)
                .apply();
    }

    private void openCustomTab(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            Bundle extras = new Bundle();
            extras.putBinder("android.support.customtabs.extra.SESSION", null);
            intent.putExtras(extras);
            intent.putExtra("android.support.customtabs.extra.TOOLBAR_COLOR",
                    isDarkMode() ? COLOR_DARK_BG : COLOR_LIGHT_BG);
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

    private static boolean constantTimeEquals(String a, String b) {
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

    private static String stripTrailingSlash(String raw) {
        String s = raw == null ? "" : raw.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private boolean isValidHttpsUrl(String raw) {
        return !normalizeHttpsOrigin(raw).isEmpty();
    }

    private boolean isTrustedServerOrigin() {
        String current = lastCommittedOrigin;
        if (current == null || current.isEmpty()) return false;
        String expected = normalizeHttpsOrigin(prefs.getString(KEY_SERVER_URL, ""));
        return !expected.isEmpty() && current.equals(expected);
    }

    private static boolean hasUserInfo(Uri uri) {
        String userInfo = uri.getUserInfo();
        if (userInfo != null && !userInfo.isEmpty()) return true;
        String authority = uri.getAuthority();
        return authority != null && authority.indexOf('@') >= 0;
    }

    private static String normalizeHttpsOrigin(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        try {
            return normalizeHttpsOrigin(Uri.parse(raw));
        } catch (Exception e) {
            return "";
        }
    }

    private static String normalizeHttpsOrigin(Uri uri) {
        if (uri == null) return "";
        if (!"https".equalsIgnoreCase(uri.getScheme())) return "";
        if (hasUserInfo(uri)) return "";
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return "";
        for (int i = 0; i < host.length(); i++) {
            char c = host.charAt(i);
            if (c <= 0x20 || c == '\\' || c == '@' || c == '/' || c == '?' || c == '#') {
                return "";
            }
        }
        String normalizedHost = host.toLowerCase(Locale.ROOT);
        int port = uri.getPort();
        if (port == -1 || port == 443) {
            return "https://" + normalizedHost;
        }
        if (port > 0 && port <= 65535) {
            return "https://" + normalizedHost + ":" + port;
        }
        return "";
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    private final class NativeBridge {
        @JavascriptInterface
        public boolean isNative() {
            return true;
        }

        @JavascriptInterface
        public String getServerUrl() {
            return prefs.getString(KEY_SERVER_URL, "");
        }

        @JavascriptInterface
        public String getSessionToken() {
            if (!isTrustedServerOrigin()) {
                return "";
            }
            return readEncryptedSecret(KEY_ACCESS_ENC, KEY_ACCESS_IV);
        }

        @JavascriptInterface
        public String refreshSession() {
            if (!isTrustedServerOrigin()) {
                return "";
            }
            return refreshAccessTokenBlocking();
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
                server = stripTrailingSlash(prefs.getString(KEY_SERVER_URL, ""));
                refreshToken = readEncryptedSecret(KEY_REFRESH_ENC, KEY_REFRESH_IV);
                accessToken = readEncryptedSecret(KEY_ACCESS_ENC, KEY_ACCESS_IV);
                clearStoredTokens();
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
                if (isFinishing() || isDestroyed()) return;
                webThemeOverride = normalized;
                prefs.edit().putString(KEY_THEME_MODE, normalized).apply();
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
                String saved = stripTrailingSlash(prefs.getString(KEY_SERVER_URL, ""));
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
            mainHandler.post(MainActivity.this::showServerDialog);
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
                    clearStoredTokens();
                }
            });
        }

        @JavascriptInterface
        public boolean copyText(String text) {
            if (text == null) return false;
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
