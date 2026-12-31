package com.orbitdesk.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.CookieManager;
import android.widget.Toast;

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

/**
 * Handles WorkEnvoy OAuth 2.1 + PKCE (S256) authorization flows, single-flight
 * 30-day silent refresh token exchange, best-effort revocation, origin cookie
 * cleanup, and Custom Tabs / external browser handoffs.
 */
final class OAuthPkceHelper {
    private static final String OAUTH_CLIENT_ID = "orbitdesk-android";
    static final String OAUTH_REDIRECT_URI = "orbitdesk://auth";
    static final String OAUTH_APP_LINK_PATH = "/oauth/android-callback";
    private static final String OAUTH_SCOPES = "orbitdesk:read orbitdesk:write orbitdesk:sync";

    private static final int TOKEN_HTTP_CONNECT_TIMEOUT_MS = 8000;
    private static final int TOKEN_HTTP_READ_TIMEOUT_MS = 10000;

    private final TokenVault tokenVault;
    private final ExecutorService executor;
    private final Handler mainHandler;
    private final Object refreshLock;
    private final SecureRandom secureRandom = new SecureRandom();
    private volatile boolean authCallbackInProgress = false;

    OAuthPkceHelper(
            TokenVault tokenVault,
            ExecutorService executor,
            Handler mainHandler,
            Object refreshLock
    ) {
        this.tokenVault = tokenVault;
        this.executor = executor;
        this.mainHandler = mainHandler;
        this.refreshLock = refreshLock;
    }

    boolean isAuthCallbackInProgress() {
        return authCallbackInProgress;
    }

    // -------------------------------------------------------------------------
    // Pure-Java OAuth validation helpers (unit-testable on JVM)
    // -------------------------------------------------------------------------

