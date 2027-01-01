<div align="center">

<img src="docs/screenshots/workenvoy-icon-512.png" alt="WorkEnvoy App Icon" width="96" height="96" />

# WorkEnvoy

**Your Chat-First, privacy-first live AI agent for 9 Google Workspace apps, 11-provider BYOK streaming failover, and universal Remote MCP.**

[![Release](https://img.shields.io/badge/release-v6.0.0-1A6F67?style=flat-square)](https://github.com/Anubhav-Sharma888/WorkEnvoy/releases/tag/v6.0.0)
[![Design](https://img.shields.io/badge/design-Haven%20v4.0%20(95.8%2F100)-1A6F67?style=flat-square)](DESIGN.md)
[![Tests](https://img.shields.io/badge/tests-577%20unit%20%C2%B7%2072%20Playwright%20%C2%B7%20axe--core-2E6F5E?style=flat-square)](#verification--benchmarks)
[![Android](https://img.shields.io/badge/Android-targetSdk%2036%20%C2%B7%20App%20Links-2563A6?style=flat-square)](#mobile-app--pwa)
[![Web Push](https://img.shields.io/badge/Web%20Push-VAPID%20live-5B4B9E?style=flat-square)](#live-web-push-vapid--service-worker)
[![Apps](https://img.shields.io/badge/Google%20Workspace-9%20apps-2E6F5E?style=flat-square)](#supported-google-workspace-apps)
[![AI](https://img.shields.io/badge/BYOK%20Vault-11%20providers%20%2B%20failover-2563A6?style=flat-square)](#per-user-encrypted-byok-key-vault)
[![MCP](https://img.shields.io/badge/MCP-48%20live%20tools%20(OAuth%202.1)-5B4B9E?style=flat-square)](#remote-mcp--ai-clients)
[![Cost](https://img.shields.io/badge/self--hosted-%E2%82%B90%20%2F%20%240-2E6F5E?style=flat-square)](docs/deploy-cloudflare-free.md)

[Architecture](ARCHITECTURE.md) · [Security](SECURITY.md) · [RPC Reference](docs/rpc-reference.md) · [Design System](DESIGN.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [User Guide](docs/user-guide.md) · [₹0 Edge Deploy](docs/deploy-cloudflare-free.md)

</div>

---

WorkEnvoy opens straight to a clean **Chat-First Live Agent** (inspired by Claude and Gemini) wired directly to your **personal, work, and student/edu Google accounts**. Pick which accounts the agent can touch per conversation, ask anything in plain English with **true SSE token streaming**, and let it fetch **real-time full context**—full email bodies, bounded text attachments, live Classroom assignments & materials, and live Calendar events—while keeping every irreversible action strictly under your control.

**Dual Hosting Options:**
- **₹0 Edge Platform (`v6.0.0`)** — **Cloudflare Workers + D1 SQLite + OAuth 2.1 + PKCE**, supporting both **self-hosted personal clouds** (Option B, unlimited users, **₹0 CASA cost**, 1-click deploy & auto-bootstrap) and **hosted 100-user betas** (Option A).
- **Google Apps Script Host** — Gates 0–5 live-verified on **Version 7** ([`v1.0.0-gate5-verified`](https://github.com/Anubhav-Sharma888/WorkEnvoy/releases/tag/v1.0.0-gate5-verified)).

> **Strict safety guarantees:** No autonomous email sending (`draft.send` always requires explicit human confirmation matching the exact saved snapshot), 6 write tools require explicit human confirmation cards, Google **Classroom**, **Drive**, **Contacts**, and **Slides** are strictly **read-only**, internal WorkEnvoy storage Sheets are write-protected (`FORBIDDEN_SPREADSHEET`), API keys never enter source/Sheets/exports/browser storage, and **WhatsApp** is intentionally excluded.

---

## What's New in v6.0.0 (Complete WorkEnvoy Hard Rename — Breaking)

WorkEnvoy **`v6.0.0`** (`versionCode 26`) completes the **100% hard rename from `OrbitDesk` → `WorkEnvoy`** across active source code, AI prompts, MCP tools/scopes, cookies, headers, env vars/secrets, Android package (`com.workenvoy.app`), plugins, and public templates:

- **Zero `OrbitDesk` Leftovers in Active Code:** Renamed `ORBITDESK_*` → `WORKENVOY_*`, `orbitdesk_session`/`orbitdesk_csrf` → `workenvoy_session`/`workenvoy_csrf`, `X-OrbitDesk-Confirm` → `X-WorkEnvoy-Confirm`, `orbitdesk_*` MCP tools → `workenvoy_*`, `orbitdesk:read|write|sync` scopes → `workenvoy:read|write|sync`, `com.orbitdesk.app` → `com.workenvoy.app`, `OrbitDeskNative` → `WorkEnvoyNative`, `orbitdesk://auth` → `workenvoy://auth`, `orbitdesk-shell-v5` → `workenvoy-shell-v6`, and `plugins/orbitdesk/` → `plugins/workenvoy/`.
- **AI Identity Updated:** The agent system prompt, tool descriptions, push alerts, demo chat, and OAuth screens now identify exclusively as **WorkEnvoy**.
- **Breaking Upgrade Checklist:** See [CHANGELOG.md](CHANGELOG.md) before deploying `v6.0.0` to an existing live Worker (copy `ORBITDESK_MASTER_KEY` → `WORKENVOY_MASTER_KEY`, update `wrangler.toml` vars, re-pair MCP clients, and install the new `com.workenvoy.app` APK).

Previously in **`v5.1.0`** (`versionCode 25`) — Microsoft / Outlook & Microsoft 365 Connector:

- **Personal & Institutional Outlook / M365 (`src/edge/microsoft-async.ts`, `src/edge/oauth/microsoft-routes.ts`):**
  - Connect `@outlook.com` / `@hotmail.com` / `@live.com` directly, or link institutional Microsoft 365 accounts (e.g. `@op.iitg.ac.in`) with a tenant selector (`common`, `consumers`, `organizations`).
  - Clear, actionable guidance when an institutional Entra ID tenant requires IT admin consent (`AADSTS65001` / `consent_required`).
  - Strict HTTPS SSRF allowlist (`login.microsoftonline.com` + `graph.microsoft.com`, rejects non-default ports/credentials, `redirect: 'manual'`, 2 MB cap, 12s timeout) and encrypted `grant:m_*` storage.
- **Full Sync, Confirmed Replies & 48-Tool Remote MCP:**
  - Syncs Outlook mail (`ms_*`) and Outlook calendars into the unified workspace, supports human-confirmed `draft.send` with durable `pending` lock (`Mail.Send`), and cleanly deletes `grant:m_*` on disconnect.
  - Adds **3 new Remote MCP tools** (**48 live tools total**, still **0 email-sending tools**): `outlook_list_messages_live`, `outlook_read_message_live`, and `outlook_create_draft` (draft-only).
- **Accounts UI & Guided `/setup`:** Adds the **Connect Outlook / Microsoft 365** card with tenant picker & collapsible **Self-hosting & Institute Setup** details, Outlook badges in Ask AI chips & composer popovers, and optional `/oauth/microsoft/callback` on `/setup`.

Previously in **`v5.0.0`** (`versionCode 24`) — 1-Click "Learn My Voice" & 1-Tap Draft Refinement Chips:

- **1-Click "Learn from last 5 Sent emails" (`memory.voice.learn`):** Per-account button in **Settings → Memory** (reuses existing `mail.read` scope — zero re-auth). Strips all quoted inbound replies (`stripQuotedEmailReply()`), runs **1 lightweight background-routed call**, and extracts your real greetings, sign-offs, and cadence.
- **1-Tap Draft Refinement Chips (`draft.refine`):** Compact **`Shorter`**, **`More formal`**, **`Warmer`**, and **`Bullets`** chips right on **Ask AI** approval cards and inside **Drafts** — rewriting in 1 tap and logging your preference into Tier 2 Memory with **0 extra LLM calls**.
- **Session-Only Security:** Both new RPCs are strictly blocked for Bearer/MCP tokens (`SESSION_ONLY_RPC_COMMANDS`).

Previously in **`v4.8.0`** (`versionCode 23`) — Quota-Smart AI, Thread Reading & Grounded Prompt Craft:

- **Quota Guardrails & High-RPD Background Router:** Automatic background memory extraction is capped at **10/day** per local day (`memory_meta`) and routed to lightweight high-RPD models (`gemini-2.5-flash-lite` or tier-matched `groq`) — never silently escalating `free` → `byok_payg` and preserving primary `gemini-3.8-flash` quota.
- **Full Gmail Thread Reading (`gmail_read_thread_live`):** Reads up to the last **5 messages** of a thread chronologically in **1 tool call** (now **48 live Remote MCP tools**, still 0 email-sending tools), preserving conversation context and cutting tool rounds by 30–40%.
- **Recipient-Aware Tone Matching:** Matches mentioned names/emails against `keyPeople` entries across allowed accounts to tailor formality and salutation per recipient even within the same account.
- **Grounded Briefing Format & Source Citations:** Organizes inbox/Classroom/schedule summaries under **Action Required**, **Upcoming Deadlines**, and **FYI** with concise source tags (`[Gmail · Dec 30]`, `[Zoho · Jan 1]`, `[Classroom · Course]`, `[Calendar · Jan 3]`).

Previously in **`v4.7.0`** (`versionCode 22`) — 2-Tier Personal Memory & Cross-Chat Recall:

- **Tier 1 — Per-Account Living Profiles (`MEMORY.md`):** Global and per-account profiles capped deterministically at `1,500` Markdown chars, editable with a live character budget and `MEMORY.md` preview, and exportable as `MEMORY.md` or JSON.
- **Tier 2 — Episodic Recall Ledger:** Timestamped 1-line facts (deduplicated, `100`-fact FIFO cap preserving manual notes) retrieved dynamically by keyword/tag + recency (top `5` / `800` chars per chat).
- **Zero-Latency Anti-Poisoning Learning:** Async `ctx.waitUntil()` extraction learns **strictly** from trusted `role: 'user'` instructions and explicit user draft edits — never from untrusted inbound emails, attachments, Docs, or Classroom items.
- **Full Human Control:** Toggle **Pause Memory**, switch scopes, add/delete individual facts, export everything, or wipe all memory via confirmation dialog (`SESSION_ONLY_RPC_COMMANDS`, zero MCP mutation access).

Previously in **`v4.6.0`** (`versionCode 21`) & **`v4.5.0`**:

- **Official WorkEnvoy Identity & Flagship Icon (`v4.5.0`):** Initial brand rollout across UI, PWA manifest, `/setup`, `/privacy`, `/terms`, OAuth consent, Android `app_name` & adaptive/mipmap icons, GitHub Releases (`WorkEnvoy-android-release.apk`), and documentation (internal technical identifiers were later renamed in `v6.0.0`).
- **Direct Standalone `gmail_create_draft` on Remote `/mcp` (`v4.4.1`):** Now **44 live Remote MCP tools** (still **0 email-sending tools**), enabling MCP clients to save standalone or reply Gmail drafts directly with zero upstream LLM calls.
- **Multi-Key Pooling & Resilient Gemini Fallbacks (`v4.4.1`):** Pool up to **5 API keys per provider** (including **Append to existing saved keys** in Settings) + per-provider custom **Fallback models** + resilient Gemini defaults (`gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`).
- **Monolith Decomposition (`v4.4.0`):** `src/edge/worker.ts` reduced **131 KB → 7.94 KB** (`agent-runner.ts`, `rpc-routes.ts`, `policies/authorization.ts`, `telemetry.ts`) and `src/ui/main.ts` reduced **193 KB → 39.3 KB** (`app-state.ts`, `ui-error.ts`, `agent-stream.ts`, `chat-view.ts`, `settings-view.ts`, `approval-controller.ts`).
- **Centralized Authorization & Approval State Machine:** Single `authorization.ts` policy layer enforcing tenant ownership, selected account scoping, read-only capability write guards, immutable snapshots, SHA-256 payload digests, 15-min server-side TTL, and anti-replay locks across Gmail & Zoho Mail.
- **Zero-PII Telemetry, Calm Streaming & Automated WCAG 2.1 AA Gate:** `X-Request-Id` correlation headers, standardized 6-category `UiError` handling, plain-language SSE `event: step` labels, `@axe-core/playwright` passing **28/28 scans** (0 violations), and `npm run check:docs` CI validation.
- **Pending Approvals Strip in Drafts:** Surfaces pending approvals, failed operations, and reconnect alerts right at the top of **Drafts** while keeping Haven v4.0's 5-tab navigation intact.

### Before (`v3.2.1`) → After (`v4.0.0`)

<p align="center">
  <img src="docs/screenshots/compare-desktop-askai.png" alt="WorkEnvoy Before v3.2.1 vs After v4.0.0 Desktop Ask AI comparison" /><br />
  <sub><b>Desktop Ask AI (`1440×900`)</b> — unclipped <code>DAILY USAGE</code> card above sleek <code>52px</code> rail footer, contextual <code>56px</code> topbar with <code>⌘K</code> Command Palette, single <code>Reviewing in chat</code> Pulse Rail badge</sub>
</p>

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/compare-mobile-askai.png" alt="WorkEnvoy Before v3.2.1 vs After v4.0.0 Mobile Ask AI empty state comparison" /><br /><sub><b>Mobile Ask AI Empty (`390×844`)</b> — 1-row <code>40px</code> sub-header lifts usable viewport height from <b>33.8% → 57.8%</b> (+24.0 pts; active thread <b>63.3%</b>)</sub></td>
    <td width="50%"><img src="docs/screenshots/compare-mobile-approval.png" alt="WorkEnvoy Before v3.2.1 vs After v4.0.0 Mobile Approval Card comparison" /><br /><sub><b>Mobile Approval Card (`390×844`)</b> — raw JSON replaced by human KV rows, collapsed <code>Inspect technical parameters (JSON)</code> disclosure, and side-by-side <code>Dismiss</code> / <code>Approve</code> CTAs</sub></td>
  </tr>
</table>

### Haven v4.0 UI Highlights (`67.9 → 95.8 / 100`)

- **Claude / Gemini Rounded Composer:** Auto-growing textarea, `Accounts (N) ▾` popover/sheet on mobile (single `.account-access-bar` above composer on desktop), `Prompts` popover (icon-only pill on narrow screens so `Accounts (2) ▾` never clips), `44×44` circular Mic & `↑` Send / `■` Stop buttons, and live empty/offline disabled states.
- **1-Row `40px` Mobile Header:** Cuts Ask AI sub-header chrome by 69% (`129px → 40px`), delivering **`57.8%` empty** / **`63.3%` active** usable viewport height on `390×844` with all touch targets `>= 42px` (Mic, Send, and bottom dock `>= 44px`).
- **`⌘K` / `Ctrl+K` Command Palette:** Keyboard-first quick jump modal across views (`Today`, `Ask AI`, `Drafts`, `Schedule`, `Accounts`), quick actions (`New chat`, `Toggle theme`), and recent chats.
- **Compact `98px` Today Briefing Strip:** Replaces the tall hero banner so **This week's horizon** and **Up next on your timeline** sit cleanly above the fold on `1440×900`, alongside unclipped 9-app Workspace labels and clean email wrapping.
- **Mobile Master-Detail Drafts:** Opens the Drafts list first on mobile; tapping a draft slides into `.drafts-shell.is-detail-open` with **`< Back to Drafts`** right at the top.
- **Chat-First Mobile Drawer:** Removes duplicate bottom-dock links, adds live chat search, Recent Chats with inline Rename/Delete, Secondary Views (`Task Triage`, `Routing Rules`, `Activity Log`, `Usage & Caps`), `body.drawer-open` scroll lock, and a pinned **`56px`** footer (`Sign out` always visible).
- **Sleek `52px` Desktop Rail Footer & `56px` Contextual Topbar:** Unclipped `DAILY USAGE` card above the pinned rail footer (`774px / 774px`), single semantic `<h1>`, `SWR` sync badge, `⌘K` search trigger, and one contextual primary CTA per view (zero duplicate buttons).
- **Human-Readable `confirm_agent_action` Cards:** Clean key-value summary rows, collapsed JSON `<details>` by default, side-by-side `Dismiss` / `Approve` CTAs on mobile (floating `Jump to approval` pill hides when a card is already in view), emerald approved receipts, and deduplicated Pulse Rail `Reviewing in chat` badge.
- **Tone-Aware Toasts & Haven v4.0 Typography:** Error/warning/success toasts (`role="alert"`, never green-bordered errors), full **`DM Sans 400–700`**, **`JetBrains Mono 400–600`**, and **`Plus Jakarta Sans 500–700`**, 7-step `rem` type scale, and WCAG `>= 3:1` `--input-border` (`#829692` light / `#5C7471` dark).

### Pillar 8 Stability & Streaming Fixes

- **Full-State Projection (`ALL_STATE_KINDS` + `projectFullState()`):** Eliminates selective-load `projectState()` state wipes by ensuring all 19 state `RecordKind`s are loaded before projecting `UiState` (plus client-side `applyIncomingState()` guard for lightweight RPCs).
- **Multi-Round SSE `round_reset` & Live Local Dev Streaming:** Emits `event: round_reset` between tool-calling rounds so interim text clears cleanly while preserving `toolTraces`, `pendingActions`, and `usage` — paired with live `text/event-stream` passthrough in `src/edge/node-server.ts` for local `edge:dev` testing.

### `v3.1.0–v4.0.0` Platform Feature Matrix

| Capability | Status / Implementation |
| :--- | :--- |
| **True Upstream SSE Token Streaming** | Live token-by-token streaming across Gemini, Anthropic & OpenAI-compatible providers (`src/edge/ai-stream.ts`) with `AbortController` stop button and `round_reset` boundaries |
| **Live Web Push VAPID Notifications** | Pure WebCrypto **RFC 8292 ES256 JWT + RFC 8291/8188 `aes128gcm`** delivery (`src/edge/push-send.ts`), `node scripts/generate-vapid.mjs`, `POST /api/push/test` (`10/hr`), automatic `404`/`410 Gone` pruning, routine-completion & daily digest cron alerts, **Send test alert** button, offline-safe SW **`workenvoy-shell-v6`** *(Desktop & Mobile Chrome / iOS 16.4+ PWAs; not Android APK WebView)* |
| **Verified HTTPS Android App Links (`v3.2.1`)** | `/.well-known/assetlinks.json`, `/oauth/android-callback` (`Cache-Control: no-store`, `Referrer-Policy: no-referrer` fallback handoff), build-time `WORKENVOY_APP_LINK_HOST`, alongside `workenvoy://auth` custom-scheme fallback |
| **6-Frequency Scheduled Routines** | `once`, `hourly`, `daily`, `weekdays`, `weekly`, and `monthly` schedules with IANA time zones, per-routine account scoping, draft-only safety, and cron push notifications (`src/edge/routines.ts`) |
| **Atomic Weekly Paid Spend Cap** | Server-enforced atomic reservation & reconciliation in **INR (`₹`, default)** or **USD (`$`)** with configurable exchange rate, milestone notifications, and manual reset (`src/edge/ai-usage.ts`) |
| **Dual-LLM Strict Quarantine Reader** | Opt-in (`strictQuarantineReader`) tool-less (`tools: []`) quarantine reader pass + boundary sanitization (`stripControlAndBoundaryMarkers`, `src/edge/agent/quarantine.ts`) defending against indirect prompt injection |
| **6 Confirmation-Gated Write Tools** | Explicit `confirm_agent_action` cards gate `schedule_task_create`, `calendar_upsert_event_live`, `workenvoy_create_doc`, `workenvoy_append_sheet_row`, `workenvoy_create_google_task`, and `workenvoy_complete_google_task` |
| **11-Provider AES-256-GCM BYOK Vault** | Per-tenant encrypted vault (`tenant_secrets` w/ AAD), comma/newline multi-key pools for `429`/`503` failover, explicit Free vs. PAYG tier gate, SSRF-guarded custom HTTPS endpoints |
| **On-Device Voice Dictation** | Continuous tap-to-toggle speech input with 10s silence auto-off and smart punctuation (uses browser/device `SpeechRecognition`, no raw audio uploaded to WorkEnvoy) |
| **48-Tool OAuth 2.1 Remote MCP** | Streamable HTTP `/mcp` with RFC 9728/8414 discovery, RFC 7591 DCR, and mandatory PKCE S256 (zero `send_email` / `draft.send` tools) |
| **Interactive `npm run setup` CLI** | Pure Node 24+ 6-step guided Cloudflare Workers + D1 onboarding (`scripts/setup.mjs`, supports `--check` and `--dry-run`) |
| **Zoho Mail Full Parity (`v4.3.0`)** | Multi-region OAuth linking, background cron sync, Ask AI & Remote `/mcp` read/draft tools (`zoho_list_messages_live`, `zoho_read_message_live`, `zoho_create_draft`), and human-confirmed send with durable pending lock & `bodyHash` check *(requires manual `ZOHO_CLIENT_ID`/`ZOHO_CLIENT_SECRET`; mocked-fetch tested in CI)* |

---

## Live Web Push VAPID & Service Worker

Web Push delivery is **fully live** on WorkEnvoy Edge (`v3.2.0+`, verified on `v4.0.0`) with zero external dependencies:

- **Protocol:** Pure WebCrypto **RFC 8292 ES256 JWT** signing + **RFC 8291 / RFC 8188 `aes128gcm`** payload encryption (`src/edge/push-send.ts`).
- **Key Generation:** Run `node scripts/generate-vapid.mjs` and upload `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` via `wrangler secret put`.
- **Endpoints & Limits:** `GET /api/push/status`, `POST`/`DELETE /api/push/subscribe` (first-party human auth only, SSRF-guarded, max 10 devices/tenant), and `POST /api/push/test` (rate-limited **10/hr**).
- **Lifecycle & Alerts:** Automatic **`404` / `410 Gone`** subscription pruning, **Send test alert** button in Settings, scheduled routine-completion notifications, and daily digest cron alerts (pending drafts & deadlines due today).
- **Offline-Safe Service Worker (`workenvoy-shell-v6`):** Caches static app shell only (never `/api/*`, `/oauth/*`, or `/mcp`) and handles `push` and `notificationclick` events with strict same-origin path validation.

> **Platform limitation:** Browser Web Push works on **Desktop browsers** (Chrome, Edge, Firefox) and **Mobile Chrome / iOS 16.4+ installed PWAs**. It does **not** work inside the **Android APK WebView** (use the installed PWA if you want push alerts on Android).

---

## Chat-First Live Agent

Everything happens in one focused conversation screen across Desktop Web, PWA, and Android 16:

- **Per-Chat Account Access Controls:** Interactive pills on Desktop (`.account-access-bar`) and a clean **`Accounts (N) ▾`** bottom sheet on Mobile let you toggle each connected account ON/OFF per chat (scales cleanly to **4, 5, or 10+ accounts**). Selection persists per conversation in D1 and is enforced **fail-closed** across every live tool, the 6 Workspace app tools, `list_calendars`, `list_tasks`, `preview_route`, and `search_messages`. Paused or disconnected accounts are blocked automatically.
- **1-Tap AI Activation Banner:** When a BYOK key is already configured on your Worker (e.g., `GEMINI_API_KEY`), Ask AI surfaces a one-tap activation & consent card right in the workspace instead of burying setup in Settings.
- **Real-Time Full-Context Gmail + Safe Attachments:**
  - `gmail_list_live` fetches recent/matching metadata, and WorkEnvoy instructs the model to follow up with `gmail_read_live` (full decoded bodies up to **16 KB**, plain-text preferred with HTML-stripped fallback, plus attachment manifests) whenever you summarize emails, inspect details, or extract deadlines (bounded by the 35-subrequest safety cap).
  - **`gmail_read_attachment`** performs **bounded text extraction only** (`text/*` including `txt`/`csv`/`md`/`html`, `application/json`, `application/csv`, `application/xml`, `application/calendar`, `.md`/`.txt`/`.csv`/`.json`/`.ics` fallback extensions, and **`.docx`** archives via pure Web `DecompressionStream`), capped at **24 KB extracted text** and **2 MB raw bytes** to protect Cloudflare's 128 MB RAM. **Inline binary PDF/image forwarding is disabled (`attachedInline: false`)** — binary attachments stay isolated in `role: 'tool'` as untrusted metadata/notes to defend against indirect prompt-injection privilege escalation.
- **Real Gmail Drafts — Never Auto-Send:**
  - `gmail_create_draft` creates both WorkEnvoy D1 drafts and real **Gmail Drafts** (`gmail.compose`) for replies and standalone new emails. Existing `gmail.send`-only tokens continue working gracefully via D1-only drafts until reconnected.
  - Every draft surfaces an inline **Approve & Send** card with an optional **Open in Gmail Drafts** link. Clicking **Approve & Send** opens the full-body confirmation modal requiring *"I authorize this exact message"* before sending.
  - Before sending, WorkEnvoy checks `DRAFT_DIVERGED` if the draft was edited externally in Gmail, sends the exact locked D1 snapshot, and best-effort deletes the synced Gmail draft afterward so no duplicate remains.
- **Live Google Classroom (Read-Only) + 1-Tap Turn-In Links:**
  - `classroom_list_live` fetches live courses, full descriptions (up to **8 KB**), attached materials (Drive files, links, Forms, YouTube), `submissionState`, and `late` flags.
  - Un-submitted coursework renders an inline card with a **1-tap "Open Assignment to Turn In"** link (Google's Classroom API blocks third-party `turnIn` calls on teacher-created assignments).
- **Direct Live Google Calendar Read & Write:**
  - `calendar_list_events_live` reads upcoming events across allowed accounts.
  - `calendar_upsert_event_live` creates WorkEnvoy-tagged events (`workenvoy: 'v1'`) and edits existing manually created events via `patchCalendarEventLiveAsync` (restricted to `writable === true` calendars, `If-Match: etag` conflict checks, no guests/conferencing/recurrence, preserving existing `extendedProperties`) — gated by an inline `confirm_agent_action` card unless explicitly opted in on a routine.
- **Universal 11-Provider BYOK AI + Multi-Key & Model Fallback:** Supports **Gemini**, **OpenAI**, **Anthropic (Claude)**, **Groq**, **OpenRouter**, **DeepSeek**, **Mistral**, **xAI (Grok)**, **Together AI**, **Fireworks AI**, and SSRF-guarded **Custom HTTPS** OpenAI-compatible endpoints—with comma-separated key pools (`*_API_KEYS`), `AI_FALLBACK_PROVIDERS` automatic `429` failover, Gemini 3 `thoughtSignature` preservation & `v1beta` tool-schema sanitization, and automatic Gemini `502`/`503` capacity fallback with sticky model reuse across multi-round tool calls.
- **Collapsed Tool Action Traces:** Groups tool calls into a single calm disclosure pill (e.g., `2 actions · 1 pending · View details`, collapsed by default). Expanding reveals individual trace rows and arguments.
- **Cloudflare Free-Tier Subrequest Budget:** Enforces `MAX_AGENT_SUBREQUESTS = 35` per agent turn (below Cloudflare's 50-subrequest free cap) with per-invocation token caching and parallel bounded multi-account merging.

---

## AI Usage & Context Meter

Track both **free** and **paid** API usage directly inside WorkEnvoy (`ai.usage.get` / `ai.usage.budget.save`):

- **Real Provider Token Accounting:** Extracts prompt, completion, total, cached, and reasoning/thought token counts from **Gemini**, **Anthropic**, and **OpenAI-compatible / Groq** responses—never storing prompts, email bodies, or API keys.
- **Atomic Weekly Paid Spend Cap:** Tracks estimated paid spend in **INR (`₹`, default at configurable exchange rate)** or **USD (`$`)** with atomic pre-flight reservations, post-turn reconciliation, milestone notifications, and manual reset.
- **Bounded D1 Usage Ledger:** Aggregates daily (`ai_usage_daily`, max 45 entries), monthly (`ai_usage_monthly`, max 24 entries), and weekly (`ai_usage_weekly`, max 16 entries) buckets per provider/model/tier, including `429` and `503` counts.
- **Compact Usage Anchor & Settings Card:** Shows the unclipped `DAILY USAGE` ring in the Desktop rail and compact pill in Mobile Ask AI (turns coral/vermilion at `>= 85%`), linking directly to **Settings → Usage & Caps**.

---

## Per-User Encrypted BYOK Key Vault

Inside **Settings → AI & Keys → Your API Keys (Encrypted Vault)** (`ai.key.save` / `ai.key.remove`), every signed-in user can store and rotate their own provider keys securely without touching Worker environment variables:

- **Per-Account AES-256-GCM Encryption:** Paste 1–5 comma- or newline-separated keys per provider for automatic `429` / `503` failover. Keys are encrypted per account inside D1 `tenant_secrets` with AAD binding, cleared from the dialog input upon closing or saving, and never returned in UI responses, exports, activity logs, or Google Sheets.
- **Explicit Billing Tier Gate:** Every saved key requires explicit selection of **Free plan** (zero silent paid fallback) or **Personal pay-as-you-go** (`byok_payg`).
- **Source Clarity & Custom Endpoints:** Distinguishes **Server default** vs. **Saved in your vault** vs. **Not configured**, supports optional model overrides, and enforces HTTPS-only SSRF guards on **Custom (OpenAI-compatible)** base URLs.

---

## Scheduled Agent Routines

Under **Schedule** (`routine.save` / `routine.runNow` / `routine.delete`), automate recurring Workspace check-ins safely:

- **6 Flexible Frequencies:** **Once**, **Hourly**, **Daily**, **Weekdays (Mon–Fri)**, **Weekly**, and **Monthly** with 24-hour `HH:MM` time, IANA time zone (e.g., `Asia/Kolkata`), 1-click starter templates, and optional per-routine account scoping.
- **Background Scheduler + On-Demand Runs:** Due routines run automatically on the 10-minute Cloudflare Cron trigger when Automation is enabled; **Run now** triggers an immediate run and optionally sends a Web Push completion notification when VAPID is configured.
- **Strict Draft-Only Safety:** Routines may read Workspace context, create Gmail drafts, and (only when opted in) update writable calendars—emails are **never** sent automatically.

---

## UI/UX & Screenshots

WorkEnvoy **`v6.0.0`** uses the **Haven v4.0** design system—zero CSS gradients, zero neon glows, crisp `1px` hairlines, Morning Mist light mode (`#F3F6F5`), Deep Fjord dark mode (`#0F1616`), accessible semantic pastels, `rem` typography (`Plus Jakarta Sans 500–700`, `DM Sans 400–700`, `JetBrains Mono 400–600`), WCAG `>= 3:1` `--input-border`, and zero-`innerHTML` DOM rendering with strict `https://` URL sanitization.

### Desktop Gallery (`1440×900` — Haven v4.0)

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/ai-agent-chat.png" alt="WorkEnvoy v4.0.0 Desktop Ask AI active thread (Light)" /><br /><sub><b>Ask AI — Light</b> — <code>HUMAN APPROVAL REQUIRED</code> reply card (<code>v2 · Not sent</code>), unclipped <code>DAILY USAGE</code> above <code>52px</code> rail footer, <code>ACCOUNTS</code> pill bar (incl. <code>ZOHO · Draft-only</code>), rounded composer, single <code>Reviewing in chat</code> Pulse Rail badge</sub></td>
    <td width="50%"><img src="docs/screenshots/ai-agent-dark.png" alt="WorkEnvoy v4.0.0 Desktop Ask AI active thread (Dark)" /><br /><sub><b>Ask AI — Dark</b> — Deep Fjord (<code>#0F1616</code>) palette, crisp hairlines, calm semantic contrast</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/dashboard-light.png" alt="WorkEnvoy v4.0.0 Desktop Today view (Light)" /><br /><sub><b>Today — Light</b> — <code>98px</code> briefing strip (<code>Working late.</code>), Horizon &amp; Momentum (<code>33%</code>) above fold, timeline, <code>Connected orbit health</code>, Pulse Rail approval card</sub></td>
    <td width="50%"><img src="docs/screenshots/dashboard-dark.png" alt="WorkEnvoy v4.0.0 Desktop Today view (Dark)" /><br /><sub><b>Today — Dark</b> — consistent Deep Fjord surfaces across cards, bars, and rails</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/command-palette.png" alt="WorkEnvoy v4.0.0 Command Palette (Dark)" /><br /><sub><b><code>⌘K</code> / <code>Ctrl+K</code> Command Palette</b> — quick actions (<code>New chat</code>, <code>Toggle theme</code>), view jumps, and keyboard hints over blurred Settings</sub></td>
    <td width="50%"><img src="docs/screenshots/desktop-drafts-dark.png" alt="WorkEnvoy v4.0.0 Desktop Drafts master-detail view (Dark)" /><br /><sub><b>Drafts — Dark</b> — master-detail list + reply editor (<code>Original message</code>, <code>Recipients</code>, <code>Draft body</code>, <code>Save draft</code>, <code>Review &amp; send</code>, <code>Rephrase tone</code>)</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/desktop-schedule.png" alt="WorkEnvoy v4.0.0 Desktop Schedule view (Light)" /><br /><sub><b>Schedule — Light</b> — 1-click starter templates + active routine card (<code>Weekdays · 08:15 · Asia/Kolkata</code>, <code>Run now</code> / <code>Edit</code> / <code>Delete</code>)</sub></td>
    <td width="50%"><img src="docs/screenshots/desktop-accounts.png" alt="WorkEnvoy v4.0.0 Desktop Accounts view (Light)" /><br /><sub><b>Accounts — Light</b> — Personal Google (<code>Connected</code> w/ scoped chips), University Google (<code>Needs reconnect</code>), Zoho Mail (<code>ZOHO · Draft-only</code>)</sub></td>
  </tr>
</table>

<p align="center">
  <img src="docs/screenshots/settings-byok-ai.png" alt="WorkEnvoy v4.0.0 Settings AI and Keys tab (Light)" /><br />
  <sub><b>Settings → AI &amp; Keys (Light)</b> — Encrypted BYOK Key Vault (<code>Google Gemini · Server default · gemini-3.8-flash</code>, <code>Override</code>, <code>+ Add provider key (10 more)</code>) and Universal Multi-Provider BYOK AI Agent Configuration (11 providers, consent checkbox, billing tier gate)</sub>
</p>

### Mobile Gallery (`390×844` — Haven v4.0)

<table>
  <tr>
    <td width="33%"><img src="docs/screenshots/mobile-chat-light.png" alt="WorkEnvoy v4.0.0 Mobile Ask AI empty state (Light)" /><br /><sub><b>Ask AI Empty (Light)</b> — 1-row <code>40px</code> sub-header (<code>New chat</code>, <code>Pulse · 4</code>, <code>Gemini 3.8 · 12%</code>), <code>57.8%</code> usable height, rounded composer (<code>Accounts (2) ▾</code>, Mic, <code>↑</code>)</sub></td>
    <td width="33%"><img src="docs/screenshots/mobile-chat-dark.png" alt="WorkEnvoy v4.0.0 Mobile Ask AI approval card (Dark)" /><br /><sub><b>Approval Card (Dark)</b> — human KV rows, collapsed <code>Inspect technical parameters (JSON)</code>, side-by-side <code>Dismiss</code> / <code>Approve</code>, icon-only <code>Prompts</code> pill</sub></td>
    <td width="33%"><img src="docs/screenshots/mobile-dashboard.png" alt="WorkEnvoy v4.0.0 Mobile Today view (Light)" /><br /><sub><b>Today (Light)</b> — compact briefing card (<code>Brief me with AI</code>), horizon, momentum, category bars, zero overflow</sub></td>
  </tr>
  <tr>
    <td width="33%"><img src="docs/screenshots/mobile-drawer.png" alt="WorkEnvoy v4.0.0 Chat-first Mobile Drawer (Light)" /><br /><sub><b>Mobile Drawer (Light)</b> — live chat search, <code>RECENT CHATS</code>, <code>MORE VIEWS</code>, scroll lock, pinned <code>56px</code> footer</sub></td>
    <td width="33%"><img src="docs/screenshots/mobile-drafts-detail.png" alt="WorkEnvoy v4.0.0 Mobile Drafts detail view (Light)" /><br /><sub><b>Drafts Detail (Light)</b> — mobile master-detail with <code>&lt; Back to Drafts</code> right at the top</sub></td>
    <td width="33%"><img src="docs/screenshots/mobile-sheets.png" alt="WorkEnvoy v4.0.0 Mobile Accounts and Pulse quick-peek sheets" /><br /><sub><b>Bottom Sheets</b> — <code>Accounts for this chat</code> (<code>2 on</code>, reconnect warning, <code>+ Add account</code>) + <code>Pulse</code> quick-peek (2 pending approvals)</sub></td>
  </tr>
</table>

### Retained Sub-Tab Reference Captures *(pre-v4.0 legacy styling)*

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/settings-usage-budget.png" alt="WorkEnvoy Settings Usage and Soft Budgets sub-tab (legacy pre-v4.0)" /><br /><sub><b>Settings → Usage &amp; Soft Budgets</b> <i>(pre-v4.0 capture)</i> — daily requests, monthly tokens, per-provider <code>429</code>/<code>503</code> breakdown, soft budget inputs</sub></td>
    <td width="50%"><img src="docs/screenshots/workspace-9app-picker.png" alt="WorkEnvoy Manage apps and permissions 9-app picker modal (legacy pre-v4.0)" /><br /><sub><b>Accounts → Manage apps &amp; permissions</b> <i>(pre-v4.0 capture)</i> — 3×3 Google Workspace permission picker with quick presets &amp; write-access warning</sub></td>
  </tr>
</table>

---

## Supported Google Workspace Apps

Every capability is **strictly opt-in** per connected account using presets (`Personal`, `Work (read-only)`, `Student / Edu`, `Full Workspace`) or custom dropdowns:

| App | Supported Access | OAuth Scopes | Safety Rule |
| :--- | :--- | :--- | :--- |
| **Gmail** | `Off` · `Read` · `Read & Draft/Send*` | `gmail.readonly`, `gmail.compose` (legacy `gmail.send` accepted) | `*`Agent can create real Gmail Drafts; sending always requires explicit human confirmation |
| **Google Calendar** | `Off` · `List` · `Read` · `Read & Write` | `calendar.calendarlist.readonly`, `calendar.events.readonly`, `calendar.events` | Writes allowed **only** on authorized writable calendars; no guests/conferencing/recurrence; confirmation-gated |
| **Google Classroom** | `Off` · `Read only` | `classroom.courses.readonly`, `classroom.coursework.me.readonly` | Strictly read-only tracking + 1-tap Turn-In links (never submits coursework) |
| **Google Tasks** | `Off` · `Read` · `Read & Write` | `tasks.readonly`, `tasks` | Lists, creates, and completes tasks (writes confirmation-gated) |
| **Google Drive** | `Off` · `Read only` | `drive.readonly` | Strictly read-only file search & metadata |
| **Google Docs** | `Off` · `Read` · `Read & Write` | `documents.readonly`, `documents` | Reads flattened headings/tables; creating docs confirmation-gated |
| **Google Sheets** | `Off` · `Read` · `Read & Write` | `spreadsheets.readonly`, `spreadsheets` | Blocks writes to internal WorkEnvoy storage Sheet (`FORBIDDEN_SPREADSHEET`); appends confirmation-gated |
| **Google Contacts** | `Off` · `Read only` | `contacts.readonly` | Strictly read-only People lookup |
| **Google Slides** | `Off` · `Read only` | `presentations.readonly` | Strictly read-only slide text, tables, and speaker notes |

> **Security & provider notes:** Incremental OAuth defaults `/oauth/login` and `/oauth/authorize` to minimal read-only scopes until expanded; public compliance pages live at **`/privacy`** and **`/terms`**; self-service wipe (`DELETE /api/account`) best-effort revokes upstream tokens and purges all 7 D1 tenant tables. Optional **Zoho Mail** (`ZOHO_CLIENT_ID`/`ZOHO_CLIENT_SECRET`) and **Microsoft / Outlook & M365** (`MICROSOFT_CLIENT_ID`/`MICROSOFT_CLIENT_SECRET`) support OAuth sync, Ask AI drafts, human-confirmed replies, and Remote MCP read/draft tools (**unverified live** in CI; university M365 tenants may require Entra ID admin consent). Google Chat’s REST API rejects personal `@gmail.com` accounts. **WhatsApp** remains out of scope.

---

## Architecture & Speed

Moving the runtime from **Google Apps Script + Google Sheets** to **Cloudflare Workers + D1 SQLite** eliminates cold-start and full-sheet lock overhead:

| Metric | Legacy Apps Script + Sheets | Cloudflare Workers + D1 (`dist/edge/worker.mjs`) |
| :--- | :--- | :--- |
| Bundle size (`v4.0.0`) | `Code.gs` 1.07 MB + `Index.html` 188 KB | **`1404.1 KiB` raw / `355.4 KiB` gzipped** |
| Worker startup time | N/A | **58 ms** (live Cloudflare deploy) |
| `POST /api/rpc` `task.create` | ~1.5–3.5 s (lock + full sheet) | **1.63 ms** local (`d1-load 0.12 ms`, `app 0.44 ms`, `d1-flush 0.17 ms`)* |
| `POST /api/rpc` `state.get` | ~1.0–2.5 s | **1.19 ms** local* |
| `POST /mcp` `workenvoy_list_tasks` | N/A | **0.42–0.70 ms** local* |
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
npm run edge:dev     # Edge Worker + live SSE + OAuth 2.1 + /mcp on http://127.0.0.1:8787
npm run mcp          # Local stdio MCP server (demo mode)
```

### 2. 1-Click Cloudflare Deploy (₹0 Workers + D1)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Anubhav-Sharma888/WorkEnvoy)

**Zero-terminal 1-Click flow:**
1. Click **Deploy to Cloudflare** above — Cloudflare reads the committed [`wrangler.jsonc`](wrangler.jsonc) + [`.dev.vars.example`](.dev.vars.example), automatically provisions your free D1 SQLite database, and applies `migrations/0001_init.sql`.
2. WorkEnvoy automatically infers `WORKENVOY_BASE_URL` from your deployed Worker URL and auto-bootstraps its **AES-256-GCM encryption master key** and **ES256 Web Push VAPID keys** in D1 on first boot (zero manual keygen required).
3. Open your new Worker URL — WorkEnvoy opens the guided **`/setup`** checklist page with your exact copy-paste **Google Redirect URI** (`https://<your-worker>.workers.dev/oauth/google/callback`) and step-by-step instructions to paste `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` into Cloudflare Secrets.
4. **First sign-in claims ownership automatically** in `self_hosted` mode — zero `OWNER_EMAIL` editing needed; all subsequent Google accounts are fail-closed rejected.

> **Eliminate 7-Day Weekly Sign-In (₹0, 2 Minutes):** Google OAuth apps left in **Testing** mode expire refresh tokens every 7 days. In Google Cloud Console → **Google Auth Platform → Audience**, click **Publish App** (`Testing` → `In production`, **unverified**, **₹0** — no CASA audit required). Your personal/beta accounts will stay signed in permanently; on first sign-in simply click **Advanced → Go to WorkEnvoy (unsafe)** on Google's standard unverified-app warning screen.

#### Running Both: Shared Beta (Option A) + Self-Hosted (Option B)

The public GitHub repository ships with `WORKENVOY_MODE = "self_hosted"` in `wrangler.jsonc` so unlimited public users can 1-click self-host their own free instance. If you also want to host a **Shared Beta** for friends or teammates on your own deployed Worker:
- Set `WORKENVOY_MODE = "beta_multi_tenant"` (and `MAX_BETA_TENANTS = "100"`) in your Worker's Cloudflare dashboard variables (or local `wrangler.toml`).
- Keep **`OWNER_EMAIL`** set to your own Google email so **only you** use the Worker's `GEMINI_API_KEY` server default, while up to **100 beta users** get isolated D1 tenant data and plug in their own free BYOK key in **Settings → AI & Keys → Encrypted Vault**.

**Interactive Guided Setup (`npm run setup`):**

```sh
npm ci --ignore-scripts
npm run setup        # Interactive 6-step Cloudflare Workers + D1 setup (or --check / --dry-run)
```

**Or deploy manually with Wrangler** (from [`wrangler.template.toml`](wrangler.template.toml)):

```sh
cp wrangler.template.toml wrangler.toml
# Replace REPLACE_WITH_YOUR_D1_DATABASE_ID, WORKENVOY_BASE_URL, and OWNER_EMAIL
npx wrangler d1 create workenvoy-db
npx wrangler d1 execute workenvoy-db --remote --file=migrations/0001_init.sql
npx wrangler secret put WORKENVOY_MASTER_KEY
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET

# Optional: Live Web Push VAPID notifications (Desktop & Mobile Chrome / iOS 16.4+ PWAs; not Android APK WebView)
node scripts/generate-vapid.mjs
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT          # e.g. mailto:you@example.com

# Optional: Android App Links verification (/.well-known/assetlinks.json + /oauth/android-callback)
#   npx wrangler secret put ANDROID_APP_CERT_SHA256   # comma-separated uppercase XX:YY:... SHA-256 fingerprints
#   Set GitHub Actions variable WORKENVOY_APP_LINK_HOST to your bare Worker hostname for APK builds

# Optional: Zoho Mail OAuth (full parity: sync, Ask AI drafts, human-confirmed send, Remote MCP read/draft)
#   npx wrangler secret put ZOHO_CLIENT_ID
#   npx wrangler secret put ZOHO_CLIENT_SECRET

# Optional: Microsoft / Outlook & M365 OAuth (Personal + University/Work Entra ID)
#   npx wrangler secret put MICROSOFT_CLIENT_ID
#   npx wrangler secret put MICROSOFT_CLIENT_SECRET

# Use `npm run deploy` (`wrangler deploy --config wrangler.toml`) so local wrangler.toml never collides with committed wrangler.jsonc
npm run build:edge && npm run deploy
```

Follow [docs/deploy-cloudflare-free.md](docs/deploy-cloudflare-free.md) for both:
- **`self_hosted` (Option B):** Unlimited public users running their own free Worker + GCP project (**₹0 CASA cost**, first sign-in auto-claims ownership or locks to `OWNER_EMAIL`).
- **`beta_multi_tenant` (Option A):** One hosted instance for up to `100` users with isolated D1 data + BYOK keys.

> **Tip for existing Gmail accounts:** Reconnect an existing Gmail account once from **Accounts** to grant `gmail.compose` so Chat-created drafts sync straight into Gmail's **Drafts** folder.
>
> **Release Versioning:** Bump `package.json`, `src/edge/worker.ts`, `src/mcp/remote.ts`, `android/app/build.gradle`, `docs/deploy-cloudflare-free.md`, and `README.md` atomically with `node scripts/bump-version.mjs 6.0.0 26`.

### 3. Legacy Google Apps Script Deployment

See [docs/setup.md](docs/setup.md) and [Gate 5 live record](docs/gate5-record.md). Built outputs live in `dist/apps-script/{Code.gs,Index.html,appsscript.json}`.

---

## Remote MCP & AI Clients

Connect **Antigravity**, **Gemini CLI**, **Claude**, or **ChatGPT** to your live `/mcp` URL (`https://<your-worker>.workers.dev/mcp` or `http://127.0.0.1:8787/mcp`). Full copy-paste configs are in [docs/deploy-cloudflare-free.md](docs/deploy-cloudflare-free.md#connecting-remote-mcp-clients-mcp).

- **Core tools (21):** `workenvoy_workspace_summary`, `workenvoy_list_accounts`, `workenvoy_plan_connection`, `workenvoy_list_tasks`, `workenvoy_get_task`, `workenvoy_create_task`, `workenvoy_update_task`, `workenvoy_complete_task`, `workenvoy_categorize_task`, `workenvoy_list_sources`, `workenvoy_list_calendars`, `workenvoy_add_to_calendar`, `workenvoy_list_drafts`, `workenvoy_create_reply_draft`, `workenvoy_list_routes`, `workenvoy_preview_route`, `workenvoy_save_route`, `workenvoy_list_activity`, `workenvoy_sync_now`, `workenvoy_run_agent`, `workenvoy_update_settings`.
- **Google Workspace tools (11):** `workenvoy_list_google_tasklists`, `workenvoy_list_google_tasks`, `workenvoy_create_google_task`, `workenvoy_complete_google_task`, `workenvoy_search_drive`, `workenvoy_read_doc`, `workenvoy_create_doc`, `workenvoy_read_sheet`, `workenvoy_append_sheet_row`, `workenvoy_search_contacts`, `workenvoy_read_slides`.
- **Live parity tools (10):** `gmail_list_live`, `gmail_read_live`, `gmail_read_thread_live`, `gmail_read_attachment`, `gmail_create_draft`, `classroom_list_live`, `calendar_list_events_live`, `calendar_upsert_event_live`, `schedule_task_list`, `schedule_task_create`.
- **Zoho Mail tools (3):** `zoho_list_messages_live`, `zoho_read_message_live`, `zoho_create_draft` (read & draft-only on `/mcp`).
- **Microsoft / Outlook & M365 tools (3):** `outlook_list_messages_live`, `outlook_read_message_live`, `outlook_create_draft` (read & draft-only on `/mcp`).
- **Intentionally absent:** `send_email` / `draft.send` (human approval required inside WorkEnvoy).

---

## Mobile App & PWA

WorkEnvoy offers **two ways** to run cleanly on your phone:

1. **Android APK ([`v6.0.0`](https://github.com/Anubhav-Sharma888/WorkEnvoy/releases/tag/v6.0.0), `versionCode 26`):**
   - Download `WorkEnvoy-android-release.apk` (and `SHA256SUMS.txt`) from [GitHub Releases](https://github.com/Anubhav-Sharma888/WorkEnvoy/releases/tag/v6.0.0) (built with R8 minification & resource shrinking via [`.github/workflows/android-apk.yml`](.github/workflows/android-apk.yml)).
   - Hardened WebView (`setAllowFileAccess(false)`, origin-locked `WorkEnvoyNative` bridge, strict `https://` allowlist with no userinfo), Android 16 edge-to-edge insets (`targetSdk 36`), **verified HTTPS Android App Links** (`/.well-known/assetlinks.json` + `/oauth/android-callback` with `no-store`/`no-referrer` safe fallback, configured via build-time **`WORKENVOY_APP_LINK_HOST`**) alongside `workenvoy://auth` fallback, Keystore AES-256-GCM token storage, `refreshSession()` retry-on-401 recovery, and `usesCleartextTraffic="false"`.
   - **Signed Release Secrets (required for `v*` tag releases):** `ANDROID_RELEASE_KEYSTORE_B64`, `WORKENVOY_KEYSTORE_PASSWORD`, `WORKENVOY_KEY_ALIAS`, `WORKENVOY_KEY_PASSWORD` (plus optional repository variable **`WORKENVOY_APP_LINK_HOST`** for verified App Links).
   - *Note:* Web Push notifications are **not** supported inside the Android APK WebView — use the installed PWA for push alerts.
2. **Installable PWA (Android Chrome & iOS 16.4+ Safari):**
   - Open your deployed Cloudflare Worker URL on your phone and tap **Add to Home Screen / Install WorkEnvoy** — powered by `/manifest.webmanifest`, offline-safe **`workenvoy-shell-v6`** `/sw.js` (with `push` & `notificationclick` handlers), and `/icon.svg`.

---

## Verification & Benchmarks

Verified on `v5.1.0`:

```sh
npm run check:docs   # PASS — 7 docs verified, 0 broken links, 0 mojibake, v5.1.0, 48 MCP tools, 29/29 RPCs documented
npm run typecheck    # PASS — 0 errors
npm test             # PASS — 58/58 files, 577/577 Vitest tests
npm run build        # PASS — Apps Script + web bundle (0 secret/edge/demo leaks)
npm run build:edge   # PASS — dist/edge/worker.mjs (1602.1 KiB raw / 408.6 KiB gzipped)
npm run test:browser # PASS — 13/13 specs, 72/72 Playwright tests (incl. 28/28 axe-core WCAG AA scans)
```

---

## Documentation Index

| Document | Contents |
| :--- | :--- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 12-layer system architecture, Mermaid flow & sequence diagrams, and ADR-001 through ADR-007 |
| [SECURITY.md](SECURITY.md) | Threat model, data boundaries, honest Security Control Matrix, and audit disclosure |
| [docs/rpc-reference.md](docs/rpc-reference.md) | Authoritative reference for all Edge & `AppService` RPC commands and companion HTTP/SSE routes |
| [DESIGN.md](DESIGN.md) | Haven v4.0 design system tokens, WCAG contrast floor, and spatial architecture |
| [CHANGELOG.md](CHANGELOG.md) | Release history from `v2.3.1-hotfix` through `v6.0.0` |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Developer onboarding, local OAuth setup, test/a11y/Android/doc gates, and PR checklist |
| [docs/deploy-cloudflare-free.md](docs/deploy-cloudflare-free.md) | ₹0 Cloudflare Workers + D1 setup, VAPID Web Push, Android App Links & MCP client configs |
| [docs/user-guide.md](docs/user-guide.md) | Complete step-by-step end-user handbook (setup, 9 apps, AI agent, MCP, mobile, FAQ) |
| [docs/ai-agent-design.md](docs/ai-agent-design.md) | BYOK AI architecture, prompt-injection boundaries, safety rules |
| [docs/multi-account-and-mcp.md](docs/multi-account-and-mcp.md) | Multi-account OAuth guide, edu accounts, local stdio MCP & Antigravity plugin |
| [docs/setup.md](docs/setup.md) | Google Cloud OAuth & Apps Script Properties setup |
| [docs/gate5-record.md](docs/gate5-record.md) | Live Gate 5 verification evidence on Apps Script Version 7 |

---

## Privacy, Security & Scope

- **No committed credentials** — API keys, VAPID private keys & OAuth tokens stay strictly in encrypted D1 `tenant_secrets` (AES-256-GCM) or Cloudflare Worker secrets; local `wrangler.toml` with live `database_id` is never committed.
- **No silent billing or paid fallback** — free-tier AI requires explicit confirmation; managed PAYG is roadmap-only; weekly paid spend cap is enforced atomically in INR/USD.
- **No autonomous sends** — sending real email always requires explicit owner confirmation matching the exact recipient, subject, body, and version (with `DRAFT_DIVERGED` protection against external Gmail edits), and 6 write tools require confirmation cards.
- **Strict attachment & prompt-injection isolation** — `gmail_read_attachment` performs bounded text extraction only (`attachedInline: false` for binary PDFs/images) and passes untrusted external data through boundary sanitization (plus opt-in tool-less Dual-LLM Strict Quarantine Reader).
- **Zero `innerHTML` & strict URL sanitization** — all assistant markdown, cards, and UI elements render safely via DOM nodes (`createElement` / `textContent`), rejecting non-`https://` and embedded-userinfo URLs.
- **Excluded providers** — WhatsApp is out of scope.
