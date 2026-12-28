# Deploying OrbitDesk Edge Remote MCP for ₹0 / $0

OrbitDesk runs the **Haven v4.0 UI (`v4.0.0`)**, **OAuth 2.1 + PKCE Authorization Server**, **live Remote Streamable HTTP MCP (`/mcp`, 40 tools)**, **live Web Push VAPID notifications**, and **11-provider BYOK AI Agent with true SSE token streaming & failover** directly on **Cloudflare Workers + D1 SQLite** — zero extra runtime npm dependencies, zero cold-start bloat, and **₹0 / $0 per month** within Cloudflare's generous free tier.

---

## Which Mode Should You Pick?

| Mode | `ORBITDESK_MODE` | Best for | Google OAuth / CASA Cost |
|---|---|---|---|
| **Approach B — Self-Hosted Personal Cloud** | `self_hosted` | You (or any public user cloning/deploying their own Worker) | **₹0** — GCP "Testing" mode with your email added as a Test User. No CASA audit required. |
| **Approach C — Phase 1 Hosted Beta (≤100 users)** | `beta_multi_tenant` | Sharing a single hosted URL with up to `MAX_BETA_TENANTS` (default `100`) testers | **₹0** — GCP "Testing" mode caps test users at 100, matching `MAX_BETA_TENANTS`. *(Public >100-user production Gmail restricted scopes require Google verification + CASA assessment.)* |

Both modes share the exact same codebase, schema (`migrations/0001_init.sql`), and strict per-tenant isolation (`EdgeD1Store` + AES-256-GCM `EdgeSecretVault`).

---

## Why Workers + D1 Is 20×–100× Faster Than Apps Script + Sheets

| Layer | Legacy Apps Script + Google Sheets | OrbitDesk Edge (Workers + D1) |
|---|---|---|
| **Runtime startup** | 1,200–4,500 ms V8 sandbox + HTMLService iframe | ~0–15 ms V8 isolate on Cloudflare edge |
| **Storage read (`state.get`)** | 400–1,800 ms full Sheet scan via `SpreadsheetApp` | ~1–6 ms indexed D1 SQLite query scoped to `tenant_id` |
| **Storage write (mutation)** | 600–2,200 ms `LockService` + Sheet rewrite | ~2–10 ms atomic `db.batch()` writing **dirty rows only** |
| **Multi-email sync** | Sequential `UrlFetchApp.fetch()` loop | Parallel bounded `Promise.all(fetch(...))` |
| **Typical `/api/rpc` call** | **2.5–8 seconds** | **~5–40 ms** (exposed live in `Server-Timing` header) |
| **Bundle & verification (`v4.0.0`)** | `Code.gs` 1.07 MB + `Index.html` 188 KB | **`dist/edge/worker.mjs` 1404.1 KiB raw / 355.4 KiB gzipped** (`491` Vitest + `65` Playwright tests) |
| **Rust / WASM needed?** | No | **Not yet.** JS/TS CPU time per RPC is already **<1–3 ms** — 95%+ of latency is network I/O (Google APIs / D1 round-trip). Rewriting in Rust/WASM would save <2 ms while complicating deployments. |

Inspect real per-request timings in your browser DevTools → Network → `/api/rpc` → Response Headers:

```text
Server-Timing: d1-load;dur=1.4, app;dur=0.8, d1-flush;dur=2.1
```

---

## Free-Tier Cloudflare Limits (₹0 / $0)

