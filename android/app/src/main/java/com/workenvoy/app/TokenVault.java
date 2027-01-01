package com.workenvoy.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.security.InvalidAlgorithmParameterException;
import java.security.KeyStore;
import java.security.ProviderException;
import java.util.concurrent.atomic.AtomicLong;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Manages WorkEnvoy Android Keystore AES-256-GCM encrypted token storage,
 * volatile generation-guarded in-memory access token caching, and
 * SharedPreferences persistence for server configuration and PKCE state.
 */
final class TokenVault {
    static final String PREFS = "workenvoy_prefs";
    static final String KEY_SERVER_URL = "server_url";
    static final String KEY_SAVED_SERVERS = "saved_servers_json";
    static final String KEY_THEME_MODE = "theme_mode";
    static final String KEY_PKCE_VERIFIER = "pkce_verifier";
    static final String KEY_PKCE_STATE = "pkce_state";
    static final String KEY_PKCE_REDIRECT_URI = "pkce_redirect_uri";
    static final String KEY_ACCESS_ENC = "access_token_enc";
    static final String KEY_ACCESS_IV = "access_token_iv";
    static final String KEY_ACCESS_EXPIRES_AT = "access_token_expires_at";
    static final String KEY_REFRESH_ENC = "refresh_token_enc";
    static final String KEY_REFRESH_IV = "refresh_token_iv";

    static final String[] PKCE_STATE_KEYS = {
            KEY_PKCE_VERIFIER,
            KEY_PKCE_STATE,
            KEY_PKCE_REDIRECT_URI
    };

    static final String[] STORED_TOKEN_KEYS = {
            KEY_ACCESS_ENC,
            KEY_ACCESS_IV,
            KEY_ACCESS_EXPIRES_AT,
            KEY_REFRESH_ENC,
            KEY_REFRESH_IV,
            KEY_PKCE_VERIFIER,
            KEY_PKCE_STATE,
            KEY_PKCE_REDIRECT_URI
    };

    private static final String KEYSTORE_ALIAS = "workenvoy_token_key_v1";
    static final long DEFAULT_ACCESS_TTL_SECONDS = 3600L;
    static final long REFRESH_LEAD_MS = 5L * 60L * 1000L;

    private final SharedPreferences prefs;
    private final MemoryTokenCache memoryCache = new MemoryTokenCache();

    /**
     * Pure-Java immutable snapshot of a cached access token bound to a single HTTPS origin.
     */
    static final class CachedAccessToken {
        final String token;
        final long expiresAtMs;
        final String serverOrigin;

        CachedAccessToken(String token, long expiresAtMs, String serverOrigin) {
            this.token = token;
            this.expiresAtMs = expiresAtMs;
            this.serverOrigin = serverOrigin;
        }

        boolean isValidFor(String expectedOrigin, long nowMs) {
            return token != null
                    && !token.isEmpty()
                    && serverOrigin != null
                    && !serverOrigin.isEmpty()
                    && serverOrigin.equals(expectedOrigin)
                    && expiresAtMs > nowMs + REFRESH_LEAD_MS;
        }
    }

    /**
     * Pure-Java volatile in-memory cache guarded by a monotonic generation counter
     * so concurrent sign-out / clear / refresh operations cannot be clobbered by
     * an in-flight Keystore decryption from an older generation.
     */
    static final class MemoryTokenCache {
        private final Object writeLock = new Object();
        private final AtomicLong generation = new AtomicLong(0L);
        private volatile CachedAccessToken entry = null;

        long currentGeneration() {
            return generation.get();
        }

        void invalidate() {
            synchronized (writeLock) {
                generation.incrementAndGet();
                entry = null;
            }
        }

        void put(String accessToken, long expiresAtMs, String serverOrigin, long nowMs) {
            synchronized (writeLock) {
                generation.incrementAndGet();
                if (accessToken != null && !accessToken.isEmpty()
                        && serverOrigin != null && !serverOrigin.isEmpty()
                        && expiresAtMs > nowMs + REFRESH_LEAD_MS) {
                    entry = new CachedAccessToken(accessToken, expiresAtMs, serverOrigin);
                } else {
                    entry = null;
                }
            }
        }

