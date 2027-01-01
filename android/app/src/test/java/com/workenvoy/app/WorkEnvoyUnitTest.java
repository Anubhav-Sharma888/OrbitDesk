package com.workenvoy.app;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/**
 * Pure JUnit 4 unit tests for WorkEnvoy Android core security, URL normalization,
 * server list deduplication/validation, and CachedAccessToken generation guard logic.
 */
public class WorkEnvoyUnitTest {

    // -------------------------------------------------------------------------
    // URL origin normalization & trust checks
    // -------------------------------------------------------------------------

    @Test
    public void normalizeHttpsOrigin_normalizesValidUrls() {
        assertEquals("https://orbit.example.com",
                MainActivity.normalizeHttpsOrigin("https://ORBIT.EXAMPLE.COM/app?x=1#top"));
        assertEquals("https://orbit.example.com",
                MainActivity.normalizeHttpsOrigin("https://orbit.example.com:443/"));
        assertEquals("https://orbit.example.com:8443",
                MainActivity.normalizeHttpsOrigin("https://orbit.example.com:8443/workspace"));
        assertTrue(MainActivity.isValidHttpsUrl("https://orbit.example.com"));
    }

    @Test
    public void normalizeHttpsOrigin_rejectsUnsafeAndMalformedUrls() {
        assertEquals("", MainActivity.normalizeHttpsOrigin((String) null));
        assertEquals("", MainActivity.normalizeHttpsOrigin(""));
        assertEquals("", MainActivity.normalizeHttpsOrigin("http://orbit.example.com"));
        assertEquals("", MainActivity.normalizeHttpsOrigin("javascript:alert(1)"));
        assertEquals("", MainActivity.normalizeHttpsOrigin("https://"));
        assertEquals("", MainActivity.normalizeHttpsOrigin("https:///path"));
        assertEquals("", MainActivity.normalizeHttpsOrigin("https://user:pass@orbit.example.com"));
        assertEquals("", MainActivity.normalizeHttpsOrigin("https://orbit.example.com@evil.example"));
        assertEquals("", MainActivity.normalizeHttpsOrigin("https://@evil.example"));
        assertEquals("", MainActivity.normalizeHttpsOrigin("https://orbit.example.com\\@evil.example"));
        assertEquals("", MainActivity.normalizeHttpsOrigin("https://orbit.example.com:0"));
        assertEquals("", MainActivity.normalizeHttpsOrigin("https://orbit.example.com:65536"));
        assertEquals("", MainActivity.normalizeHttpsOrigin("https://evil host.example"));
        assertFalse(MainActivity.isValidHttpsUrl("http://orbit.example.com"));
    }

    @Test
    public void isExactLocalDemoUrl_allowsOnlyBundledAssetPath() {
        assertTrue(MainActivity.isExactLocalDemoUrl("file:///android_asset/workenvoy.html"));
        assertFalse(MainActivity.isExactLocalDemoUrl(null));
        assertFalse(MainActivity.isExactLocalDemoUrl(""));
        assertFalse(MainActivity.isExactLocalDemoUrl("file://evil.example/android_asset/workenvoy.html"));
        assertFalse(MainActivity.isExactLocalDemoUrl("file:///android_asset/other.html"));
        assertFalse(MainActivity.isExactLocalDemoUrl("file:///android_asset/../etc/passwd"));
        assertFalse(MainActivity.isExactLocalDemoUrl("https://example.com/android_asset/workenvoy.html"));
    }

    @Test
    public void stripTrailingSlash_trimsWhitespaceAndSlashes() {
        assertEquals("https://orbit.example.com", MainActivity.stripTrailingSlash("  https://orbit.example.com///  "));
        assertEquals("", MainActivity.stripTrailingSlash("///"));
        assertEquals("", MainActivity.stripTrailingSlash(null));
    }

    // -------------------------------------------------------------------------
    // sanitizeLoginHint
    // -------------------------------------------------------------------------