- **Workers:** 100,000 requests/day, 10 ms CPU per request (plenty for OrbitDesk's lightweight TS runtime)
- **D1 SQLite:** 5 GB storage, 5M rows read/day, 100K rows written/day
- **Cron Triggers:** Included (`*/10 * * * *` scheduled async sync only for tenants with `automationEnabled = true`)
- **Custom Domain / HTTPS:** Included free via `*.workers.dev` (or your own domain on Cloudflare Free DNS)

---

## 1-Click Cloudflare Deploy (Recommended — Zero Terminal)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Anubhav-Sharma888/OrbitDesk)

1. **Click Deploy to Cloudflare:** Cloudflare reads the committed [`wrangler.jsonc`](../wrangler.jsonc) and [`.dev.vars.example`](../.dev.vars.example), automatically creates your free D1 database, and runs `migrations/0001_init.sql`.
2. **Automatic zero-config bootstrap:** OrbitDesk automatically infers `ORBITDESK_BASE_URL` from the live Worker request origin and auto-bootstraps its **AES-256-GCM encryption master key** and **ES256 Web Push VAPID keys** in D1 — no manual key generation needed.
3. **Guided `/setup` checklist:** Open your deployed Worker URL and OrbitDesk opens the **`/setup`** checklist page displaying your exact copy-paste **Google Redirect URI** (`https://<your-worker>.workers.dev/oauth/google/callback`) and links to set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in Cloudflare Workers Secrets.
4. **Automatic first-sign-in ownership:** In `self_hosted` mode, the first Google account to sign in automatically claims ownership of the Worker — **zero `OWNER_EMAIL` editing needed**. All other Google accounts are rejected fail-closed.

> ### Eliminate 7-Day Weekly Sign-In (₹0, 2 Minutes)
> Google OAuth apps left in **Testing** mode expire refresh tokens every 7 days, forcing a weekly re-login. To stay signed in permanently at **₹0** (no Google verification or CASA audit required):
> 1. Open Google Cloud Console → **Google Auth Platform → Audience** (formerly *OAuth consent screen*).
> 2. Click **Publish App** to move Publishing status from **`Testing` → `In production`** (leave the app **unverified**).
> 3. On your first sign-in, click **Advanced → Go to OrbitDesk (unsafe)** on Google's unverified-app warning screen. Your refresh tokens will now last indefinitely.

---

## Running Both: Shared Beta (Option A) + Self-Hosted (Option B)

OrbitDesk cleanly supports running **both** hosting models from the same codebase:

- **Option B — Public Self-Hosted (default in GitHub repo):** The committed `wrangler.jsonc` stays set to `ORBITDESK_MODE = "self_hosted"` so unlimited public users can 1-click deploy their own private, free Worker with automatic first-sign-in ownership.
- **Option A — Your Shared Beta Instance:** On your own deployed Cloudflare Worker, switch `ORBITDESK_MODE` to `"beta_multi_tenant"` (and optionally set `MAX_BETA_TENANTS = "100"`) in Cloudflare Dashboard → **Settings → Variables and Secrets** (or your local gitignored `wrangler.toml`).
  - **Keep `OWNER_EMAIL` set** to your Google email address: **only the owner** uses the Worker's server-level `GEMINI_API_KEY` default.
  - Up to **100 beta users** receive strictly isolated D1 tenant data (`tenant_id` primary keys + per-tenant AES-256-GCM AAD) and bring their own free BYOK API key inside **Settings → AI & Keys → Encrypted Vault** — so beta testers never consume your personal AI quota.

---

## Step-by-Step Manual Deployment (CLI / Wrangler)

### 1. Prerequisites
- Node.js 24+
- A free [Cloudflare](https://dash.cloudflare.com/) account
- A free [Google Cloud Console](https://console.cloud.google.com/) project with **Gmail API**, **Google Calendar API**, and **Google Classroom API** enabled
- Optional: a free [Google AI Studio](https://aistudio.google.com/) `GEMINI_API_KEY` (or any of the 11 supported BYOK providers — never commit keys!)
- Tip: run **`npm run setup`** for an interactive 6-step guided setup CLI that automates generating `wrangler.toml`, creating D1, applying migrations, and setting secrets.

### 2. Build & Create D1 Database

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build:edge

npx wrangler login
cp wrangler.template.toml wrangler.toml
npx wrangler d1 create orbitdesk-db
```

Copy the returned `database_id` into your local `wrangler.toml` (gitignored, created from [`wrangler.template.toml`](../wrangler.template.toml)) under `[[d1_databases]]` — never commit real database IDs or secrets.

Apply the schema:

```sh
npx wrangler d1 execute orbitdesk-db --remote --file=migrations/0001_init.sql
```

### 3. Configure Google Cloud OAuth 2.0 Web Client
1. In GCP → **Google Auth Platform → Audience** (*APIs & Services → OAuth consent screen*):
   - Choose **External**.
   - **Recommended — Eliminate 7-Day Weekly Sign-In (₹0, 2 Minutes):** Click **Publish App** (`Testing` → `In production`, **unverified**, **₹0** — no CASA audit). This prevents Google from expiring refresh tokens every 7 days. *(If you prefer to stay in **Testing** mode, add every Google / work / university email under **Test users**, up to 100 accounts, and expect weekly re-sign-in.)*
   - Request only the scopes you need (note: **Classroom is strictly read-only**; Microsoft/Outlook and WhatsApp are excluded).
2. In GCP → **Credentials → Create OAuth client ID → Web application**:
   - Authorized redirect URI:
     ```text
     https://orbitdesk.YOUR_SUBDOMAIN.workers.dev/oauth/google/callback
     ```

### 4. Set Encrypted Secrets (Never in `wrangler.toml`!)

Generate a fresh 32-byte AES-256-GCM master key locally:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Store all secrets with Wrangler:

```sh
npx wrangler secret put ORBITDESK_MASTER_KEY
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET

# Approach B (self_hosted): lock the Worker to your exact Google account
npx wrangler secret put OWNER_EMAIL

# Optional: Zoho Mail OAuth (chat-only, read + draft-only; manual credentials required, unverified live)
# npx wrangler secret put ZOHO_CLIENT_ID
# npx wrangler secret put ZOHO_CLIENT_SECRET

# Optional: Live Web Push VAPID notifications (RFC 8292 ES256 + RFC 8291/8188 aes128gcm)
# Generate a fresh P-256 keypair locally:
node scripts/generate-vapid.mjs
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT          # e.g. mailto:you@example.com

# Optional: Android App Links certificate SHA-256 fingerprint(s) for /.well-known/assetlinks.json
# (Can be stored as a Worker secret or non-secret [vars] entry in wrangler.toml; comma-separated uppercase XX:YY:...)
# npx wrangler secret put ANDROID_APP_CERT_SHA256

# Optional BYOK AI (sent via x-goog-api-key header only — never query string)
npx wrangler secret put GEMINI_API_KEY
# Optional multi-key pool for 429/503 failover (or save per-user keys in Settings -> AI & Keys -> Encrypted Vault)
# npx wrangler secret put GEMINI_API_KEYS
# Optional Groq fallback
npx wrangler secret put GROQ_API_KEY
```

### 5. Select Mode & Deploy

In `wrangler.toml` (copied from `wrangler.template.toml`):
- **Approach B (self-hosted):** `ORBITDESK_MODE = "self_hosted"` and `OWNER_EMAIL = "you@example.com"`
- **Approach C Phase 1 (100-user beta):** `ORBITDESK_MODE = "beta_multi_tenant"` and `MAX_BETA_TENANTS = "100"`
- **Optional Android App Links (`/.well-known/assetlinks.json` + `/oauth/android-callback`):**
  1. Set `ANDROID_APP_CERT_SHA256` (comma-separated uppercase SHA-256 signing fingerprints) via `npx wrangler secret put ANDROID_APP_CERT_SHA256` or under `[vars]` in `wrangler.toml`, and optionally set `ANDROID_PACKAGE_NAME` (defaults to `com.orbitdesk.app`).
  2. Set the GitHub Actions repository variable **`ORBITDESK_APP_LINK_HOST`** (your bare Worker hostname, e.g. `orbitdesk.YOUR_SUBDOMAIN.workers.dev`) so `.github/workflows/android-apk.yml` verifies HTTPS App Links into the Android build at compile time.
  3. `/oauth/android-callback` serves a `Cache-Control: no-store` / `Referrer-Policy: no-referrer` fallback handoff page alongside the `orbitdesk://auth` custom-scheme fallback.
- **Live Web Push VAPID delivery & Service Worker (`orbitdesk-shell-v5`):**
  - Upload `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (generated via `node scripts/generate-vapid.mjs`).
  - OrbitDesk Edge delivers encrypted payloads using pure WebCrypto **RFC 8292 ES256 JWT + RFC 8291/8188 `aes128gcm`** (`src/edge/push-send.ts`) with automatic `404`/`410 Gone` subscription pruning, routine-completion alerts, daily digest cron alerts, `POST /api/push/test` (rate-limited **10/hr**), and a **Send test alert** button in Settings.
  - The offline-safe Service Worker (**`orbitdesk-shell-v5`**) includes `push` and `notificationclick` handlers.
  - *Platform note:* Browser Web Push works on **Desktop browsers** and **Mobile Chrome / iOS 16.4+ installed PWAs**, **not** inside the Android APK WebView.

Update `ORBITDESK_BASE_URL` to your exact `https://orbitdesk.<your-subdomain>.workers.dev` URL, then deploy using `npm run deploy` (`wrangler deploy --config wrangler.toml`) so your local `wrangler.toml` does not collide with the committed `wrangler.jsonc`:

```sh
npm run build:edge
npm run deploy
# Equivalent to: npx wrangler deploy --config wrangler.toml
```

Verify health (zero secrets returned):

```sh
curl https://orbitdesk.YOUR_SUBDOMAIN.workers.dev/api/health
# {"ok":true,"mode":"self_hosted","version":"4.3.0","d1":"ok"}
```

---

## Local Edge Dev Server (Zero Cloud Setup)

Test the exact same Cloudflare Worker handler, **Haven v4.0 UI (`v4.0.0`)**, live SSE token streaming (including `round_reset` multi-round boundaries in `src/edge/node-server.ts`), OAuth 2.1 + PKCE, and `/mcp` locally using the in-memory D1 simulator:

```sh
npm run build:edge
npm run edge:dev
# Default: http://127.0.0.1:8787
```

---

## Connecting Remote MCP Clients (`/mcp`)

OrbitDesk implements **RFC 9728** (`/.well-known/oauth-protected-resource`), **RFC 8414** (`/.well-known/oauth-authorization-server`), **RFC 7591** Dynamic Client Registration (`/oauth/register`), and **OAuth 2.1 + mandatory PKCE S256**.

Remote MCP endpoint:
```text
https://orbitdesk.YOUR_SUBDOMAIN.workers.dev/mcp
```

> **Safety guarantee:** Remote MCP exposes **no** `send_email` or `draft.send` tool. `orbitdesk_create_reply_draft` creates a draft only and returns a `reviewUrl` requiring explicit human approval inside OrbitDesk (`POST /api/drafts/send`). Google Classroom is strictly read-only, and Calendar writes strictly refuse read-only calendars.

### Antigravity (`mcp_config.json`)
```json
{
  "mcpServers": {
    "orbitdesk": {
      "serverUrl": "https://orbitdesk.YOUR_SUBDOMAIN.workers.dev/mcp"
    }
  }
}
```

### Gemini CLI (`~/.gemini/settings.json`)
```json
{
  "mcpServers": {
    "orbitdesk": {
      "httpUrl": "https://orbitdesk.YOUR_SUBDOMAIN.workers.dev/mcp",
      "oauth": {
        "enabled": true
      }
    }
  }
}
```

### Claude (Claude Desktop / Claude.ai Custom Connectors)
1. Open **Settings → Connectors → Add custom connector**.
2. Paste `https://orbitdesk.YOUR_SUBDOMAIN.workers.dev/mcp`.
3. Click **Connect** — Claude discovers OAuth 2.1 metadata automatically, registers via `/oauth/register`, and opens your OrbitDesk consent screen.

### ChatGPT (Connectors / Apps with Remote MCP)
1. Open **Settings → Connectors → Create**.
2. Enter MCP Server URL: `https://orbitdesk.YOUR_SUBDOMAIN.workers.dev/mcp`.
3. Select **OAuth** authentication — ChatGPT uses RFC 8414/9728 discovery + PKCE S256 automatically.
4. Approve only the scopes you need on the OrbitDesk consent screen.

---

## Security Checklist Before Sharing
- `ORBITDESK_MASTER_KEY`, `GOOGLE_CLIENT_SECRET`, `VAPID_PRIVATE_KEY`, `GEMINI_API_KEY`, and `GROQ_API_KEY` are stored **only** via `wrangler secret put`.
- If using Android App Links, verify `https://orbitdesk.YOUR_SUBDOMAIN.workers.dev/.well-known/assetlinks.json` returns your exact package name and SHA-256 fingerprint (returns `[]` safely when unconfigured).
- `ORBITDESK_BASE_URL` uses `https://` in production so session cookies include `Secure; HttpOnly; SameSite=Lax`.
- In `self_hosted` mode, `OWNER_EMAIL` is set so other Google accounts are rejected at `/oauth/google/callback`.
- Never share bearer tokens or paste API keys into Chat, Sheets, or Git commits.
