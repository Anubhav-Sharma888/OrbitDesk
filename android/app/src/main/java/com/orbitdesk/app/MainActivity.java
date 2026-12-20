package com.orbitdesk.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.text.InputType;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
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
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * OrbitDesk Android WebView wrapper with:
 * - Android 16 (API 36) edge-to-edge WindowInsets padding (zero overlap with status/nav bars).
 * - Slim non-overlapping native top strip shown ONLY in offline demo mode.
 * - Real Chrome Custom Tabs + orbitdesk://auth OAuth 2.1 + mandatory PKCE (S256).
 * - Android Keystore AES-256-GCM encrypted token storage (zero plaintext tokens in prefs).
 * - window.OrbitDeskNative JS bridge for seamless web UI integration.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "orbitdesk_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_PKCE_VERIFIER = "pkce_verifier";
    private static final String KEY_PKCE_STATE = "pkce_state";
    private static final String KEY_ACCESS_ENC = "access_token_enc";
    private static final String KEY_ACCESS_IV = "access_token_iv";
    private static final String KEY_REFRESH_ENC = "refresh_token_enc";
    private static final String KEY_REFRESH_IV = "refresh_token_iv";
    private static final String KEYSTORE_ALIAS = "orbitdesk_token_key_v1";

    private static final String OAUTH_CLIENT_ID = "orbitdesk-android";
    private static final String OAUTH_REDIRECT_URI = "orbitdesk://auth";
    private static final String OAUTH_SCOPES = "orbitdesk:read orbitdesk:write orbitdesk:sync";
    private static final String LOCAL_DEMO_URL = "file:///android_asset/orbitdesk.html";

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final SecureRandom secureRandom = new SecureRandom();

    private WebView webView;
    private LinearLayout demoBar;
    private SharedPreferences prefs;
    private OnBackInvokedCallback backCallback;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#F7F9FF"));

        // Edge-to-edge WindowInsets padding (Android 15/16 API 35-36 safe).
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Insets bars = insets.getInsets(
                        WindowInsets.Type.statusBars()
                                | WindowInsets.Type.displayCutout()
                                | WindowInsets.Type.navigationBars()
                                | WindowInsets.Type.ime()
                );
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            } else {
                v.setPadding(
                        insets.getSystemWindowInsetLeft(),
                        insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(),
                        insets.getSystemWindowInsetBottom()
                );
            }
            return insets;
        });

        // Slim non-overlapping utility strip shown ONLY in offline demo mode (above WebView).
        demoBar = new LinearLayout(this);
        demoBar.setOrientation(LinearLayout.HORIZONTAL);
        demoBar.setGravity(Gravity.CENTER_VERTICAL);
        demoBar.setBackgroundColor(Color.parseColor("#FEF3C7"));
        demoBar.setPadding(dp(14), dp(6), dp(14), dp(6));

        TextView demoLabel = new TextView(this);
        demoLabel.setText("Offline demo · Sample data");
        demoLabel.setTextColor(Color.parseColor("#92400E"));
        demoLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams labelLp = new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
        );
        demoBar.addView(demoLabel, labelLp);

        TextView connectBtn = new TextView(this);
        connectBtn.setText("Connect server");
        connectBtn.setTextColor(Color.parseColor("#006194"));
        connectBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        connectBtn.setPadding(dp(8), dp(2), dp(2), dp(2));
        connectBtn.setOnClickListener(v -> showServerDialog());
        demoBar.addView(connectBtn);

        root.addView(demoBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        webView = new WebView(this);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setBuiltInZoomControls(false);
        settings.setSupportMultipleWindows(true);

        webView.addJavascriptInterface(new NativeBridge(), "OrbitDeskNative");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setNegativeButton("Cancel", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                WebView.HitTestResult hit = view.getHitTestResult();
                String extra = hit != null ? hit.getExtra() : null;
                if (extra != null && extra.startsWith("https://")) {
                    openExternalBrowser(Uri.parse(extra));
                }
                return false;
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                if ("file".equalsIgnoreCase(scheme)) {
                    return false;
                }
                if ("orbitdesk".equalsIgnoreCase(scheme) && "auth".equalsIgnoreCase(uri.getHost())) {
                    handleAuthCallback(uri);
                    return true;
                }
                if (!"https".equalsIgnoreCase(scheme)) {
                    return true;
                }
                String host = uri.getHost() != null ? uri.getHost().toLowerCase() : "";
                String path = uri.getPath() != null ? uri.getPath() : "";

                // Never run Google OAuth inside embedded WebView (403 disallowed_useragent).
                if (host.equals("accounts.google.com") || path.startsWith("/oauth/")) {
                    openCustomTab(uri);
                    return true;
                }

                String saved = prefs.getString(KEY_SERVER_URL, "");
                if (!saved.isEmpty()) {
                    Uri savedUri = Uri.parse(saved);
                    String savedHost = savedUri.getHost() != null ? savedUri.getHost().toLowerCase() : "";
                    if (host.equals(savedHost)) {
                        return false;
                    }
                    // Allow Apps Script redirect domain ONLY when user configured a script.google.com server.
                    if (savedHost.equals("script.google.com") && host.endsWith(".googleusercontent.com")) {
                        return false;
                    }
                }
                openExternalBrowser(uri);
                return true;
            }
        });

        root.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
        ));

        setContentView(root);
        // Apply light-mode status & navigation bar icons AFTER setContentView attaches DecorView (Android 16 safe).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            root.post(() -> {
                if (getWindow().peekDecorView() == null) return;
                WindowInsetsController controller = getWindow().getInsetsController();
                if (controller != null) {
                    controller.setSystemBarsAppearance(
                            WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,
                            WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                    );
                }
            });
        }
        registerBackNavigation();

        Intent launchIntent = getIntent();
        if (launchIntent != null && launchIntent.getData() != null
                && "orbitdesk".equalsIgnoreCase(launchIntent.getData().getScheme())) {
            handleAuthCallback(launchIntent.getData());
        } else {
            loadCurrentTarget();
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
        }
        executor.shutdownNow();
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

    private void loadCurrentTarget() {
        String saved = prefs.getString(KEY_SERVER_URL, "");
        if (isValidHttpsUrl(saved)) {
            demoBar.setVisibility(View.GONE);
            webView.loadUrl(saved);
        } else {
            demoBar.setVisibility(View.VISIBLE);
            webView.loadUrl(LOCAL_DEMO_URL);
        }
    }

    private void showServerDialog() {
        final EditText input = new EditText(this);
        input.setHint("https://your-worker.workers.dev");
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(prefs.getString(KEY_SERVER_URL, ""));
        int pad = dp(18);
        input.setPadding(pad, dp(12), pad, dp(12));

        new AlertDialog.Builder(this)
                .setTitle("OrbitDesk Live Server")
                .setMessage("Enter your HTTPS Cloudflare Workers (recommended) or Apps Script Web App URL. Sign-in uses Chrome Custom Tabs + PKCE.")
                .setView(input)
                .setPositiveButton("Connect & Sign in", (d, w) -> {
                    String candidate = stripTrailingSlash(input.getText() != null ? input.getText().toString().trim() : "");
                    if (candidate.isEmpty()) {
                        clearStoredTokens();
                        prefs.edit().remove(KEY_SERVER_URL).apply();
                        loadCurrentTarget();
                        return;
                    }
                    if (!isValidHttpsUrl(candidate)) {
                        Toast.makeText(this, "Only valid https:// URLs are allowed.", Toast.LENGTH_LONG).show();
                        return;
                    }
                    clearStoredTokens();
                    prefs.edit().putString(KEY_SERVER_URL, candidate).apply();
                    loadCurrentTarget();
                })
                .setNeutralButton("Offline Demo", (d, w) -> {
                    clearStoredTokens();
                    prefs.edit().remove(KEY_SERVER_URL).apply();
                    loadCurrentTarget();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void startNativePkceAuth(String serverBaseUrl) {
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

            Uri authUri = Uri.parse(stripTrailingSlash(serverBaseUrl) + "/oauth/authorize")
                    .buildUpon()
                    .appendQueryParameter("client_id", OAUTH_CLIENT_ID)
                    .appendQueryParameter("response_type", "code")
                    .appendQueryParameter("redirect_uri", OAUTH_REDIRECT_URI)
                    .appendQueryParameter("scope", OAUTH_SCOPES)
                    .appendQueryParameter("state", state)
                    .appendQueryParameter("code_challenge", challenge)
                    .appendQueryParameter("code_challenge_method", "S256")
                    .build();
            openCustomTab(authUri);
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

        executor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                String body = "grant_type=authorization_code"
                        + "&client_id=" + URLEncoder.encode(OAUTH_CLIENT_ID, "UTF-8")
                        + "&redirect_uri=" + URLEncoder.encode(OAUTH_REDIRECT_URI, "UTF-8")
                        + "&code=" + URLEncoder.encode(code, "UTF-8")
                        + "&code_verifier=" + URLEncoder.encode(verifier, "UTF-8");
                URL tokenUrl = new URL(server + "/oauth/token");
                conn = (HttpURLConnection) tokenUrl.openConnection();
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(15000);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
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
                if (accessToken.isEmpty()) {
                    throw new IllegalStateException("Server did not return an access token");
                }
                saveEncryptedSecret(KEY_ACCESS_ENC, KEY_ACCESS_IV, accessToken);
                if (!refreshToken.isEmpty()) {
                    saveEncryptedSecret(KEY_REFRESH_ENC, KEY_REFRESH_IV, refreshToken);
                }
                mainHandler.post(() -> {
                    Toast.makeText(MainActivity.this, "Signed in to OrbitDesk.", Toast.LENGTH_SHORT).show();
                    loadCurrentTarget();
                });
            } catch (Exception e) {
                mainHandler.post(() -> {
                    Toast.makeText(MainActivity.this, "Could not complete sign-in. Try again.", Toast.LENGTH_LONG).show();
                    loadCurrentTarget();
                });
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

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

    private void clearStoredTokens() {
        prefs.edit()
                .remove(KEY_ACCESS_ENC)
                .remove(KEY_ACCESS_IV)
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
            intent.putExtra("android.support.customtabs.extra.TOOLBAR_COLOR", Color.parseColor("#006194"));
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
        if (raw == null || raw.isEmpty()) return false;
        try {
            Uri uri = Uri.parse(raw);
            return "https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null && !uri.getHost().isEmpty();
        } catch (Exception e) {
            return false;
        }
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
            return readEncryptedSecret(KEY_ACCESS_ENC, KEY_ACCESS_IV);
        }

        @JavascriptInterface
        public void openAuth(String rawUrl) {
            mainHandler.post(() -> {
                String saved = stripTrailingSlash(prefs.getString(KEY_SERVER_URL, ""));
                if (rawUrl != null && rawUrl.contains("/oauth/login") && isValidHttpsUrl(saved)) {
                    startNativePkceAuth(saved);
                    return;
                }
                if (rawUrl != null && isValidHttpsUrl(rawUrl)) {
                    openCustomTab(Uri.parse(rawUrl));
                }
            });
        }

        @JavascriptInterface
        public void openServerDialog() {
            mainHandler.post(MainActivity.this::showServerDialog);
        }

        @JavascriptInterface
        public void clearSession() {
            mainHandler.post(() -> {
                clearStoredTokens();
                loadCurrentTarget();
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
