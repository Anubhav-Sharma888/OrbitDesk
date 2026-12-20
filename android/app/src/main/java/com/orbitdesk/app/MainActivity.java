package com.orbitdesk.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.ViewGroup;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;

/**
 * OrbitDesk Android WebView wrapper.
 * - Launches the bundled Stitch Luminous Command Center mobile workspace offline (sample mode).
 * - Lets the owner connect to a live HTTPS OrbitDesk server (Cloudflare Workers or Apps Script).
 * - Never stores OAuth tokens or API keys; enforces HTTPS for all remote servers.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "orbitdesk_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String LOCAL_DEMO_URL = "file:///android_asset/orbitdesk.html";

    private WebView webView;
    private SharedPreferences prefs;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#F7F9FF"));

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

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                if ("file".equalsIgnoreCase(scheme)) {
                    return false;
                }
                if (!"https".equalsIgnoreCase(scheme)) {
                    return true;
                }
                String saved = prefs.getString(KEY_SERVER_URL, "");
                if (!saved.isEmpty()) {
                    Uri savedUri = Uri.parse(saved);
                    if (uri.getHost() != null && uri.getHost().equalsIgnoreCase(savedUri.getHost())) {
                        return false;
                    }
                }
                // External links (Google OAuth consent, Docs, Drive, Classroom) open in the system browser.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                    Toast.makeText(MainActivity.this, "No browser available to open link.", Toast.LENGTH_SHORT).show();
                }
                return true;
            }
        });

        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        // Subtle pill button to connect a live HTTPS OrbitDesk server or return to offline demo.
        TextView menuBtn = new TextView(this);
        menuBtn.setText("Server");
        menuBtn.setTextColor(Color.WHITE);
        menuBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        menuBtn.setGravity(Gravity.CENTER);
        int padH = dp(10);
        int padV = dp(5);
        menuBtn.setPadding(padH, padV, padH, padV);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#CC006194"));
        bg.setCornerRadius(dp(99));
        menuBtn.setBackground(bg);
        menuBtn.setElevation(dp(6));
        menuBtn.setOnClickListener(v -> showServerDialog());

        FrameLayout.LayoutParams btnParams = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        btnParams.gravity = Gravity.BOTTOM | Gravity.END;
        btnParams.setMargins(0, 0, dp(14), dp(94));
        root.addView(menuBtn, btnParams);

        setContentView(root);
        loadCurrentTarget();
    }

    private void loadCurrentTarget() {
        String saved = prefs.getString(KEY_SERVER_URL, "");
        if (isValidHttpsUrl(saved)) {
            webView.loadUrl(saved);
        } else {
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
                .setMessage("Enter your HTTPS Cloudflare Workers or Apps Script Web App URL. Leave empty or tap Offline Demo to preview locally.")
                .setView(input)
                .setPositiveButton("Connect", (d, w) -> {
                    String candidate = input.getText() != null ? input.getText().toString().trim() : "";
                    if (candidate.isEmpty()) {
                        prefs.edit().remove(KEY_SERVER_URL).apply();
                        loadCurrentTarget();
                        return;
                    }
                    if (!isValidHttpsUrl(candidate)) {
                        Toast.makeText(this, "Only valid https:// URLs are allowed.", Toast.LENGTH_LONG).show();
                        return;
                    }
                    prefs.edit().putString(KEY_SERVER_URL, candidate).apply();
                    loadCurrentTarget();
                })
                .setNeutralButton("Offline Demo", (d, w) -> {
                    prefs.edit().remove(KEY_SERVER_URL).apply();
                    loadCurrentTarget();
                })
                .setNegativeButton("Cancel", null)
                .show();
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

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