        String getValid(String expectedOrigin, long nowMs) {
            if (expectedOrigin == null || expectedOrigin.isEmpty()) {
                invalidate();
                return null;
            }
            CachedAccessToken cached = entry;
            if (cached == null) {
                return null;
            }
            if (cached.isValidFor(expectedOrigin, nowMs)) {
                return cached.token;
            }
            synchronized (writeLock) {
                if (entry == cached) {
                    entry = null;
                }
            }
            return null;
        }

        boolean storeIfGenerationMatches(
                long genBefore,
                String expectedOrigin,
                String currentOrigin,
                String token,
                long expiresAtMs,
                long nowMs
        ) {
            if (token == null || token.isEmpty()
                    || expectedOrigin == null || expectedOrigin.isEmpty()
                    || expiresAtMs <= nowMs + REFRESH_LEAD_MS) {
                return false;
            }
            synchronized (writeLock) {
                if (generation.get() != genBefore) {
                    return false;
                }
                if (!expectedOrigin.equals(currentOrigin)) {
                    return false;
                }
                entry = new CachedAccessToken(token, expiresAtMs, expectedOrigin);
                return true;
            }
        }
    }

    TokenVault(Context context) {
        this.prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    // -------------------------------------------------------------------------
    // Server URL, saved servers JSON, theme mode, and PKCE state
    // -------------------------------------------------------------------------

    String getServerUrl() {
        return prefs.getString(KEY_SERVER_URL, "");
    }

    void setServerUrl(String url) {
        prefs.edit().putString(KEY_SERVER_URL, url).apply();
    }

    void clearServerUrl() {
        prefs.edit().remove(KEY_SERVER_URL).apply();
    }

    boolean containsSavedServersKey() {
        return prefs.contains(KEY_SAVED_SERVERS);
    }

    String getSavedServersJson() {
        return prefs.getString(KEY_SAVED_SERVERS, "");
    }

    void setSavedServersJson(String json) {
        prefs.edit().putString(KEY_SAVED_SERVERS, json).apply();
    }

    String getThemeMode() {
        return prefs.getString(KEY_THEME_MODE, "");
    }

    void setThemeMode(String mode) {
        prefs.edit().putString(KEY_THEME_MODE, mode).apply();
    }

    void savePkceState(String verifier, String state, String redirectUri) {
        prefs.edit()
                .putString(KEY_PKCE_VERIFIER, verifier)
                .putString(KEY_PKCE_STATE, state)
                .putString(KEY_PKCE_REDIRECT_URI, redirectUri != null ? redirectUri : "")
                .apply();
    }

    String getPkceVerifier() {
        return prefs.getString(KEY_PKCE_VERIFIER, "");
    }

    String getPkceState() {
        return prefs.getString(KEY_PKCE_STATE, "");
    }

    String getPkceRedirectUri() {
        return prefs.getString(KEY_PKCE_REDIRECT_URI, "");
    }

    void clearPkceState() {
        SharedPreferences.Editor editor = prefs.edit();
        for (String key : PKCE_STATE_KEYS) {
            editor.remove(key);
        }
        editor.apply();
    }

    // -------------------------------------------------------------------------
    // Encrypted access & refresh tokens + generation-guarded memory cache
    // -------------------------------------------------------------------------

    void saveTokens(String accessToken, String refreshToken, long expiresInSeconds, String serverOrigin) throws Exception {
        long ttlSec = expiresInSeconds > 0L ? expiresInSeconds : DEFAULT_ACCESS_TTL_SECONDS;
        long nowMs = System.currentTimeMillis();
        long expiresAtMs = nowMs + ttlSec * 1000L;
        saveEncryptedSecret(KEY_ACCESS_ENC, KEY_ACCESS_IV, accessToken);
        if (refreshToken != null && !refreshToken.isEmpty()) {
            saveEncryptedSecret(KEY_REFRESH_ENC, KEY_REFRESH_IV, refreshToken);
        }
        prefs.edit().putLong(KEY_ACCESS_EXPIRES_AT, expiresAtMs).apply();
        memoryCache.put(accessToken, expiresAtMs, serverOrigin, nowMs);
    }

    void invalidateCache() {
        memoryCache.invalidate();
    }

    String getAccessTokenCached(String expectedOrigin) {
        long nowMs = System.currentTimeMillis();
        String cached = memoryCache.getValid(expectedOrigin, nowMs);
        if (cached != null) {
            return cached;
        }
        if (expectedOrigin == null || expectedOrigin.isEmpty()) {
            return "";
        }
        long genBefore = memoryCache.currentGeneration();
        String decrypted = readEncryptedSecret(KEY_ACCESS_ENC, KEY_ACCESS_IV);
        long expiresAtMs = prefs.getLong(KEY_ACCESS_EXPIRES_AT, 0L);
        if (decrypted.isEmpty()) {
            return "";
        }
        long afterDecryptMs = System.currentTimeMillis();
        String currentOrigin = MainActivity.normalizeHttpsOrigin(prefs.getString(KEY_SERVER_URL, ""));
        memoryCache.storeIfGenerationMatches(
                genBefore, expectedOrigin, currentOrigin, decrypted, expiresAtMs, afterDecryptMs
        );
        return decrypted;
    }

    String readAccessToken() {
        return readEncryptedSecret(KEY_ACCESS_ENC, KEY_ACCESS_IV);
    }

    String readRefreshToken() {
        return readEncryptedSecret(KEY_REFRESH_ENC, KEY_REFRESH_IV);
    }

    boolean isAccessTokenFresh() {
        String enc = prefs.getString(KEY_ACCESS_ENC, "");
        String iv = prefs.getString(KEY_ACCESS_IV, "");
        if (enc.isEmpty() || iv.isEmpty()) return false;
        long expiresAt = prefs.getLong(KEY_ACCESS_EXPIRES_AT, 0L);
        return expiresAt > System.currentTimeMillis() + REFRESH_LEAD_MS;
    }

    boolean hasRefreshToken() {
        String refreshEnc = prefs.getString(KEY_REFRESH_ENC, "");
        String refreshIv = prefs.getString(KEY_REFRESH_IV, "");
        return !refreshEnc.isEmpty() && !refreshIv.isEmpty();
    }

    boolean needsProactiveRefresh(String serverUrl) {
        if (!MainActivity.isValidHttpsUrl(MainActivity.stripTrailingSlash(serverUrl))) return false;
        if (!hasRefreshToken()) return false;
        return !isAccessTokenFresh();
    }

    /**
     * Clears ONLY auth tokens & transient PKCE state.
     * Preserves KEY_SERVER_URL, KEY_SAVED_SERVERS, and KEY_THEME_MODE.
     */
    void clearStoredTokens() {
        invalidateCache();
        SharedPreferences.Editor editor = prefs.edit();
        for (String key : STORED_TOKEN_KEYS) {
            editor.remove(key);
        }
        editor.apply();
    }

    // -------------------------------------------------------------------------
    // Android Keystore AES-256-GCM encryption / decryption
    // -------------------------------------------------------------------------

    private SecretKey getOrCreateKeystoreKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        KeyStore.Entry entry = ks.getEntry(KEYSTORE_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                KeyGenParameterSpec hardenedSpec = new KeyGenParameterSpec.Builder(
                        KEYSTORE_ALIAS,
                        KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
                )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(256)
                        .setUnlockedDeviceRequired(true)
                        .build();
                kg.init(hardenedSpec);
                return kg.generateKey();
            } catch (InvalidAlgorithmParameterException | ProviderException fallbackTrigger) {
                // Devices without a lock screen or with restricted Keystore/StrongBox may reject
                // setUnlockedDeviceRequired(true) (incl. StrongBoxUnavailableException, a subclass
                // of ProviderException). Fall back cleanly so unlocked-no-PIN devices never crash.
            }
        }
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
}