    @Test
    public void sanitizeLoginHint_acceptsValidEmailsAndRejectsJunk() {
        assertEquals("alex@example.com", MainActivity.sanitizeLoginHint("  alex@example.com  "));
        assertEquals("a.b+tag@sub.domain.co", MainActivity.sanitizeLoginHint("a.b+tag@sub.domain.co"));
        assertNull(MainActivity.sanitizeLoginHint(null));
        assertNull(MainActivity.sanitizeLoginHint(""));
        assertNull(MainActivity.sanitizeLoginHint("   "));
        assertNull(MainActivity.sanitizeLoginHint("not-an-email"));
        assertNull(MainActivity.sanitizeLoginHint("alex@localhost"));
        assertNull(MainActivity.sanitizeLoginHint("alex smith@example.com"));
        assertNull(MainActivity.sanitizeLoginHint("a@b@c.com"));

        StringBuilder tooLong = new StringBuilder();
        for (int i = 0; i < 195; i++) tooLong.append('a');
        tooLong.append("@b.com");
        assertNull(MainActivity.sanitizeLoginHint(tooLong.toString()));
    }

    // -------------------------------------------------------------------------
    // Server list parsing, deduplication, upsert, removal & validation
    // -------------------------------------------------------------------------

    @Test
    public void deduplicateAndSortServers_filtersInvalidDedupesSortsAndCaps() {
        List<ServerDialog.SavedServer> input = Arrays.asList(
                new ServerDialog.SavedServer("Old", "https://a.example.com", 100L),
                new ServerDialog.SavedServer("HTTP Bad", "http://insecure.example.com", 999L),
                new ServerDialog.SavedServer("Cred Bad", "https://u:p@cred.example.com", 999L),
                new ServerDialog.SavedServer("", "https://www.b.example.com/", 300L),
                new ServerDialog.SavedServer("Dup A", "https://A.EXAMPLE.COM:443///", 500L),
                new ServerDialog.SavedServer("Mid", "https://c.example.com/team", 200L)
        );

        List<ServerDialog.SavedServer> result = ServerDialog.deduplicateAndSortServers(input, 10);
        assertEquals(3, result.size());
        assertEquals("b.example.com", result.get(0).label);
        assertEquals("https://www.b.example.com", result.get(0).url);
        assertEquals("Mid", result.get(1).label);
        assertEquals("Old", result.get(2).label);
        assertEquals("https://a.example.com", result.get(2).url);

        List<ServerDialog.SavedServer> capped = ServerDialog.deduplicateAndSortServers(input, 2);
        assertEquals(2, capped.size());
    }

    @Test
    public void upsertAndRemoveServerEntry_preservesLabelMovesToTopAndRemovesVariants() {
        List<ServerDialog.SavedServer> start = Arrays.asList(
                new ServerDialog.SavedServer("Home", "https://home.example.com", 10L),
                new ServerDialog.SavedServer("Work", "https://work.example.com/app", 20L)
        );

        // Re-adding Work without label preserves existing label and moves to index 0
        List<ServerDialog.SavedServer> updated = ServerDialog.upsertServerEntry(
                start, "   ", "https://WORK.EXAMPLE.COM:443/app/", 50L, 10
        );
        assertEquals(2, updated.size());
        assertEquals("Work", updated.get(0).label);
        assertEquals(50L, updated.get(0).lastUsed);
        assertEquals("Home", updated.get(1).label);

        // Removing via normalized variant removes entry cleanly
        List<ServerDialog.SavedServer> removed = ServerDialog.removeServerEntry(
                updated, "https://work.example.com/app/"
        );
        assertEquals(1, removed.size());
        assertEquals("Home", removed.get(0).label);

        // Invalid URL is ignored by upsert
        List<ServerDialog.SavedServer> ignored = ServerDialog.upsertServerEntry(
                removed, "Bad", "http://bad.example.com", 99L, 10
        );
        assertEquals(1, ignored.size());

        // Capping on upsert drops oldest tail entries
        List<ServerDialog.SavedServer> capped = ServerDialog.upsertServerEntry(
                Collections.singletonList(new ServerDialog.SavedServer("Old", "https://old.example.com", 1L)),
                "New",
                "https://new.example.com",
                2L,
                1
        );
        assertEquals(1, capped.size());
        assertEquals("New", capped.get(0).label);
    }

