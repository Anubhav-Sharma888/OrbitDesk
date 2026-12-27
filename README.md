<div align="center">

# OrbitDesk

**Your Chat-First, privacy-first live AI agent for 9 Google Workspace apps, 11-provider BYOK failover, and universal Remote MCP.**

[![Release](https://img.shields.io/badge/release-v3.2.0-1A6F67?style=flat-square)](https://github.com/Anubhav-Sharma888/OrbitDesk/releases/tag/v3.2.0)
[![Design](https://img.shields.io/badge/design-Haven%20v3.0-1A6F67?style=flat-square)](#uiux--screenshots)
[![Apps](https://img.shields.io/badge/Google%20Workspace-9%20apps-2E6F5E?style=flat-square)](#supported-google-workspace-apps)
[![AI](https://img.shields.io/badge/BYOK%20Vault-11%20providers%20%2B%20failover-2563A6?style=flat-square)](#per-user-encrypted-byok-key-vault)
[![MCP](https://img.shields.io/badge/MCP-40%20live%20tools%20(OAuth%202.1)-5B4B9E?style=flat-square)](#remote-mcp--ai-clients)
[![Cost](https://img.shields.io/badge/self--hosted-%E2%82%B90%20%2F%20%240-2E6F5E?style=flat-square)](docs/deploy-cloudflare-free.md)

[Chat-First Agent](#chat-first-live-agent) · [AI Usage Meter](#ai-usage--context-meter) · [BYOK Key Vault](#per-user-encrypted-byok-key-vault) · [Scheduled Routines](#scheduled-agent-routines) · [UI/UX & Screenshots](#uiux--screenshots) · [User Guide](docs/user-guide.md) · [Download Android APK](#mobile-app--pwa) · [₹0 Edge Deploy](docs/deploy-cloudflare-free.md)

</div>

---

OrbitDesk opens straight to a clean **Chat-First Live Agent** (like Gemini, Claude, ChatGPT, or Grok) wired directly to your **personal, work, and student/edu Google accounts**. Toggle which accounts the agent is allowed to touch right above the chat box, ask anything in plain English, and let it fetch **real-time full context**—full email bodies, readable attachments, live Classroom assignments & materials, and live Calendar events—while keeping every irreversible action strictly under your control.

**Dual Hosting Options:**
- **₹0 Edge Platform** — **Cloudflare Workers + D1 SQLite + OAuth 2.1 + PKCE**, supporting both **self-hosted personal clouds** (Approach B, unlimited users, **₹0 CASA cost**) and **hosted 100-user betas** (Approach C Phase 1).
- **Google Apps Script Host** — Gates 0–5 live-verified on **Version 7** ([`v1.0.0-gate5-verified`](https://github.com/Anubhav-Sharma888/OrbitDesk/releases/tag/v1.0.0-gate5-verified)).

> **Strict safety guarantees:** No autonomous email sending (`draft.send` always requires explicit human confirmation on the exact saved version), Google **Classroom**, **Drive**, **Contacts**, and **Slides** are strictly **read-only**, internal OrbitDesk storage Sheets are write-protected (`FORBIDDEN_SPREADSHEET`), API keys never enter source/Sheets/exports/browser storage, and **Microsoft/Outlook** & **WhatsApp** are intentionally excluded.

---

## Chat-First Live Agent

Everything happens in one focused, decluttered conversation screen across Desktop Web, PWA, and Android 16:

- **Per-Chat Account Access Chips:** Interactive pills above the composer let you toggle each connected Google account ON/OFF per chat (scales smoothly to **4, 5, or 10+ accounts**). Selection persists per conversation in D1 and is enforced **fail-closed** across every live tool, the 6 Workspace app tools, `list_calendars`, `list_tasks`, `preview_route`, and `search_messages`. Paused or disconnected accounts are blocked automatically.
- **1-Tap AI Activation Banner:** When a BYOK key is already configured on your Worker (e.g., `GEMINI_API_KEY`), Chat shows a clean one-tap activation & consent card right in the workspace instead of burying setup in Settings.
- **Real-Time Full-Context Gmail + Attachments:**
  - `gmail_list_live` fetches recent/matching metadata, and OrbitDesk's agent prompt instructs the model to follow up with `gmail_read_live` (full decoded bodies up to **16 KB**, plain-text preferred with HTML-stripped fallback, plus attachment manifests) whenever you ask to summarize emails, inspect details, or extract deadlines (bounded by the 35-subrequest safety cap).
  - `gmail_read_attachment` decodes UTF-8 text attachments (`text/*`, JSON, CSV, XML, ICS, Markdown, up to **24 KB**), extracts readable text from **`.docx`** archives using pure Web `DecompressionStream`, and forwards small **PDF/image** attachments (`<= 1.5 MB`) inline to multimodal providers (**Gemini**, **Anthropic**, **OpenAI**)—with a streaming **2 MB** pre-parse byte cap protecting Cloudflare's 128 MB RAM.
- **Real Gmail Drafts — Never Auto-Send:**
  - `gmail_create_draft` creates both OrbitDesk D1 drafts and real **Gmail Drafts** (`gmail.compose`) for replies and standalone new emails. Existing `gmail.send`-only tokens continue working gracefully via D1-only drafts until reconnected.
  - Every draft surfaces an inline **Approve & Send** card with an optional **Open in Gmail Drafts** link. Clicking **Approve & Send** opens the **full-body confirmation modal inside Chat** requiring *"I authorize this exact message"* before sending.
  - Before sending, OrbitDesk checks `DRAFT_DIVERGED` if the draft was edited externally in Gmail, sends the exact locked D1 snapshot, and best-effort deletes the synced Gmail draft afterward so no duplicate remains.
- **Live Google Classroom (Read-Only) + 1-Tap Turn-In Links:**
  - `classroom_list_live` fetches live courses, full descriptions (up to **8 KB**), attached materials (Drive files, links, Forms, YouTube), `submissionState`, and `late` flags.
  - Un-submitted coursework (`NEW`, `CREATED` with file attached, or `RECLAIMED_BY_STUDENT`) renders an inline card with a **1-tap "Open Assignment to Turn In"** link (Google's Classroom API blocks third-party `turnIn` calls on teacher-created assignments).
- **Direct Live Google Calendar Read & Write:**
  - `calendar_list_events_live` reads upcoming events across allowed accounts.
  - `calendar_upsert_event_live` creates new OrbitDesk-tagged events (`orbitdesk: 'v1'`) **and** edits/reschedules existing manually created events via `patchCalendarEventLiveAsync` (restricted to `writable === true` calendars, `If-Match: etag` conflict checks, no guests/conferencing/recurrence, preserving existing `extendedProperties`). Automated background sync remains strictly locked to OrbitDesk-managed events.
  - Every create/update renders an inline **Calendar Updated** card (`View in Calendar`) plus a subtle in-app toast notification.
- **Universal 11-Provider BYOK AI + Multi-Key & Model Fallback:** Supports **Gemini**, **OpenAI**, **Anthropic (Claude)**, **Groq**, **OpenRouter**, **DeepSeek**, **Mistral**, **xAI (Grok)**, **Together AI**, **Fireworks AI**, and SSRF-guarded **Custom HTTPS** OpenAI-compatible endpoints—with comma-separated key pools (`*_API_KEYS`), `AI_FALLBACK_PROVIDERS` automatic `429` failover, Gemini 3 `thoughtSignature` preservation & `v1beta` tool-schema sanitization, and automatic Gemini `502`/`503` capacity fallback (`gemini-3.8-flash` → `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite`) with sticky model reuse across multi-round tool calls.
- **Collapsed Tool Action Traces:** Each assistant reply groups its live tool calls into a single calm disclosure pill (e.g., `4 actions · View details`, collapsed by default; vermilion cue only when a call errors or needs confirmation). Expanding reveals individual trace rows and `Args >`.
- **Cloudflare Free-Tier Subrequest Budget:** Enforces `MAX_AGENT_SUBREQUESTS = 35` per agent turn (below Cloudflare's 50-subrequest free cap) with per-invocation token caching and parallel bounded multi-account merging so 4–5+ connected accounts work smoothly for **₹0**.

---

## AI Usage & Context Meter

Track both **free** and **paid** API usage directly inside OrbitDesk (`ai.usage.get` / session-only `ai.usage.budget.save`):

- **Real Provider Token Accounting:** Extracts exact prompt, completion, total, and optional reasoning/thought token counts returned by **Gemini** (`usageMetadata`), **Anthropic** (`usage`), and **OpenAI-compatible / Groq** (`usage`) responses—never storing prompts, email bodies, or API keys.
- **Bounded D1 Usage Ledger:** Aggregates daily (`ai_usage_daily`, max 45 entries) and monthly (`ai_usage_monthly`, max 24 entries) buckets per provider/model/tier, including `429` and `503` error counts, plus the last turn's context usage (`ai_usage_meta/last_turn`).
- **Chat Usage Ring + Settings Budget Card:** Shows a compact 20px SVG circular ring pill right in Chat (turns vermilion at `>= 85%`) linking straight to **Settings → Usage & Soft Budgets**, with a 56px ring, 3 hairline progress bars (**Daily requests**, **Monthly tokens**, **Last turn context**), per-provider breakdown, and editable soft caps.
- **Honest Billing Note:** *"Tracked from provider token responses; exact billing balance lives in your provider console."*

---

## Per-User Encrypted BYOK Key Vault

Built in `d6c80fd+` inside **Settings → Your API Keys (Encrypted Vault)** (`ai.key.save` / `ai.key.remove`), letting every signed-in user store and rotate their own provider keys securely without touching Worker environment variables:

- **Per-Account AES-GCM Encryption:** Paste 1–5 comma- or newline-separated keys per provider for automatic `429` / `503` quota failover. Keys are encrypted per account inside D1 `tenant_secrets`, cleared from the dialog input when closing or submitting a valid save, and never returned in UI responses, exports, activity logs, or Google Sheets.
- **Explicit Billing Tier Gate:** Every saved key requires explicit confirmation of either **Free plan** (zero silent paid fallback) or **Personal pay-as-you-go** (`byok_payg`).
- **Source Clarity & Custom Endpoints:** Distinguishes **Saved in your vault** vs. **Server default** vs. **Not configured**, supports optional model overrides, and enforces HTTPS-only SSRF guards on **Custom (OpenAI-compatible)** base URLs.
- **Inline Validation & Error Feedback:** Client-side and server-side validation errors appear inline inside the dialog (`role="alert"`) while preserving your pasted key on client-side validation failure.

---

## Scheduled Agent Routines

Also added in `d6c80fd+` under **Routines** in the navigation drawer (`routine.save` / `routine.runNow` / `routine.delete`), automating recurring Workspace check-ins safely:

- **Flexible Local Schedules:** Configure **Daily**, **Weekdays (Mon–Fri)**, or **Weekly** prompts with a 24-hour `HH:MM` time and IANA time zone (e.g., `Asia/Kolkata`), plus optional per-routine active account scoping.
- **Background Scheduler + On-Demand Runs:** When Automation is enabled in Settings, due routines run automatically on the 10-minute background scheduler; **Run now** triggers an immediate run and surfaces a direct **Open in Chat** action in the success notice.
- **Strict Draft-Only Safety:** Routines may read Workspace context, update writable calendars, and create Gmail drafts—emails are **never** sent automatically.

---

## UI/UX & Screenshots

OrbitDesk **`v3.2.0`** uses the **Haven v3.0** design system—zero gradients, zero neon glows, crisp `1px` hairlines, Morning Mist light mode (`#F3F6F5`), Deep Fjord dark mode (`#0F1616`), and restrained coral/teal accents reserved for unsent drafts, final send approval, and `>= 85%` usage warnings:

- **Typography:** `Plus Jakarta Sans` (display headings & UI) · `DM Sans` (body) · `JetBrains Mono` (eyebrows, timestamps & metadata with `tabular-nums`).
- **WCAG AA Contrast Tokens:** Accessible light and dark inks tuned for `>= 4.5:1` contrast (see [`DESIGN.md`](DESIGN.md) for the exact token table).
- **Modal & Session Safety:** Dialogs display inline `role="alert"` errors instead of hiding alerts behind the backdrop, and `401` / `UNAUTHENTICATED` responses clear stale native session tokens and present a clear *"Your session expired — please sign in again."* notice on the Sign-in screen.

```text
┌──────────────────────────────────────────────────────────┐
│ [☰]  OrbitDesk                         [+ New] [◐] [⚙]  │  ← Slim top bar
├──────────────────────────────────────────────────────────┤
│   [User message bubble]                                  │
│   [Assistant message]                                    │
│     • Collapsible tool trace pills                       │
│     • Inline Action Cards:                               │
│       - Draft ready: [Open in Gmail] [Approve & Send]    │
│       - Calendar updated: [View in Calendar] (+ toast)   │
│       - Classroom pending: [Open Assignment to Turn In]  │
│   (1-tap AI Activation Banner when key ready & disabled) │
├──────────────────────────────────────────────────────────┤
│ Access: [✓ personal1@...] [✓ bmu.edu.in] [+ Add]         │  ← Account chips
│ ┌──────────────────────────────────────────────┬──────┐  │
│ │ Ask OrbitDesk anything...                    │ Send │  │  ← Composer
│ └──────────────────────────────────────────────┴──────┘  │
└──────────────────────────────────────────────────────────┘
```

- **Slide-out Drawer (`[☰]`):** `+ New chat`, recent conversations, top-level utility links (**Accounts**, **Pending Drafts**, **Routines**, **AI & Settings**), and a collapsed **Workspace Views** section (`Dashboard`, `Tasks`, `Routing`, `Activity`) keeping secondary views one tap away without cluttering Chat.
- **Zero-`innerHTML` Rendering & Strict URL Safety:** Every card, trace, markdown element, and link builds via DOM nodes (`createElement` / `textContent`), rejecting non-`https://` and embedded-userinfo URLs on both server and client.

### Chat-First Agent & AI Usage Meter (Mobile Light & Dark, `390×844`)
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/mobile-chat-light.png" alt="OrbitDesk Mobile Chat Light Mode with AI Usage Ring and Collapsed Traces" /><br /><sub><b>Mobile Chat (Light)</b> — compact 20px usage ring, exact model &amp; token badge, collapsed <code>4 actions · View details</code> pill</sub></td>
    <td width="50%"><img src="docs/screenshots/mobile-chat-dark.png" alt="OrbitDesk Mobile Chat Dark Mode with AI Usage Ring and Collapsed Traces" /><br /><sub><b>Mobile Chat (Dark)</b> — warm graphite palette, WCAG AA vermilion warning cue, zero horizontal overflow</sub></td>
  </tr>
</table>

### Usage & Soft Budgets (Settings)
<p align="center"><img src="docs/screenshots/settings-usage-budget.png" alt="OrbitDesk Settings Usage and Soft Budgets Card" /><br /><sub><b>Settings → Usage &amp; Soft Budgets</b> — 56px circular ring, hairline bars for daily requests / monthly tokens / context window, per-provider <code>429</code>/<code>503</code> breakdown, editable soft caps, honest billing note</sub></p>

### Desktop Chat & 9-App Selective Permission Picker
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/ai-agent-chat.png" alt="OrbitDesk Desktop Chat-First Agent" /><br /><sub><b>Chat-First Home (Desktop Light)</b> — clean composer, starter chips, per-chat account chips, zero clutter</sub></td>
    <td width="50%"><img src="docs/screenshots/workspace-9app-picker.png" alt="OrbitDesk 9-App Permission Picker" /><br /><sub><b>Accounts → Manage apps &amp; permissions</b> — 3×3 selective permission grid, 4 presets, write-access warning</sub></td>
  </tr>
</table>

### Workspace Dashboard Views (Light & Dark Themes)
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/dashboard-light.png" alt="OrbitDesk Dashboard Light Mode" /><br /><sub><b>Dashboard (Light)</b> — Living Orbit Hub, 7-day strip, momentum ring, 9-app quick-access strip (in drawer → Workspace Views)</sub></td>
    <td width="50%"><img src="docs/screenshots/dashboard-dark.png" alt="OrbitDesk Dashboard Dark Mode" /><br /><sub><b>Dashboard (Dark)</b> — one-click theme toggle in Haven v3.0 dark tokens</sub></td>
  </tr>
</table>

### BYOK Settings & Mobile Dashboard (`390×844`)
<table>
  <tr>
    <td width="68%"><img src="docs/screenshots/settings-byok-ai.png" alt="OrbitDesk BYOK AI Provider Settings" /><br /><sub><b>Settings → AI Agent Configuration</b> — 11 providers, billing tier gate, copyable secret names alongside the Encrypted Vault</sub></td>
    <td width="32%"><img src="docs/screenshots/mobile-dashboard.png" alt="OrbitDesk Mobile Dashboard" /><br /><sub><b>Mobile Dashboard</b> — responsive safe-area layout, zero horizontal overflow</sub></td>
  </tr>
</table>

---

## Supported Google Workspace Apps

Every capability is **strictly opt-in** per connected account using presets (`Personal`, `Work (read-only)`, `Student / Edu`, `Full Workspace`) or custom dropdowns:

| App | Supported Access | OAuth Scopes | Safety Rule |
| :--- | :--- | :--- | :--- |
| **Gmail** | `Off` · `Read` · `Read & Draft/Send*` | `gmail.readonly`, `gmail.compose` (legacy `gmail.send` accepted) | `*`Agent can create real Gmail Drafts; sending always requires explicit human confirmation |
| **Google Calendar** | `Off` · `List` · `Read` · `Read & Write` | `calendar.calendarlist.readonly`, `calendar.events.readonly`, `calendar.events` | Writes allowed **only** on authorized writable calendars; no guests/conferencing/recurrence |
| **Google Classroom** | `Off` · `Read only` | `classroom.courses.readonly`, `classroom.coursework.me.readonly` | Strictly read-only tracking + 1-tap Turn-In links (never submits coursework) |
| **Google Tasks** | `Off` · `Read` · `Read & Write` | `tasks.readonly`, `tasks` | Lists, creates, and completes tasks |
| **Google Drive** | `Off` · `Read only` | `drive.readonly` | Strictly read-only file search & metadata |
| **Google Docs** | `Off` · `Read` · `Read & Write` | `documents.readonly`, `documents` | Reads flattened headings/tables; creates new docs |
| **Google Sheets** | `Off` · `Read` · `Read & Write` | `spreadsheets.readonly`, `spreadsheets` | Blocks writes to internal OrbitDesk storage Sheet (`FORBIDDEN_SPREADSHEET`) |
| **Google Contacts** | `Off` · `Read only` | `contacts.readonly` | Strictly read-only People lookup |
| **Google Slides** | `Off` · `Read only` | `presentations.readonly` | Strictly read-only slide text, tables, and speaker notes |

> **Multi-provider & security highlights (`v3.0.1`):** Includes optional **Zoho Mail OAuth** (`mode: 'draft'`, strictly read + draft-only; requires optional `ZOHO_CLIENT_ID` / `ZOHO_CLIENT_SECRET` setup and is not yet included in `/mcp` or background cron), **incremental OAuth** defaults on `/oauth/login` and `/oauth/authorize` (leaving `mail.send`, `calendar.write`, `drive.read`, `docs.*`, `sheets.*`, `tasks.*`, `contacts.read`, and `slides.read` unchecked until toggled on), public compliance pages at **`/privacy`** and **`/terms`**, self-service tenant wipe (`DELETE /api/account`, with best-effort bounded upstream Google/Zoho token revocation), **Web Push subscription storage** endpoints (`GET /api/push/status`, `POST`/`DELETE /api/push/subscribe` — optional VAPID delivery/sender setup is not yet wired), **Android App Links** (`/.well-known/assetlinks.json`), offline-safe service worker shell (`orbitdesk-shell-v4`), and active **quarantine boundary sanitization** (`buildQuarantineDigestRequest` / `stripControlAndBoundaryMarkers` in `src/edge/agent/quarantine.ts`, neutralizing spoofed `<<<END_UNTRUSTED>>>` markers and redacting stray secrets before tool-enabled LLM context). Google Chat’s REST API rejects personal `@gmail.com` accounts. **Microsoft/Outlook** and **WhatsApp** remain out of scope.

---

## Architecture & Speed

Moving the runtime from **Google Apps Script + Google Sheets** to **Cloudflare Workers + D1 SQLite** eliminates cold-start and full-sheet lock overhead — delivering fast real-time agent performance for **₹0**:

| Metric | Legacy Apps Script + Sheets | Cloudflare Workers + D1 (`dist/edge/worker.mjs`) |
| :--- | :--- | :--- |
| Bundle size | `Code.gs` 1.07 MB + `Index.html` 188 KB | **1094.8 KiB raw / 271.2 KiB gzipped** |
| Worker startup time | N/A | **58 ms** (live Cloudflare deploy) |
| `POST /api/rpc` `task.create` | ~1.5–3.5 s (lock + full sheet) | **1.63 ms** local (`d1-load 0.12 ms`, `app 0.44 ms`, `d1-flush 0.17 ms`)* |
| `POST /api/rpc` `state.get` | ~1.0–2.5 s | **1.19 ms** local* |
| `POST /mcp` `orbitdesk_list_tasks` | N/A | **0.42–0.70 ms** local* |
| Multi-tenant isolation | Single owner only | Per-tenant SQLite PK + AES-256-GCM AAD |
| Cost (self-hosted, unlimited users) | ₹0 | **₹0** (Cloudflare free tier + BYO GCP + free-tier AI keys) |

*\*Local `InMemoryD1Database` micro-benchmark; real Cloudflare D1 adds ~1–5 ms SQLite RTT, still orders of magnitude faster than Sheets.*

---

## Quick Start

### 1. Run Locally (Demo Mode — zero credentials needed)

Requires **Node.js 24+**:

```sh
npm ci --ignore-scripts
npm run preview      # Web app + real backend on http://127.0.0.1:4174 (sample data)
npm run edge:dev     # Edge Worker + OAuth 2.1 + /mcp on http://127.0.0.1:8787
npm run mcp          # Local stdio MCP server (demo mode)
```

### 2. 1-Click Cloudflare Deploy (₹0 Workers + D1)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Anubhav-Sharma888/OrbitDesk)

**Interactive Guided Setup (`npm run setup`):**

```sh
npm ci --ignore-scripts
npm run setup
```

`npm run setup` walks you interactively through generating `wrangler.toml` from [`wrangler.template.toml`](wrangler.template.toml), creating your Cloudflare D1 database, running `migrations/0001_init.sql`, setting required Worker secrets, and deploying for ₹0.

**Or deploy manually with Wrangler** (using the clean public template [`wrangler.template.toml`](wrangler.template.toml) and atomic version bumper [`scripts/bump-version.mjs`](scripts/bump-version.mjs)):

```sh
cp wrangler.template.toml wrangler.toml
# Replace REPLACE_WITH_YOUR_D1_DATABASE_ID, ORBITDESK_BASE_URL, and OWNER_EMAIL
npx wrangler d1 create orbitdesk-db
npx wrangler d1 execute orbitdesk-db --remote --file=migrations/0001_init.sql
npx wrangler secret put ORBITDESK_MASTER_KEY
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
# Optional: Zoho Mail OAuth (read + draft-only)
#   npx wrangler secret put ZOHO_CLIENT_ID
#   npx wrangler secret put ZOHO_CLIENT_SECRET
# Optional: Android App Links verification (/.well-known/assetlinks.json)
#   Add ANDROID_APP_CERT_SHA256 (comma-separated SHA-256 fingerprints) and optional ANDROID_PACKAGE_NAME in [vars]
npm run build:edge && npx wrangler deploy
```

Built-in `v3.0.1` edge capabilities ready on deploy:
- **Compliance & Legal Pages:** Public Haven v3.0 HTML at `/privacy` and `/terms` (zero inline scripts, weak `ETag` + `304`, documents AES-256-GCM BYOK vault, Google API Limited Use, Classroom read-only, Zoho `mode: 'draft'`, and deletion).
- **Self-Service Tenant Wipe:** `DELETE /api/account` (strictly first-party human auth + `X-OrbitDesk-Confirm: DELETE` or `{ "confirm": "DELETE" }`) best-effort revokes stored Google/Zoho OAuth tokens with a bounded timeout, purges all 7 D1 tenant tables, and clears the session cookie.
- **Incremental OAuth & Workspace Diagnostics:** `/oauth/login` and `/oauth/authorize` default to minimal read-only scopes (`mail.read`, `calendar.list`, `calendar.read`, `classroom.read`); Google `admin_policy_enforced` callbacks render step-by-step Workspace Admin Console guidance.
- **Android App Links:** `/.well-known/assetlinks.json` serves Digital Asset Links statements from `ANDROID_APP_CERT_SHA256` / `ANDROID_PACKAGE_NAME` (returns `[]` safely when unconfigured).
- **Web Push Subscriptions (Optional VAPID Sender):** SSRF-guarded `GET /api/push/status`, `POST /api/push/subscribe`, and `DELETE /api/push/subscribe` (first-party human auth only, capped at 10 devices per tenant). Device registration CRUD is built in; VAPID signing and push delivery require optional separate server sender setup.
- **Active Quarantine Boundary Sanitization:** `buildQuarantineDigestRequest` and `stripControlAndBoundaryMarkers` sanitize live Gmail bodies, text attachments, Classroom descriptions, and Zoho Mail bodies before entering the tool-enabled LLM context (zero extra LLM cost/latency).
- **Release Versioning:** Bump `package.json`, `src/edge/worker.ts`, `src/mcp/remote.ts`, `android/app/build.gradle`, `docs/deploy-cloudflare-free.md`, and `README.md` atomically with `node scripts/bump-version.mjs 3.1.0 11`.

Follow [docs/deploy-cloudflare-free.md](docs/deploy-cloudflare-free.md) for both:
- **`self_hosted` (Approach B):** Unlimited public users running their own free Worker + GCP project (**₹0 CASA cost**, fails closed if `OWNER_EMAIL` is unset).
- **`beta_multi_tenant` (Approach C Phase 1):** One hosted instance for up to `100` GCP test users.

> **Tip for existing Gmail accounts:** Reconnect an existing Gmail account once from **Accounts** to grant `gmail.compose` so Chat-created drafts sync straight into Gmail's **Drafts** folder.

### 3. Legacy Google Apps Script Deployment

See [docs/setup.md](docs/setup.md) and [Gate 5 live record](docs/gate5-record.md). Built outputs live in `dist/apps-script/{Code.gs,Index.html,appsscript.json}`.

---

## Remote MCP & AI Clients

Connect **Antigravity**, **Gemini CLI**, **Claude**, or **ChatGPT** to your live `/mcp` URL (`https://<your-worker>.workers.dev/mcp` or `http://127.0.0.1:8787/mcp`). Full copy-paste configs are in [docs/deploy-cloudflare-free.md](docs/deploy-cloudflare-free.md#connecting-ai-clients).

- **Core tools (21):** `orbitdesk_workspace_summary`, `orbitdesk_list_accounts`, `orbitdesk_plan_connection`, `orbitdesk_list_tasks`, `orbitdesk_get_task`, `orbitdesk_create_task`, `orbitdesk_update_task`, `orbitdesk_complete_task`, `orbitdesk_categorize_task`, `orbitdesk_list_sources`, `orbitdesk_list_calendars`, `orbitdesk_add_to_calendar`, `orbitdesk_list_drafts`, `orbitdesk_create_reply_draft`, `orbitdesk_list_routes`, `orbitdesk_preview_route`, `orbitdesk_save_route`, `orbitdesk_list_activity`, `orbitdesk_sync_now`, `orbitdesk_run_agent`, `orbitdesk_update_settings`.
- **Google Workspace tools (11):** `orbitdesk_list_google_tasklists`, `orbitdesk_list_google_tasks`, `orbitdesk_create_google_task`, `orbitdesk_complete_google_task`, `orbitdesk_search_drive`, `orbitdesk_read_doc`, `orbitdesk_create_doc`, `orbitdesk_read_sheet`, `orbitdesk_append_sheet_row`, `orbitdesk_search_contacts`, `orbitdesk_read_slides`.
- **Live parity tools (8):** `gmail_list_live`, `gmail_read_live`, `gmail_read_attachment`, `classroom_list_live`, `calendar_list_events_live`, `calendar_upsert_event_live`, `schedule_task_list`, `schedule_task_create`.
- **Intentionally absent:** `send_email` / `draft.send` (human approval required inside OrbitDesk).

---

## Mobile App & PWA

OrbitDesk offers **two ways** to run cleanly on your phone:

1. **Android APK ([`v3.2.0`](https://github.com/Anubhav-Sharma888/OrbitDesk/releases/tag/v3.2.0) download):**
   - Download `OrbitDesk-android-release.apk` (and `SHA256SUMS.txt`) from [GitHub Releases](https://github.com/Anubhav-Sharma888/OrbitDesk/releases/tag/v3.2.0) (built with R8 minification & resource shrinking on GitHub Actions from [`android/`](android/) via [`.github/workflows/android-apk.yml`](.github/workflows/android-apk.yml)).
   - Hardened WebView (`setAllowFileAccess(false)`, origin-locked `OrbitDeskNative` bridge, strict `https://` allowlist with no userinfo), Android 16 edge-to-edge insets (`targetSdk 36`), Chrome Custom Tabs PKCE sign-in (`orbitdesk://auth`), Keystore AES-256-GCM token storage, `refreshSession()` retry-on-401 session recovery (`versionName "3.2.0"`, `versionCode 12`), Android App Links support (`/.well-known/assetlinks.json`), and automatic loading of the latest live Worker UI (`usesCleartextTraffic="false"`).
   - **Signed Release Secrets (required for `v*` tag releases):** Configure these 4 repository secrets in GitHub Settings → Secrets and variables → Actions (tagged releases fail loudly if any are missing; `workflow_dispatch` builds an unsigned verification APK when unset):
     - `ANDROID_RELEASE_KEYSTORE_B64` — Base64-encoded release `.jks` keystore (decoded to `$RUNNER_TEMP` and deleted in an `if: always()` step).
     - `ORBITDESK_KEYSTORE_PASSWORD` — Keystore password.
     - `ORBITDESK_KEY_ALIAS` — Signing key alias.
     - `ORBITDESK_KEY_PASSWORD` — Signing key password.
2. **Installable PWA (Android Chrome & iOS Safari):**
   - Open your deployed Cloudflare Worker URL on your phone and tap **Add to Home Screen / Install OrbitDesk** — powered by `/manifest.webmanifest`, `/sw.js`, and `/icon.svg`.

---

## Verification & Benchmarks

```sh
npm run typecheck    # 0 errors
npm test             # 43/43 files, 444/444 passed
npm run build        # Apps Script + web bundle (0 secret/edge/demo leaks)
npm run build:edge   # Cloudflare Workers + Node edge server (1262.8 KiB / 318.4 KiB gz)
npm run test:browser # 58/58 Playwright tests passed in 44.8s
```

---

## Documentation Index

| Document | Contents |
| :--- | :--- |
| [docs/superpowers/specs/2026-12-22-chat-first-live-agent-design.md](docs/superpowers/specs/2026-12-22-chat-first-live-agent-design.md) | Chat-First Live Agent design spec (Approach A, live tools, safety invariants) |
| [docs/superpowers/plans/2026-12-22-chat-first-live-agent.md](docs/superpowers/plans/2026-12-22-chat-first-live-agent.md) | Full 6-task TDD implementation plan |
| [docs/user-guide.md](docs/user-guide.md) | Complete step-by-step end-user handbook (setup, 9 apps, AI agent, MCP, mobile, FAQ) |
| [docs/deploy-cloudflare-free.md](docs/deploy-cloudflare-free.md) | ₹0 Cloudflare Workers + D1 setup (Approach B & C Phase 1) + client MCP configs |
| [docs/ai-agent-design.md](docs/ai-agent-design.md) | BYOK AI architecture, prompt-injection boundaries, safety rules |
| [docs/multi-account-and-mcp.md](docs/multi-account-and-mcp.md) | Multi-account OAuth guide, edu accounts, local stdio MCP & Antigravity plugin |
| [docs/setup.md](docs/setup.md) | Google Cloud OAuth & Apps Script Properties setup |
| [DESIGN.md](DESIGN.md) | **Haven v3.0** design system tokens |
| [docs/gate5-record.md](docs/gate5-record.md) | Live Gate 5 verification evidence on Apps Script Version 7 |

---

## Privacy, Security & Scope

- **No committed credentials** — API keys & OAuth tokens stay strictly in encrypted D1 `tenant_secrets` (AES-256-GCM) or restricted Apps Script Properties; local `wrangler.toml` with live `database_id` is never committed.
- **No silent billing or paid fallback** — free-tier AI requires explicit confirmation; managed PAYG is roadmap-only.
- **No autonomous sends** — sending real email always requires explicit owner confirmation matching the exact recipient, subject, body, and version (with `DRAFT_DIVERGED` protection against external Gmail edits).
- **Zero `innerHTML` & strict URL sanitization** — all assistant markdown, cards, and UI elements render safely via DOM nodes (`createElement` / `textContent`), rejecting non-`https://` and embedded-userinfo URLs.
- **Excluded providers** — Microsoft/Outlook and WhatsApp are out of scope.
