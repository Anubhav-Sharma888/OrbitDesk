package com.orbitdesk.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URI;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Haven v3.0 Saved Servers picker dialog and pure-Java server list management helpers.
 * Supports up to 10 HTTPS servers, inline validation, TextWatcher-gated Add & Connect,
 * secondary Offline Demo action, active server pill, and one-tap deletion.
 */
final class ServerDialog {
    static final int MAX_SAVED_SERVERS = 10;

    // Haven v3.0 palette (Morning Mist / Deep Fjord) — hex literals keep <clinit> pure Java for JVM tests
    static final int COLOR_LIGHT_BG = 0xFFF3F6F5;
    static final int COLOR_LIGHT_INK = 0xFF142624;
    static final int COLOR_LIGHT_MUTED = 0xFF4C6360;
    static final int COLOR_LIGHT_SURFACE = 0xFFFFFFFF;
    static final int COLOR_LIGHT_LINE = 0xFFDCE5E2;
    static final int COLOR_LIGHT_ACTIVE_BG = 0xFFE6F2F0;
    static final int COLOR_LIGHT_MUTED_BG = 0xFFE7EFEC;
    static final int COLOR_DARK_BG = 0xFF0F1616;
    static final int COLOR_DARK_INK = 0xFFE8F1EF;
    static final int COLOR_DARK_MUTED = 0xFF9BB2AE;
    static final int COLOR_DARK_SURFACE = 0xFF172121;
    static final int COLOR_DARK_LINE = 0xFF263534;
    static final int COLOR_DARK_ACTIVE_BG = 0xFF1C2F2E;
    static final int COLOR_DARK_MUTED_BG = 0xFF1E2B2A;
    static final int COLOR_ACCENT = 0xFF1A6F67;
    static final int COLOR_ACCENT_DARK = 0xFF56BBAE;
    static final int COLOR_ERROR_DARK = 0xFFF0939A;

    interface Callbacks {
        boolean isDarkMode();
        void onConnectServer(String label, String url);
        void onSelectOfflineDemo();
    }

    static final class SavedServer {
        final String label;
        final String url;
        final long lastUsed;

        SavedServer(String label, String url, long lastUsed) {
            this.label = label;
            this.url = url;
            this.lastUsed = lastUsed;
        }
    }

    private ServerDialog() {}

    // -------------------------------------------------------------------------
    // Saved Servers persistence (JSON array in TokenVault, max 10 entries)
    // -------------------------------------------------------------------------

    static List<SavedServer> loadSavedServers(TokenVault vault) {
        List<SavedServer> parsed = new ArrayList<>();
        boolean hasSavedKey = vault.containsSavedServersKey();
        String raw = vault.getSavedServersJson();
        if (!raw.isEmpty()) {
            try {
                JSONArray arr = new JSONArray(raw);
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject obj = arr.optJSONObject(i);
                    if (obj == null) continue;
                    String url = MainActivity.stripTrailingSlash(obj.optString("url", ""));
                    String label = obj.optString("label", "");
                    long lastUsed = obj.optLong("lastUsed", 0L);
                    parsed.add(new SavedServer(label, url, lastUsed));
                }
            } catch (Exception ignored) {
                // Fall back to empty / migrated list on corrupt JSON
            }
        }

        List<SavedServer> list = deduplicateAndSortServers(parsed, Integer.MAX_VALUE);

        // Auto-migrate existing KEY_SERVER_URL on first read so upgrading users see their server immediately.
        if (!hasSavedKey) {
            String currentUrl = MainActivity.stripTrailingSlash(vault.getServerUrl());
            if (MainActivity.isValidHttpsUrl(currentUrl) && !containsServerUrl(list, currentUrl)) {
                list.add(new SavedServer(
                        deriveDefaultServerLabel(currentUrl),
                        currentUrl,
                        System.currentTimeMillis()
                ));
            }
            list = deduplicateAndSortServers(list, MAX_SAVED_SERVERS);
            saveSavedServers(vault, list);
            return list;
        }