    @Test
    public void validateServerUrlError_andFormattingHelpers() {
        assertNull(ServerDialog.validateServerUrlError("https://orbit.example.com"));
        assertNull(ServerDialog.validateServerUrlError("https://orbit.example.com:8443/desk"));
        assertNotNull(ServerDialog.validateServerUrlError(""));
        assertNotNull(ServerDialog.validateServerUrlError("http://orbit.example.com"));
        assertNotNull(ServerDialog.validateServerUrlError("ftp://orbit.example.com"));
        assertNotNull(ServerDialog.validateServerUrlError("https://user:pass@orbit.example.com"));
        assertNotNull(ServerDialog.validateServerUrlError("https://orbit.example.com@evil.example"));
        assertNotNull(ServerDialog.validateServerUrlError("https://bad host.example"));

        assertTrue(ServerDialog.sameServerUrl("https://A.example.com:443/x/", "https://a.example.com/x"));
        assertFalse(ServerDialog.sameServerUrl("https://a.example.com/x", "https://a.example.com/y"));
        assertFalse(ServerDialog.sameServerUrl("https://a.example.com:8443", "https://a.example.com"));
        assertEquals("orbit.example.com", ServerDialog.deriveDefaultServerLabel("https://WWW.Orbit.Example.com/app"));
        assertEquals("orbit.example.com:8443/app", ServerDialog.formatHostSummary("https://Orbit.Example.com:8443/app/"));
        assertEquals("orbit.example.com", ServerDialog.formatHostSummary("https://orbit.example.com:443/"));
    }

    // -------------------------------------------------------------------------
    // CachedAccessToken & MemoryTokenCache expiry / generation invalidation
    // -------------------------------------------------------------------------

    @Test
    public void cachedAccessToken_checksOriginAndRefreshLeadWindow() {
        long now = 1_000_000L;
        long lead = TokenVault.REFRESH_LEAD_MS;
        TokenVault.CachedAccessToken valid = new TokenVault.CachedAccessToken(
                "tok-1", now + lead + 1L, "https://orbit.example.com"
        );
        assertTrue(valid.isValidFor("https://orbit.example.com", now));
        assertFalse(valid.isValidFor("https://other.example.com", now));
        assertFalse(valid.isValidFor("https://orbit.example.com", now + 1L)); // exact boundary

        TokenVault.CachedAccessToken empty = new TokenVault.CachedAccessToken("", now + lead + 60_000L, "https://orbit.example.com");
        assertFalse(empty.isValidFor("https://orbit.example.com", now));
        TokenVault.CachedAccessToken nullOrigin = new TokenVault.CachedAccessToken("tok-1", now + lead + 60_000L, null);
        assertFalse(nullOrigin.isValidFor("https://orbit.example.com", now));
    }

    @Test
    public void memoryTokenCache_guardsAgainstGenerationAndOriginRaces() {
        long now = 2_000_000L;
        long freshExpiry = now + TokenVault.REFRESH_LEAD_MS + 60_000L;
        TokenVault.MemoryTokenCache cache = new TokenVault.MemoryTokenCache();

        long gen0 = cache.currentGeneration();
        assertTrue(cache.storeIfGenerationMatches(
                gen0, "https://a.example.com", "https://a.example.com", "tok-a", freshExpiry, now
        ));
        assertEquals("tok-a", cache.getValid("https://a.example.com", now));

        // Origin mismatch clears cached entry and returns null
        assertNull(cache.getValid("https://b.example.com", now));
        assertNull(cache.getValid("https://a.example.com", now));

        // Simulate concurrent decrypt finishing after invalidate() bumped generation
        long genBeforeDecrypt = cache.currentGeneration();
        cache.invalidate();
        assertFalse(cache.storeIfGenerationMatches(
                genBeforeDecrypt, "https://a.example.com", "https://a.example.com", "stale-tok", freshExpiry, now
        ));
        assertNull(cache.getValid("https://a.example.com", now));

        // Simulate server switch mid-decrypt (currentOrigin != expectedOrigin)
        long genSwitch = cache.currentGeneration();
        assertFalse(cache.storeIfGenerationMatches(
                genSwitch, "https://a.example.com", "https://b.example.com", "wrong-origin-tok", freshExpiry, now
        ));

        // Expired token inside refresh lead window is rejected
        cache.put("expiring-tok", now + TokenVault.REFRESH_LEAD_MS, "https://a.example.com", now);
        assertNull(cache.getValid("https://a.example.com", now));

        // Empty origin invalidates cache
        cache.put("valid-tok", freshExpiry, "https://a.example.com", now);
        assertEquals("valid-tok", cache.getValid("https://a.example.com", now));
        assertNull(cache.getValid("", now));
        assertNull(cache.getValid("https://a.example.com", now));
    }

