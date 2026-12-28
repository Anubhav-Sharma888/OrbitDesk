package com.orbitdesk.app;

import android.net.Uri;

import java.net.URI;
import java.util.Locale;

/**
 * Pure-Java URL normalization, HTTPS origin validation, and bundled local demo
 * asset checks shared by MainActivity, TokenVault, and ServerDialog.
 *
 * <p>Static constants and string-based methods avoid Android runtime classes so
 * JVM unit tests can exercise them without Robolectric.
 */
final class OrbitDeskOriginUtils {
    static final String LOCAL_DEMO_URL = "file:///android_asset/orbitdesk.html";
    static final String LOCAL_DEMO_PATH = "/android_asset/orbitdesk.html";

    private OrbitDeskOriginUtils() {}

    static String stripTrailingSlash(String raw) {
        String s = raw == null ? "" : raw.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    static boolean isValidHttpsUrl(String raw) {
        return !normalizeHttpsOrigin(raw).isEmpty();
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

    static boolean hasUserInfo(Uri uri) {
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

    static String normalizeHttpsOrigin(Uri uri) {
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme()) || hasUserInfo(uri)) return "";
        return formatHttpsOrigin(uri.getHost(), uri.getPort());
    }

    static String formatHttpsOrigin(String host, int port) {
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
}
