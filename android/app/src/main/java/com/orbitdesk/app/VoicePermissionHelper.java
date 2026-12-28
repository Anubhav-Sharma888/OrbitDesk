package com.orbitdesk.app;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.webkit.PermissionRequest;

/**
 * Manages origin-scoped WebView microphone permission requests and Android
 * runtime {@link Manifest.permission#RECORD_AUDIO} handoffs.
 */
final class VoicePermissionHelper {
    static final int REQ_AUDIO_PERMISSION = 1001;

    interface Host {
        boolean isTrustedServerOrigin();
        boolean hasActiveWebView();
        String expectedServerOrigin();
        String lastCommittedOrigin();
    }

    private PermissionRequest pendingAudioPermissionRequest;

    void onPermissionRequest(Activity activity, PermissionRequest request, Host host) {
        if (request == null) return;
        if (activity.isFinishing() || activity.isDestroyed() || !host.isTrustedServerOrigin()) {
            request.deny();
            return;
        }
        String requestOrigin = OrbitDeskOriginUtils.normalizeHttpsOrigin(request.getOrigin());
        String expectedOrigin = host.expectedServerOrigin();
        if (requestOrigin.isEmpty() || !requestOrigin.equals(expectedOrigin)
                || !requestOrigin.equals(host.lastCommittedOrigin())) {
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
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[]{ PermissionRequest.RESOURCE_AUDIO_CAPTURE });
        } else {
            clearPending();
            pendingAudioPermissionRequest = request;
            activity.requestPermissions(new String[]{ Manifest.permission.RECORD_AUDIO }, REQ_AUDIO_PERMISSION);
        }
    }

    void onPermissionRequestCanceled(PermissionRequest request) {
        if (request != null && request == pendingAudioPermissionRequest) {
            pendingAudioPermissionRequest = null;
        }
    }

    void onRequestPermissionsResult(
            Activity activity,
            int requestCode,
            String[] permissions,
            int[] grantResults,
            Host host
    ) {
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

        if (!granted || activity.isFinishing() || activity.isDestroyed()
                || !host.hasActiveWebView() || !host.isTrustedServerOrigin()) {
            denyQuietly(pending);
            return;
        }
        String requestOrigin = OrbitDeskOriginUtils.normalizeHttpsOrigin(pending.getOrigin());
        String expectedOrigin = host.expectedServerOrigin();
        if (requestOrigin.isEmpty() || !requestOrigin.equals(expectedOrigin)
                || !requestOrigin.equals(host.lastCommittedOrigin())) {
            denyQuietly(pending);
            return;
        }
        pending.grant(new String[]{ PermissionRequest.RESOURCE_AUDIO_CAPTURE });
    }

    void clearPending() {
        PermissionRequest stale = pendingAudioPermissionRequest;
        pendingAudioPermissionRequest = null;
        if (stale != null) {
            denyQuietly(stale);
        }
    }

    private static void denyQuietly(PermissionRequest request) {
        try {
            request.deny();
        } catch (Exception ignored) {
            // Request may already be closed by WebView
        }
    }
}