    @Test
    public void constantTimeEquals_matchesExactStringsOnly() {
        assertTrue(MainActivity.constantTimeEquals("abc123", "abc123"));
        assertFalse(MainActivity.constantTimeEquals("abc123", "abc124"));
        assertFalse(MainActivity.constantTimeEquals("abc", "abcd"));
    }

    @Test
    public void androidAppLinks_resolvesAndValidatesVerifiedCallbackOnlyForConfiguredHost() {
        String host = "workenvoy-edge.example.workers.dev";
        assertEquals(
                "https://workenvoy-edge.example.workers.dev/oauth/android-callback",
                MainActivity.resolveOAuthRedirectUri("https://WORKENVOY-EDGE.EXAMPLE.WORKERS.DEV/", host)
        );
        // Falls back to custom scheme when server host differs or App Link host is unconfigured
        assertEquals(
                MainActivity.OAUTH_REDIRECT_URI,
                MainActivity.resolveOAuthRedirectUri("https://other.example.workers.dev", host)
        );
        assertEquals(
                MainActivity.OAUTH_REDIRECT_URI,
                MainActivity.resolveOAuthRedirectUri("https://workenvoy-edge.example.workers.dev", "")
        );
        assertEquals(
                MainActivity.OAUTH_REDIRECT_URI,
                MainActivity.resolveOAuthRedirectUri("https://app-links-unconfigured.invalid", "app-links-unconfigured.invalid")
        );

        // Callback URL matching accepts custom scheme and exact verified HTTPS callback only
        assertTrue(MainActivity.isAuthCallbackUrl("workenvoy://auth?code=abc&state=xyz", host));
        assertTrue(MainActivity.isAuthCallbackUrl("https://workenvoy-edge.example.workers.dev/oauth/android-callback?code=abc&state=xyz", host));
        assertFalse(MainActivity.isAuthCallbackUrl("http://workenvoy-edge.example.workers.dev/oauth/android-callback?code=abc", host));
        assertFalse(MainActivity.isAuthCallbackUrl("https://evil.example/oauth/android-callback?code=abc", host));
        assertFalse(MainActivity.isAuthCallbackUrl("https://workenvoy-edge.example.workers.dev/oauth/other?code=abc", host));
        assertFalse(MainActivity.isAuthCallbackUrl("https://workenvoy-edge.example.workers.dev/oauth/android-callback?code=abc", ""));
        assertFalse(MainActivity.isAuthCallbackUrl("https://user:pass@workenvoy-edge.example.workers.dev/oauth/android-callback?code=abc", host));
    }

    // -------------------------------------------------------------------------
    // TokenVault cleared key sets
    // -------------------------------------------------------------------------

    @Test
    public void tokenVault_clearKeysIncludePkceRedirectAndPreserveAppSettings() {
        List<String> pkceKeys = Arrays.asList(TokenVault.PKCE_STATE_KEYS);
        List<String> clearKeys = Arrays.asList(TokenVault.STORED_TOKEN_KEYS);

        assertTrue(pkceKeys.contains(TokenVault.KEY_PKCE_VERIFIER));
        assertTrue(pkceKeys.contains(TokenVault.KEY_PKCE_STATE));
        assertTrue(pkceKeys.contains(TokenVault.KEY_PKCE_REDIRECT_URI));

        assertTrue(clearKeys.containsAll(pkceKeys));
        assertTrue(clearKeys.contains(TokenVault.KEY_ACCESS_ENC));
        assertTrue(clearKeys.contains(TokenVault.KEY_ACCESS_IV));
        assertTrue(clearKeys.contains(TokenVault.KEY_ACCESS_EXPIRES_AT));
        assertTrue(clearKeys.contains(TokenVault.KEY_REFRESH_ENC));
        assertTrue(clearKeys.contains(TokenVault.KEY_REFRESH_IV));

        // Server selection and theme preference must survive sign-out / token clear
        assertFalse(clearKeys.contains(TokenVault.KEY_SERVER_URL));
        assertFalse(clearKeys.contains(TokenVault.KEY_SAVED_SERVERS));
        assertFalse(clearKeys.contains(TokenVault.KEY_THEME_MODE));
    }
}