    static String sanitizeLoginHint(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > 200) return null;
        if (!trimmed.matches("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$")) return null;
        return trimmed;
    }

    static String resolveOAuthRedirectUri(String serverBaseUrl, String configuredAppLinkHost) {
        if (configuredAppLinkHost != null) {
            String expectedHost = configuredAppLinkHost.trim().toLowerCase(Locale.ROOT);
            if (!expectedHost.isEmpty() && !expectedHost.endsWith(".invalid")) {
                String normalizedOrigin = OrbitDeskOriginUtils.normalizeHttpsOrigin(serverBaseUrl);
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

    static boolean constantTimeEquals(String a, String b) {
        byte[] ab = a.getBytes(StandardCharsets.UTF_8);
        byte[] bb = b.getBytes(StandardCharsets.UTF_8);
        if (ab.length != bb.length) return false;
        int diff = 0;
        for (int i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
        return diff == 0;
    }

    // -------------------------------------------------------------------------
    // App Link lookup & PKCE authorization flow
    // -------------------------------------------------------------------------

    static String getConfiguredAppLinkHost(Context context) {
        try {
            int resId = context.getResources().getIdentifier(
                    "orbitdesk_app_link_host", "string", context.getPackageName());
            if (resId == 0) return "";
            String host = context.getString(resId);
            return host != null ? host.trim().toLowerCase(Locale.ROOT) : "";
        } catch (Exception ignored) {
            return "";
        }
    }

    static boolean isAuthCallbackUri(Context context, Uri uri) {
        return uri != null && isAuthCallbackUrl(uri.toString(), getConfiguredAppLinkHost(context));
    }

    void startNativePkceAuth(Activity activity, String serverBaseUrl, String loginHint, boolean isDarkMode) {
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

            String redirectUri = resolveOAuthRedirectUri(serverBaseUrl, getConfiguredAppLinkHost(activity));
            tokenVault.savePkceState(verifier, state, redirectUri);

            Uri.Builder authUriBuilder = Uri.parse(
                            OrbitDeskOriginUtils.stripTrailingSlash(serverBaseUrl) + "/oauth/authorize")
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
            openCustomTab(activity, authUriBuilder.build(), isDarkMode);
        } catch (Exception e) {
            Toast.makeText(activity, "Could not start Google sign-in.", Toast.LENGTH_LONG).show();
        }
    }

    void handleAuthCallback(Activity activity, Uri uri, Runnable onReloadTarget) {
        String error = uri.getQueryParameter("error");
        if (error != null && !error.isEmpty()) {
            tokenVault.clearPkceState();
            Toast.makeText(activity, "Sign-in cancelled or denied.", Toast.LENGTH_LONG).show();
            onReloadTarget.run();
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
        String server = OrbitDeskOriginUtils.stripTrailingSlash(tokenVault.getServerUrl());

        tokenVault.clearPkceState();

        if (code == null || code.isEmpty() || returnedState == null || savedState.isEmpty()
                || !constantTimeEquals(returnedState, savedState) || verifier.isEmpty()
                || !OrbitDeskOriginUtils.isValidHttpsUrl(server)) {
            Toast.makeText(activity, "Invalid or expired sign-in state. Please try again.", Toast.LENGTH_LONG).show();
            onReloadTarget.run();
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
                    tokenVault.saveTokens(
                            accessToken, refreshToken, expiresInSec,
                            OrbitDeskOriginUtils.normalizeHttpsOrigin(server));
                }
                ServerDialog.upsertSavedServer(tokenVault, null, server);
                mainHandler.post(() -> {
                    authCallbackInProgress = false;
                    if (!activity.isFinishing() && !activity.isDestroyed()) {
                        Toast.makeText(activity, "Signed in to WorkEnvoy.", Toast.LENGTH_SHORT).show();
                        onReloadTarget.run();
                    }
                });
            } catch (Exception e) {
                mainHandler.post(() -> {
                    authCallbackInProgress = false;
                    if (!activity.isFinishing() && !activity.isDestroyed()) {
                        Toast.makeText(activity, "Could not complete sign-in. Try again.", Toast.LENGTH_LONG).show();
                        onReloadTarget.run();
                    }
                });
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    // -------------------------------------------------------------------------
    // Single-flight silent refresh & token revocation
    // -------------------------------------------------------------------------

    void triggerProactiveRefreshIfNeeded() {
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
    String refreshAccessTokenBlocking() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return "";
        }
        String initialOrigin = OrbitDeskOriginUtils.normalizeHttpsOrigin(tokenVault.getServerUrl());
        String preLockAccess = tokenVault.getAccessTokenCached(initialOrigin);
        synchronized (refreshLock) {
            String server = OrbitDeskOriginUtils.stripTrailingSlash(tokenVault.getServerUrl());
            String origin = OrbitDeskOriginUtils.normalizeHttpsOrigin(server);
            // Single-flight coalescing: if another thread already refreshed while we waited, reuse the fresh token.
            String currentAccess = tokenVault.getAccessTokenCached(origin);
            if (!currentAccess.isEmpty()
                    && !currentAccess.equals(preLockAccess)
                    && tokenVault.isAccessTokenFresh()) {
                return currentAccess;
            }

            String refreshToken = tokenVault.readRefreshToken();
            if (refreshToken.isEmpty() || !OrbitDeskOriginUtils.isValidHttpsUrl(server)) {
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

    void revokeTokenBestEffort(String server, String token, String tokenTypeHint) {
        if (token == null || token.isEmpty() || !OrbitDeskOriginUtils.isValidHttpsUrl(server)) return;
        HttpURLConnection conn = null;
        try {
            String body = "token=" + URLEncoder.encode(token, "UTF-8")
                    + "&token_type_hint=" + URLEncoder.encode(tokenTypeHint, "UTF-8")
                    + "&client_id=" + URLEncoder.encode(OAUTH_CLIENT_ID, "UTF-8");
            conn = openHttpsPost(OrbitDeskOriginUtils.stripTrailingSlash(server) + "/oauth/revoke", body);
            conn.getResponseCode();
        } catch (Exception ignored) {
            // Best-effort revocation only
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    // -------------------------------------------------------------------------
    // Cookies, Custom Tabs, external browser, and HTTP helpers
    // -------------------------------------------------------------------------

    static void clearCookiesForOrigin(String serverUrl) {
        String origin = OrbitDeskOriginUtils.normalizeHttpsOrigin(serverUrl);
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

    static void openCustomTab(Activity activity, Uri uri, boolean darkMode) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            Bundle extras = new Bundle();
            extras.putBinder("android.support.customtabs.extra.SESSION", null);
            intent.putExtras(extras);
            intent.putExtra("android.support.customtabs.extra.TOOLBAR_COLOR",
                    darkMode ? ServerDialog.COLOR_DARK_BG : ServerDialog.COLOR_LIGHT_BG);
            activity.startActivity(intent);
        } catch (Exception e) {
            openExternalBrowser(activity, uri);
        }
    }

    static void openExternalBrowser(Activity activity, Uri uri) {
        try {
            activity.startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception ignored) {
            Toast.makeText(activity, "No browser available to open link.", Toast.LENGTH_SHORT).show();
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

    private static String base64UrlNoPad(byte[] data) {
        return Base64.encodeToString(data, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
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
}