        if (list.size() > MAX_SAVED_SERVERS) {
            list = new ArrayList<>(list.subList(0, MAX_SAVED_SERVERS));
            saveSavedServers(vault, list);
        }
        return list;
    }

    static void saveSavedServers(TokenVault vault, List<SavedServer> list) {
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
        vault.setSavedServersJson(arr.toString());
    }

    static void upsertSavedServer(TokenVault vault, String label, String rawUrl) {
        String url = MainActivity.stripTrailingSlash(rawUrl);
        if (!MainActivity.isValidHttpsUrl(url)) return;
        List<SavedServer> updated = upsertServerEntry(
                loadSavedServers(vault), label, url, System.currentTimeMillis(), MAX_SAVED_SERVERS
        );
        saveSavedServers(vault, updated);
    }

    static void removeSavedServer(TokenVault vault, String rawUrl) {
        List<SavedServer> current = loadSavedServers(vault);
        List<SavedServer> updated = removeServerEntry(current, rawUrl);
        if (updated.size() != current.size()) {
            saveSavedServers(vault, updated);
        }
    }

    // -------------------------------------------------------------------------
    // Pure-Java server list helpers (directly unit-testable on JVM)
    // -------------------------------------------------------------------------

    static List<SavedServer> deduplicateAndSortServers(List<SavedServer> raw, int maxCount) {
        List<SavedServer> result = new ArrayList<>();
        if (raw != null) {
            for (SavedServer item : raw) {
                if (item == null) continue;
                String url = MainActivity.stripTrailingSlash(item.url);
                if (!MainActivity.isValidHttpsUrl(url)) continue;
                if (containsServerUrl(result, url)) continue;
                String label = item.label != null ? item.label.trim() : "";
                if (label.isEmpty()) label = deriveDefaultServerLabel(url);
                result.add(new SavedServer(label, url, item.lastUsed));
            }
        }
        Collections.sort(result, (a, b) -> Long.compare(b.lastUsed, a.lastUsed));
        if (maxCount >= 0 && result.size() > maxCount) {
            return new ArrayList<>(result.subList(0, maxCount));
        }
        return result;
    }

    static List<SavedServer> upsertServerEntry(
            List<SavedServer> current,
            String label,
            String rawUrl,
            long nowMs,
            int maxCount
    ) {
        String url = MainActivity.stripTrailingSlash(rawUrl);
        List<SavedServer> list = new ArrayList<>(current != null ? current : Collections.emptyList());
        if (!MainActivity.isValidHttpsUrl(url)) {
            return list;
        }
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
        list.add(0, new SavedServer(resolvedLabel, url, nowMs));
        if (maxCount >= 0 && list.size() > maxCount) {
            return new ArrayList<>(list.subList(0, maxCount));
        }
        return list;
    }

    static List<SavedServer> removeServerEntry(List<SavedServer> current, String rawUrl) {
        List<SavedServer> result = new ArrayList<>();
        if (current == null) return result;
        String url = MainActivity.stripTrailingSlash(rawUrl);
        for (SavedServer item : current) {
            if (!sameServerUrl(item.url, url)) {
                result.add(item);
            }
        }
        return result;
    }

    static boolean containsServerUrl(List<SavedServer> list, String url) {
        for (SavedServer item : list) {
            if (sameServerUrl(item.url, url)) return true;
        }
        return false;
    }

    static boolean sameServerUrl(String a, String b) {
        String na = normalizeServerComparable(a);
        String nb = normalizeServerComparable(b);
        return !na.isEmpty() && na.equals(nb);
    }

    static String normalizeServerComparable(String raw) {
        String cleaned = MainActivity.stripTrailingSlash(raw);
        String origin = MainActivity.normalizeHttpsOrigin(cleaned);
        if (origin.isEmpty()) return "";
        try {
            URI uri = new URI(cleaned);
            String path = uri.getPath();
            if (path == null || path.isEmpty() || "/".equals(path)) {
                return origin;
            }
            return origin + MainActivity.stripTrailingSlash(path);
        } catch (Exception e) {
            return origin;
        }
    }

    static String deriveDefaultServerLabel(String url) {
        try {
            URI uri = new URI(MainActivity.stripTrailingSlash(url));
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

    static String formatHostSummary(String url) {
        try {
            URI uri = new URI(MainActivity.stripTrailingSlash(url));
            String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.ROOT) : "";
            int port = uri.getPort();
            String path = uri.getPath();
            StringBuilder sb = new StringBuilder(host);
            if (port > 0 && port != 443) {
                sb.append(':').append(port);
            }
            if (path != null && !path.isEmpty() && !"/".equals(path)) {
                sb.append(MainActivity.stripTrailingSlash(path));
            }
            if (sb.length() > 0) return sb.toString();
        } catch (Exception ignored) {
            // Fall through
        }
        return url;
    }

    static String validateServerUrlError(String candidate) {
        if (candidate == null || candidate.isEmpty()) {
            return "Enter an https:// server URL or choose a saved server above.";
        }
        String lower = candidate.toLowerCase(Locale.ROOT);
        if (lower.startsWith("http://")) {
            return "Only https:// URLs are allowed (http:// is blocked).";
        }
        if (!lower.startsWith("https://")) {
            return "Server URL must start with https://.";
        }
        if (MainActivity.hasRawAuthorityUserInfo(candidate)) {
            return "Server URL must not include embedded credentials (@).";
        }
        try {
            URI parsed = new URI(candidate);
            if (!"https".equalsIgnoreCase(parsed.getScheme())) {
                return "Server URL must start with https://.";
            }
            if (parsed.getRawUserInfo() != null && !parsed.getRawUserInfo().isEmpty()) {
                return "Server URL must not include embedded credentials (@).";
            }
        } catch (Exception ignored) {
            return "Enter a valid https:// server URL.";
        }
        if (!MainActivity.isValidHttpsUrl(candidate)) {
            return "Enter a valid https:// server address (e.g. https://your-server.example.com).";
        }
        return null;
    }

    // -------------------------------------------------------------------------
    // Haven v3.0 Modal Dialog Builder
    // -------------------------------------------------------------------------

    static void show(Activity activity, TokenVault vault, Callbacks callbacks) {
        if (activity.isFinishing() || activity.isDestroyed()) return;
        boolean dark = callbacks.isDarkMode();
        int ink = dark ? COLOR_DARK_INK : COLOR_LIGHT_INK;
        int muted = dark ? COLOR_DARK_MUTED : COLOR_LIGHT_MUTED;
        int surface = dark ? COLOR_DARK_SURFACE : COLOR_LIGHT_SURFACE;
        int activeSurface = dark ? COLOR_DARK_ACTIVE_BG : COLOR_LIGHT_ACTIVE_BG;
        int line = dark ? COLOR_DARK_LINE : COLOR_LIGHT_LINE;
        int accent = dark ? COLOR_ACCENT_DARK : COLOR_ACCENT;
        int errorColor = dark ? COLOR_ERROR_DARK : COLOR_ACCENT;

        ScrollView scrollView = new ScrollView(activity);
        scrollView.setFillViewport(true);

        LinearLayout container = new LinearLayout(activity);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(dp(activity, 20), dp(activity, 12), dp(activity, 20), dp(activity, 8));
        scrollView.addView(container, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        TextView subtitle = new TextView(activity);
        subtitle.setText("Switch between saved servers in one tap, or add a new server address. You'll sign in securely in your browser.");
        subtitle.setTextColor(muted);
        subtitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        subtitle.setLineSpacing(0f, 1.3f);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        subLp.bottomMargin = dp(activity, 14);
        container.addView(subtitle, subLp);

        final TextView savedHeader = new TextView(activity);
        savedHeader.setText("SAVED SERVERS");
        savedHeader.setTextColor(muted);
        savedHeader.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        savedHeader.setLetterSpacing(0.08f);
        LinearLayout.LayoutParams savedHeaderLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        savedHeaderLp.bottomMargin = dp(activity, 8);
        container.addView(savedHeader, savedHeaderLp);

        final LinearLayout savedListContainer = new LinearLayout(activity);
        savedListContainer.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams listLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        listLp.bottomMargin = dp(activity, 14);
        container.addView(savedListContainer, listLp);

        View divider = new View(activity);
        divider.setBackgroundColor(line);
        LinearLayout.LayoutParams divLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(activity, 1))
        );
        divLp.bottomMargin = dp(activity, 14);
        container.addView(divider, divLp);

        TextView addHeader = new TextView(activity);
        addHeader.setText("ADD SERVER");
        addHeader.setTextColor(muted);
        addHeader.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        addHeader.setLetterSpacing(0.08f);
        LinearLayout.LayoutParams addHeaderLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        addHeaderLp.bottomMargin = dp(activity, 8);
        container.addView(addHeader, addHeaderLp);

        TextView nameLabel = new TextView(activity);
        nameLabel.setText("Label (optional)");
        nameLabel.setTextColor(ink);
        nameLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams nameLabelLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        nameLabelLp.bottomMargin = dp(activity, 6);
        container.addView(nameLabel, nameLabelLp);

        final EditText labelInput = new EditText(activity);
        labelInput.setHint("e.g. Home server");
        labelInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS);
        labelInput.setSingleLine(true);
        labelInput.setTextColor(ink);
        labelInput.setHintTextColor(muted);
        labelInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        labelInput.setBackground(makeRoundedBorderDrawable(activity, surface, line, dp(activity, 8)));
        labelInput.setPadding(dp(activity, 12), dp(activity, 10), dp(activity, 12), dp(activity, 10));
        LinearLayout.LayoutParams labelInputLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        labelInputLp.bottomMargin = dp(activity, 12);
        container.addView(labelInput, labelInputLp);

        TextView urlLabel = new TextView(activity);
        urlLabel.setText("Server URL");
        urlLabel.setTextColor(ink);
        urlLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams urlLabelLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        urlLabelLp.bottomMargin = dp(activity, 6);
        container.addView(urlLabel, urlLabelLp);

        final EditText urlInput = new EditText(activity);
        urlInput.setHint("https://your-server.example.com");
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        urlInput.setSingleLine(false);
        urlInput.setMinLines(1);
        urlInput.setMaxLines(3);
        urlInput.setHorizontallyScrolling(false);
        urlInput.setGravity(Gravity.TOP | Gravity.START);
        urlInput.setTextColor(ink);
        urlInput.setHintTextColor(muted);
        urlInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        urlInput.setBackground(makeRoundedBorderDrawable(activity, surface, line, dp(activity, 8)));
        urlInput.setPadding(dp(activity, 12), dp(activity, 10), dp(activity, 12), dp(activity, 10));
        container.addView(urlInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        final TextView inlineError = new TextView(activity);
        inlineError.setTextColor(errorColor);
        inlineError.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        inlineError.setVisibility(View.GONE);
        LinearLayout.LayoutParams errLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        errLp.topMargin = dp(activity, 6);
        container.addView(inlineError, errLp);

        final AlertDialog dialog = new AlertDialog.Builder(activity, dialogThemeResId(dark))
                .setTitle("Connect to your OrbitDesk server")
                .setView(scrollView)
                .setPositiveButton("Add & Connect", null)
                .setNeutralButton("Offline Demo", (d, w) -> callbacks.onSelectOfflineDemo())
                .setNegativeButton("Cancel", null)
                .create();

        final int mutedBg = dark ? COLOR_DARK_MUTED_BG : COLOR_LIGHT_MUTED_BG;
        final int accentInk = dark ? COLOR_DARK_BG : COLOR_LIGHT_SURFACE;
        final Button[] posBtnRef = new Button[1];
        final Runnable updateConnectEnabled = () -> {
            Button pos = posBtnRef[0];
            if (pos == null) return;
            String raw = urlInput.getText() != null ? urlInput.getText().toString().trim() : "";
            boolean hasText = !raw.isEmpty();
            pos.setEnabled(hasText);
            pos.setAlpha(1f);
            pos.setPadding(dp(activity, 12), dp(activity, 6), dp(activity, 12), dp(activity, 6));
            if (hasText) {
                pos.setBackground(makeRoundedBorderDrawable(activity, accent, accent, dp(activity, 8)));
                pos.setTextColor(accentInk);
            } else {
                pos.setBackground(makeRoundedBorderDrawable(activity, mutedBg, line, dp(activity, 8)));
                pos.setTextColor(muted);
            }
        };

        urlInput.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
                if (inlineError.getVisibility() == View.VISIBLE) {
                    inlineError.setVisibility(View.GONE);
                    inlineError.setText("");
                    urlInput.setBackground(makeRoundedBorderDrawable(activity, surface, line, dp(activity, 8)));
                }
                updateConnectEnabled.run();
            }

            @Override
            public void afterTextChanged(Editable s) {}
        });

        final Runnable[] rebuildRef = new Runnable[1];
        rebuildRef[0] = () -> {
            savedListContainer.removeAllViews();
            List<SavedServer> servers = loadSavedServers(vault);
            String activeUrl = MainActivity.stripTrailingSlash(vault.getServerUrl());
            boolean hasAny = !servers.isEmpty();
            savedHeader.setVisibility(hasAny ? View.VISIBLE : View.GONE);
            savedListContainer.setVisibility(hasAny ? View.VISIBLE : View.GONE);
            divider.setVisibility(hasAny ? View.VISIBLE : View.GONE);

            for (int i = 0; i < servers.size(); i++) {
                final SavedServer server = servers.get(i);
                final boolean isActive = sameServerUrl(server.url, activeUrl);

                LinearLayout row = new LinearLayout(activity);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setMinimumHeight(dp(activity, 50));
                row.setBackground(makeRoundedBorderDrawable(
                        activity,
                        isActive ? activeSurface : surface,
                        isActive ? accent : line,
                        dp(activity, 8)
                ));
                row.setPadding(dp(activity, 12), dp(activity, 8), dp(activity, 6), dp(activity, 8));
                LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                );
                if (i < servers.size() - 1) {
                    rowLp.bottomMargin = dp(activity, 8);
                }

                LinearLayout textCol = new LinearLayout(activity);
                textCol.setOrientation(LinearLayout.VERTICAL);
                textCol.setClickable(true);
                textCol.setFocusable(true);
                textCol.setOnClickListener(v -> {
                    callbacks.onConnectServer(server.label, server.url);
                    dialog.dismiss();
                });

                LinearLayout titleRow = new LinearLayout(activity);
                titleRow.setOrientation(LinearLayout.HORIZONTAL);
                titleRow.setGravity(Gravity.CENTER_VERTICAL);

                TextView serverName = new TextView(activity);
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
                    TextView activeBadge = new TextView(activity);
                    activeBadge.setText("Active");
                    activeBadge.setTextColor(accent);
                    activeBadge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
                    activeBadge.setTypeface(null, Typeface.BOLD);
                    LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
                    );
                    badgeLp.leftMargin = dp(activity, 8);
                    titleRow.addView(activeBadge, badgeLp);
                }

                textCol.addView(titleRow, new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                ));

                TextView hostText = new TextView(activity);
                hostText.setText(formatHostSummary(server.url));
                hostText.setTextColor(muted);
                hostText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                hostText.setSingleLine(false);
                hostText.setMaxLines(2);
                hostText.setEllipsize(TextUtils.TruncateAt.MIDDLE);
                hostText.setLineSpacing(0f, 1.15f);
                LinearLayout.LayoutParams hostLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
                );
                hostLp.topMargin = dp(activity, 2);
                textCol.addView(hostText, hostLp);

                row.addView(textCol, new LinearLayout.LayoutParams(
                        0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f
                ));

                TextView removeBtn = new TextView(activity);
                removeBtn.setText("\u00d7");
                removeBtn.setContentDescription("Remove " + server.label);
                removeBtn.setTextColor(muted);
                removeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
                removeBtn.setGravity(Gravity.CENTER);
                removeBtn.setClickable(true);
                removeBtn.setFocusable(true);
                removeBtn.setOnClickListener(v -> {
                    removeSavedServer(vault, server.url);
                    rebuildRef[0].run();
                });
                LinearLayout.LayoutParams removeLp = new LinearLayout.LayoutParams(
                        dp(activity, 44), dp(activity, 44)
                );
                removeLp.leftMargin = dp(activity, 4);
                row.addView(removeBtn, removeLp);

                savedListContainer.addView(row, rowLp);
            }
        };
        rebuildRef[0].run();

        dialog.show();
        if (dialog.getWindow() != null) {
            GradientDrawable dialogBg = new GradientDrawable();
            dialogBg.setColor(dark ? COLOR_DARK_BG : COLOR_LIGHT_BG);
            dialogBg.setCornerRadius(dp(activity, 14));
            dialogBg.setStroke(dp(activity, 1), line);
            dialog.getWindow().setBackgroundDrawable(dialogBg);
        }
        styleDialogButtons(dialog, dark);

        // Style Offline Demo as a clean secondary button with subtle surface + hairline border.
        Button neuBtn = dialog.getButton(AlertDialog.BUTTON_NEUTRAL);
        if (neuBtn != null) {
            neuBtn.setBackground(makeRoundedBorderDrawable(activity, surface, line, dp(activity, 8)));
            neuBtn.setPadding(dp(activity, 12), dp(activity, 6), dp(activity, 12), dp(activity, 6));
            neuBtn.setTextColor(ink);
        }

        // Disable Add & Connect when URL field is blank; keep dialog open on validation error.
        Button posBtn = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
        posBtnRef[0] = posBtn;
        updateConnectEnabled.run();
        if (posBtn != null) {
            posBtn.setOnClickListener(v -> {
                String rawUrl = urlInput.getText() != null ? urlInput.getText().toString() : "";
                String candidate = MainActivity.stripTrailingSlash(
                        rawUrl.replace("\r", "").replace("\n", "").trim()
                );
                String err = validateServerUrlError(candidate);
                if (err != null) {
                    inlineError.setText(err);
                    inlineError.setVisibility(View.VISIBLE);
                    urlInput.setBackground(makeRoundedBorderDrawable(activity, surface, errorColor, dp(activity, 8)));
                    urlInput.requestFocus();
                    return;
                }
                String labelText = labelInput.getText() != null ? labelInput.getText().toString().trim() : "";
                callbacks.onConnectServer(labelText, candidate);
                dialog.dismiss();
            });
        }
    }

    static int dialogThemeResId(boolean dark) {
        return dark
                ? android.R.style.Theme_Material_Dialog_Alert
                : android.R.style.Theme_Material_Light_Dialog_Alert;
    }

    static GradientDrawable makeRoundedBorderDrawable(
            Context context, int fillColor, int strokeColor, int radiusPx
    ) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fillColor);
        drawable.setCornerRadius(radiusPx);
        drawable.setStroke(Math.max(1, dp(context, 1)), strokeColor);
        return drawable;
    }

    static void styleDialogButtons(AlertDialog dialog, boolean dark) {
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

    static int dp(Context context, int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, context.getResources().getDisplayMetrics()));
    }
}
