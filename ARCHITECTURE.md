# WorkEnvoy Architecture

This document is the authoritative architectural reference for **WorkEnvoy** (Edge Platform `v4.x`, Haven v4.0 UI). It describes all 12 runtime layers, trust boundaries, data flows, and Architecture Decision Records (ADRs).

---

## System Overview

WorkEnvoy is a chat-first, tenant-isolated personal workspace assistant built on **Cloudflare Workers + D1 SQLite** (with an optional local Node adapter and legacy Google Apps Script build target). It connects multiple **Google Workspace** (9 apps) and **Zoho Mail** accounts, executes **11-provider BYOK AI** turns with true SSE token streaming, exposes **43 OAuth 2.1 Remote MCP tools**, and enforces strict **human-in-the-loop approval** before every irreversible action.

```mermaid
flowchart TD
    subgraph Clients["Clients (Zero-innerHTML UI & MCP)"]
        WEB["Web / PWA Shell\n(Haven v4.0 + sw.js)"]
        AND["Android 16 App\n(Hardened WebView + Keystore + App Links)"]
        MCP_C["Remote MCP Clients\n(Antigravity, Gemini CLI, Claude, ChatGPT)"]
        STDIO["Local Stdio MCP\n(src/mcp/server.ts)"]
    end

    subgraph Edge["Cloudflare Worker Edge (src/edge/)"]
        ROUTER["HTTP Router & Auto-Bootstrap\n(worker.ts + bootstrap.ts)"]
        OAUTH["OAuth 2.1 + PKCE Server\n(oauth21.ts + oauth/*)"]
        RPC["Workspace RPC & Guarded Routes\n(/api/rpc, /api/drafts/send, /api/account, /api/push/*)"]
        SSE["SSE Agent Stream\n(/api/agent/stream + ai-stream.ts)"]
        RMCP["Streamable HTTP Remote MCP\n(/mcp, 43 tools)"]
        CRON["10-Min Cron Scheduler\n(cron.ts + routines.ts + sync.ts + gc.ts)"]
        APP["Shared AppService Core\n(src/app/service.ts + domain services)"]
    end

    subgraph Storage["Cloudflare D1 SQLite (migrations/0001_init.sql)"]
        RECORDS[("records\n(tenant_id, kind, id, version)")]
        VAULT[("tenant_secrets\n(AES-256-GCM + AAD)")]
        AUTHDB[("oauth_* & mcp_sessions\n(SHA-256 hashes only)")]
        BOOT[("bootstrap_config & rate_limits")]
    end

    subgraph External["External Providers & Services"]
        GOOGLE["Google Workspace APIs\n(9 apps: Gmail, Cal, Classroom, Tasks, Drive, Docs, Sheets, Contacts, Slides)"]
        ZOHO["Zoho Mail Regional APIs\n(Multi-region OAuth, Sync, Draft & Confirmed Send)"]
        LLM["11 BYOK AI Providers\n(Gemini, OpenAI, Anthropic, Groq, OpenRouter, DeepSeek, Mistral, xAI, Together, Fireworks, Custom HTTPS)"]
        PUSH["Web Push Endpoints\n(RFC 8292 ES256 + RFC 8291 aes128gcm)"]
    end

    WEB --> ROUTER
    AND --> ROUTER
    MCP_C --> RMCP
    STDIO --> APP

    ROUTER --> OAUTH
    ROUTER --> RPC
    ROUTER --> SSE
    ROUTER --> RMCP
    RPC --> APP
    RMCP --> APP
    CRON --> SSE
    CRON --> PUSH

    OAUTH --> AUTHDB
    OAUTH --> VAULT
    RPC --> RECORDS
    RPC --> VAULT
    SSE --> RECORDS
    SSE --> VAULT
    ROUTER --> BOOT

    OAUTH --> GOOGLE
    OAUTH --> ZOHO
    RPC --> GOOGLE
    RPC --> ZOHO
    SSE --> GOOGLE
    SSE --> ZOHO
    SSE --> LLM
    RPC --> PUSH
```

---

## The 12 Architectural Layers

### 1. Frontend Architecture (`src/ui/` — `app/` · `views/` · `components/` · `services/`)

- **Zero-framework DOM rendering:** Built in strict TypeScript and bundled by esbuild without React/Vue runtime overhead. All HTML rendering uses `document.createElement` and `textContent` (enforced by CI static hygiene: zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval(`, or `new Function(`).
- **App Shell & State (`src/ui/app/`, `src/ui/main.ts`):** Application state store, view routing, shell chrome orchestration, and typed UI error formatting (`app-state.ts`, `ui-error.ts`).
- **Modular Haven v4.0 Stylesheets (`src/ui/styles/`):** Layered CSS (`01-tokens.css` through `07-mobile.css`) defining Morning Mist light mode, Deep Fjord dark mode, 7-step `rem` typography, WCAG `>= 3:1` input borders, and zero gradients/glows. See [DESIGN.md](DESIGN.md).
- **Views (`src/ui/views/`):** Focused view modules for Today (`dashboard.ts`), Ask AI (`chat-view.ts`), Approval Controller (`approval-controller.ts`), Task Triage (`tasks.ts`), Drafts & Replies (`replies.ts`), Scheduled Routines (`routines.ts`), Accounts (`accounts.ts`), Settings (`settings-view.ts`), Routing & Activity (`activity-routing.ts`), AI Usage & BYOK Vault (`ai-usage-panel.ts`), and Guided Setup (`setup-checklist.ts`).
- **Components (`src/ui/components/`):** Approval & tool-trace cards (`action-cards.ts`), 11-provider AI catalog (`ai-catalog.ts`), `Ctrl/Cmd+K` Command Palette (`command-palette.ts`), composer account/prompt popovers (`composer-popovers.ts`), safe DOM utilities (`dom-helpers.ts`), zero-`innerHTML` markdown renderer (`markdown.ts`), stale-while-revalidate state cache (`swr-cache.ts`), usage ring (`usage-ring.ts`), and voice punctuation formatter (`voice-format.ts`).
- **Services & Transport (`src/ui/services/`, `src/ui/rpc-client.ts`, `src/ui/edge-shim.ts`):** Client streaming controller (`services/agent-stream.ts`), unified RPC caller (`call()`), and SSE client (`streamAgent()`) supporting Cloudflare Edge (`/api/rpc`, `/api/agent/stream`), Android WebView Keystore Bearer injection + single-retry `refreshSession()` on `401`, local demo mode, and legacy Google Apps Script `google.script.run`.

### 2. AppService Layer (`src/app/service.ts` & Domain Services)

- **Shared business core:** `AppService` provides deterministic, Zod-validated command handling shared across Edge Workers, local demo preview, local stdio MCP, and legacy Apps Script.
- **Domain modules:**
  - `src/tasks/` (`task-service.ts`, `triage.ts`, `deadlines.ts`, `correlate.ts`) — task lifecycle, source correlation, category training, and deadline extraction.
  - `src/conversations/` (`conversations.ts`, `drafts.ts`) — versioned conversations, messages, and reply drafts.
  - `src/replies/` (`policy.ts`, `send.ts`) — exact-version send policy and durable pending-send lock.
  - `src/routing/` (`rules.ts`, `reconcile.ts`, `reminders.ts`) — priority-ordered calendar routing rules, dry-run previews, and bounded calendar reconciliation with durable leases.
  - `src/sync/` (`scheduler.ts`, `imports.ts`, `budgets.ts`) — bounded import scheduling.
  - `src/storage/` (`record-store.ts`, `exports.ts`, `sheets-store.ts`) — `RecordStore` abstraction and credential-free JSON export/import with preview-before-apply safety.
- **Transactional consistency:** Mutations execute inside `RecordStore.atomic()` with optimistic version checks, committing data changes and activity entries together.

### 3. Edge Worker Backend (`src/edge/`)

- **Entry & Router (`src/edge/worker.ts`):** Handles `fetch()` and `scheduled()` events. Runs `resolveEffectiveEnv()` on every request to resolve base URL, master key, VAPID keys, and `self_hosted` owner status without leaking secrets.
- **Modular Route Handlers (`src/edge/routes/`):**
  - `static.ts` — embedded UI HTML with SHA-256 CSP script hashes and weak ETag (`304`), `/boot.js`, `/sw.js`, `/manifest.webmanifest`, `/icon.svg`, `/api/health`, `/privacy`, `/terms`, `/.well-known/assetlinks.json`.
  - `setup-page.ts` — public `/setup` guided checklist and `/api/setup/status` readiness JSON (zero secrets exposed).
  - `agent-stream.ts` — `POST /api/agent/stream` SSE streaming endpoint.
  - `send-routes.ts` — `POST /api/drafts/send` cookie-only human-confirmed email send route and shared `executeConfirmedDraftSend()`.
  - `account-routes.ts` — `DELETE /api/account` self-service tenant wipe + best-effort upstream token revocation.
  - `push-routes.ts` — `GET /api/push/status`, `POST|DELETE /api/push/subscribe`, `POST /api/push/test`.
  - `compliance.ts` — Privacy Policy, Terms of Service, `assetlinks.json` builder, offline-safe service worker generator, and batched 7-table `deleteTenantData()`.
- **Selective D1 Loading, Policies & Telemetry (`src/edge/state-kinds.ts`, `src/edge/policies/`, `src/edge/telemetry.ts`, `src/edge/runtime.ts`):** Uses `EdgeD1Store.loadKinds()` for lightweight RPCs (`routine.list`, `ai.usage.get`) and `projectFullState()` (`ALL_STATE_KINDS`, 19 kinds) whenever returning `UiState` to prevent partial-state wipes. Centralizes authorization policy checks (`policies/authorization.ts`) and emits `Server-Timing` (`d1-load`, `app`, `d1-flush`).
- **Local Node Dev Adapter (`src/edge/node-server.ts`):** Wraps the Worker handler with `InMemoryD1Database` and live `text/event-stream` passthrough for offline development (`npm run edge:dev`).

### 4. D1 + Encrypted Vault Schema (`migrations/0001_init.sql`, `src/edge/d1-store.ts`)

All persistent state resides in 10 Cloudflare D1 (SQLite) tables:

| Table | Purpose | Isolation & Security |
| --- | --- | --- |
| `tenants` | Registered user accounts (`tenant_id`, unique `email`) | Primary tenant identity boundary |
| `records` | Versioned JSON documents `(tenant_id, kind, id, version)` | Optimistic CAS (`WHERE version = ?`), chunked `db.batch()` (50 rows/chunk) with multi-chunk preflight |
| `tenant_secrets` | Per-tenant encrypted OAuth grants & BYOK AI keys | AES-256-GCM ciphertext, 96-bit random IV, AAD `tenant_id\0key`, optional `v1:<keyId>:` prefix |
| `oauth_clients` | Dynamically registered OAuth 2.1 MCP clients | Validated redirect URIs & public PKCE metadata |
| `oauth_auth_codes` | Short-lived OAuth authorization codes (5 min TTL) | SHA-256 `code_hash` PK, single-use `consumed_at` |
| `oauth_tokens` | Issued access (1 h), refresh (30 d), and session (30 d) tokens | SHA-256 `token_hash` PK, `family_id` rotation tracking |
| `oauth_pending_google` | Short-lived upstream Google/Zoho OAuth state (10 min TTL) | SHA-256 `state_hash` PK + PKCE verifier |
| `mcp_sessions` | Active Remote MCP session IDs (24 h TTL) | Tenant-scoped (`tenant_id`) |
| `rate_limits` | Fixed-window rate-limit counters & cron round-robin cursor | Atomic per-bucket rate enforcement |
| `bootstrap_config` | Auto-bootstrapped master key, VAPID pair, & claimed first owner | `INSERT OR IGNORE` race-safe singleton rows |

Expired OAuth codes, revoked/expired tokens, pending states, and stale MCP sessions are pruned automatically on every cron tick by `src/edge/gc.ts`.

### 5. OAuth 2.1 + PKCE + Refresh Rotation (`src/edge/oauth21.ts`, `src/edge/oauth/*`)

- **Discovery & Registration:** Implements RFC 9728 (`/.well-known/oauth-protected-resource`), RFC 8414 (`/.well-known/oauth-authorization-server`), RFC 7591 Dynamic Client Registration (`POST /oauth/register`), and RFC 7009 Token Revocation (`POST /oauth/revoke`).
- **Mandatory PKCE S256:** Every authorization flow requires `code_challenge_method=S256` and constant-time challenge verification (`timingSafeEqual`).
- **Refresh Token Rotation & Reuse Detection:** Exchanging a refresh token revokes the old hash and issues a new token in the same `family_id`. Presenting an already-revoked refresh token triggers **entire-family revocation** to contain token theft.
- **Hosting Modes:**
  - `self_hosted`: Locks sign-in to `OWNER_EMAIL` (or atomically claims the first Google account into `bootstrap_config` via `claimFirstOwnerIfUnclaimed()` when `tenants` is empty). All other accounts fail closed.
  - `beta_multi_tenant`: Allows up to `MAX_BETA_TENANTS` (default `100`) isolated tenants; only `OWNER_EMAIL` may use Worker-level default AI keys while beta tenants supply their own BYOK vault keys.
- **Session vs. Dynamic MCP Client Distinction:** Browser sessions use `HttpOnly; Secure; SameSite=Lax` cookies (`__Host-` / `orbitdesk_session`) paired with same-origin CSRF checks on `POST`/`DELETE`. First-party Android uses the pre-registered `orbitdesk-android` PKCE client. Dynamic MCP Bearer tokens are strictly barred from `SESSION_ONLY_RPC_COMMANDS`, `/api/drafts/send`, `/api/account`, and `/api/push/*`.

### 6. Google & Zoho Provider Integrations

- **Google Workspace (`src/edge/google-async.ts`, `src/edge/google/*`, `src/providers/*`):**
  - 9 apps with least-privilege incremental OAuth scopes: Gmail, Calendar, Classroom, Tasks, Drive, Docs, Sheets, Contacts, and Slides.
  - **Strict Read-Only:** Classroom, Drive, Contacts, and Slides never expose write scopes or mutating endpoints.
  - **Safe Gmail Attachments (`src/edge/attachments.ts`):** Bounded text extraction only (`2 MB` raw cap, `24 KB` extracted text cap, pure-Web `DecompressionStream` `.docx` extraction, `attachedInline: false` for binary PDFs/images).
  - **Calendar & Sheets Guards:** Calendar writes verify `writable === true` and `accessRole` in `['owner', 'writer']`, reject guests/conferencing/recurrence, and use `If-Match: etag` on patches. Sheets appends block writes to internal `STORAGE_SPREADSHEET_ID` (`FORBIDDEN_SPREADSHEET`).
- **Zoho Mail (`src/providers/zoho-mail.ts`, `src/edge/zoho-async.ts`, `src/edge/oauth/zoho-routes.ts`):**
  - Supports regional Zoho data centers with strict host allowlisting (`zohoHostAllowed`) and 2 MB bounded response reading.
  - Full parity as of `v4.3.0`: OAuth account linking, background inbox sync (`syncTenantAsync`), live Ask AI + Remote MCP read/draft tools (`zoho_list_messages_live`, `zoho_read_message_live`, `zoho_create_draft`), and human-confirmed send (`sendZohoConfirmedMessageAsync`) with durable pending lock and `bodyHash` verification.

### 7. Multi-Provider AI Abstraction (`src/ai/*`, `src/edge/agent/*`, `src/edge/ai-keys.ts`, `src/edge/ai-usage.ts`)

- **11 Supported Providers:** Gemini, OpenAI, Anthropic (Claude), Groq, OpenRouter, DeepSeek, Mistral, xAI (Grok), Together AI, Fireworks AI, and Custom HTTPS OpenAI-compatible endpoints (SSRF-validated via `validateCustomBaseUrl()`).
- **Per-Tenant Encrypted BYOK Vault (`ai-keys.ts`):** Stores 1–5 comma/newline-separated keys per provider in `tenant_secrets` (`ai_keys:<provider>`) for automatic `429`/`503` key-pool rotation, plus explicit `free` vs `byok_payg` billing tier confirmation (zero silent paid fallback).
- **Failover & Model Resilience (`agent/ai-provider.ts`):** Supports `AI_FALLBACK_PROVIDERS` (constrained to the same confirmed billing tier), Gemini 3 `thoughtSignature` preservation, `v1beta` tool-schema sanitization, and sticky Gemini `502`/`503` capacity fallback across multi-round tool calls.
- **Usage Ledger & Atomic Weekly Spend Cap (`ai-usage.ts`):** Extracts real provider token counts into bounded D1 buckets (`ai_usage_daily` max 45, `ai_usage_monthly` max 24, `ai_usage_weekly` max 16) and enforces atomic weekly paid spend caps in INR (`₹`) or USD (`$`) with milestone alerts.
- **Context Compaction & Quarantine (`compaction.ts`, `agent/quarantine.ts`):** Compacts long threads keeping the 12 most recent messages, bounds each turn to `MAX_AGENT_ROUNDS` and `MAX_AGENT_SUBREQUESTS = 35` (safely below Cloudflare's 50-subrequest free cap), and offers an opt-in tool-less (`tools: []`) Dual-LLM Strict Quarantine Reader for untrusted external bodies.

### 8. Local & Remote MCP (`src/mcp/server.ts`, `src/mcp/remote.ts`)

- **Local Stdio MCP (`src/mcp/server.ts`):** JSON-RPC 2.0 over stdin/stdout (logs strictly to stderr) with two offline modes: `--demo` (simulated sample workspace) and `--export <file>` (strictly read-only credential-free JSON export snapshot). Exposes 13 tools and 2 resources (`orbitdesk://workspace/summary`, `orbitdesk://workspace/accounts`).
- **Remote Streamable HTTP MCP (`src/mcp/remote.ts`, `src/mcp/remote/tool-schemas.ts`):**
  - Supports MCP protocol revisions `2025-03-26` and `2024-11-05` at `POST /mcp` (JSON-RPC single or max-20 batch) and `DELETE /mcp` (session cleanup); `GET /mcp` returns `405`.
  - Authenticated by OAuth 2.1 Bearer token (`401` + `WWW-Authenticate`), rate-limited to `120 req / 60s` per tenant, and enforces per-tool scopes (`orbitdesk:read`, `orbitdesk:write`, `orbitdesk:sync`).
  - Exposes **43 live tools**: 21 core workspace tools, 11 Google Workspace tools, 8 Google live/schedule tools, and 3 Zoho Mail read/draft tools. Intentionally omits `send_email` / `draft.send`.

### 9. SSE Streaming (`src/edge/ai-stream.ts`, `src/edge/routes/agent-stream.ts`)

- **True upstream token streaming:** Parses upstream SSE chunks from Gemini, Anthropic, and OpenAI-compatible endpoints in real time and forwards frames over a Web `TransformStream` with `Content-Type: text/event-stream; charset=utf-8` and `X-Accel-Buffering: no`.
- **Event protocol:**
  - `trace` — individual tool call execution status & summary
  - `delta` — streamed text chunk (`{ text }`)
  - `round_reset` — signals client to clear interim preamble text between multi-round tool calls while keeping traces, pending actions, and usage
  - `pending_action` — inline `confirm_send_draft`, `confirm_agent_action`, `calendar_event_saved`, or Classroom Turn-In card
  - `usage` — live token/cost usage update
  - `done` — final `{ ok: true, value, state }` payload after D1 flush
  - `error` — secret-scrubbed `{ ok: false, error: { code, message } }` frame
- **Resilience:** Rate-limited (`30 req / 60s` per tenant), supports client `AbortController` cancellation, and falls back transparently to `POST /api/rpc` `agent.run` on non-SSE hosts.

### 10. Scheduled Routines & Cron (`src/edge/cron.ts`, `src/edge/routines.ts`, `src/edge/sync.ts`)

- **10-minute Cloudflare Cron (`*/10 * * * *`):**
  1. Runs `pruneExpiredEdgeRows(DB, now, 200)` to garbage-collect expired auth/session rows.
  2. Selects up to `MAX_CRON_TENANTS = 25` tenants per tick using a persistent round-robin cursor (`CRON_TENANT_CURSOR_KEY`) so no tenant starves in `beta_multi_tenant` mode.
  3. Enforces a shared `MAX_CRON_SUBREQUESTS = 45` cap per tick across all tenants.
  4. Skips tenants with `automationEnabled === false` using minimal 3-kind D1 prefetch.
- **Scheduled Routines (`routines.ts`):** Supports 6 frequencies (`once`, `hourly`, `daily`, `weekdays`, `weekly`, `monthly`) with IANA time zones and per-routine `allowedConnectionIds`. Runs at most 1 due routine per tenant per tick with `readOnlyExternal = true` (external writes blocked except Calendar when explicitly opted in by a human via `allowCalendarWrite`).
- **Sync & Web Push Digests:** When no routine is due, runs `syncTenantAsync()` (round-robin accounts across Gmail, Classroom, Calendar, and Zoho Mail under `MAX_SYNC_SUBREQUESTS = 40`) and sends an optional once-daily Web Push heads-up digest for due tasks and pending drafts.

### 11. Android / PWA + App Links (`android/`, `src/edge/routes/static.ts`, `src/edge/routes/compliance.ts`)

- **Android 16 Native Shell (`compileSdk 36`, `targetSdk 36`, `minSdk 24`):**
  - Modular Java sources in `android/app/src/main/java/com/orbitdesk/app/`: `MainActivity.java`, `OAuthPkceHelper.java`, `TokenVault.java`, `OrbitDeskOriginUtils.java`, `ServerDialog.java`, `VoicePermissionHelper.java`.
  - **Hardened WebView:** `setAllowFileAccess(false)`, `usesCleartextTraffic="false"`, origin-locked `OrbitDeskNative` JS bridge (`isNative`, `getSessionToken`, `refreshSession`, `openAuth`, `signOut`, `setThemeMode`), strict `https://` allowlist rejecting userinfo URLs.
  - **Keystore Token Vault (`TokenVault.java`):** Encrypts OAuth access/refresh tokens at rest using Android Keystore AES-256-GCM.
  - **Verified HTTPS App Links:** Configured at build time via `ORBITDESK_APP_LINK_HOST`, backed by `/.well-known/assetlinks.json` (from `ANDROID_APP_CERT_SHA256`) and `/oauth/android-callback` (`Cache-Control: no-store`, `Referrer-Policy: no-referrer`), with `orbitdesk://auth` custom-scheme fallback.
- **Installable PWA:** Served with `/manifest.webmanifest`, `/icon.svg`, and offline-safe Service Worker `/sw.js` (`orbitdesk-shell-v5`, caching static app shell only and strictly bypassing `/api/*`, `/oauth/*`, and `/mcp`), plus pure-WebCrypto RFC 8292 ES256 + RFC 8291/8188 `aes128gcm` Web Push (`src/edge/push-send.ts`).

### 12. Security Boundaries

- **Per-Tenant Data & Cryptographic Isolation:** Every D1 SQL query scopes by `tenant_id`; every `tenant_secrets` entry binds `tenant_id\0key` as AES-GCM AAD.
- **Human-Only Privilege Boundary:** Dynamic MCP Bearer tokens can never execute `SESSION_ONLY_RPC_COMMANDS` (`draft.send`, `agent.action.confirm`, `ai.key.*`, `ai.usage.budget.save`, `ai.usage.week.reset`, `ai.usage.alerts.dismiss`, `routine.save|delete|runNow`, `memory.*`), `/api/drafts/send`, `/api/account`, or `/api/push/*`.
- **Prompt-Injection Isolation:** External Gmail, Zoho, Outlook/M365, attachment, Classroom, and Calendar payloads are tagged `untrustedExternalData: true`, wrapped with boundary sanitization (`sanitizeUntrustedText` / `stripControlAndBoundaryMarkers`), isolated from inline binary forwarding (`attachedInline: false`), optionally distilled via a tool-less Quarantine Reader, and can never bypass confirmation gates.
- **Transport, CSP & Secret Redaction:** Strict security headers (`HSTS`, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, SHA-256 `script-src` CSP), SSRF allowlists for custom AI/Zoho/Microsoft/push URLs, and `scrubKey()` redaction on all errors and activity logs.

### 13. 2-Tier Personal Memory & Cross-Chat Recall (`src/shared/memory.ts`, `src/edge/memory.ts`)

- **Tier 1 — Living Profiles (`memory_profiles`):** One `global` profile plus one optional profile per connected account (`<connectionId>`), deterministically capped at `1,500` Markdown chars (`MAX_PROFILE_CHARS`) and exportable as `MEMORY.md` / JSON.
- **Tier 2 — Episodic Recall Ledger (`memory_facts`):** Up to `100` timestamped 1-line facts per tenant (deduplicated by normalized text, FIFO-pruning oldest non-manual facts). Retrieved dynamically per chat by `(keyword/tag match weight * 3) + recencyBoost`, capped at top `5` facts / `800` chars.
- **Recipient-Aware Tone Matching (`v4.8.0`):** `extractMatchedContacts()` matches names/emails in the user query against `keyPeople` entries across allowed profiles, surfacing `## Matched Recipient / Contact Context` even within the same account.
- **Quota Guardrails & Background Router (`v4.8.0`):** Automatic background extraction is capped at `MAX_DAILY_AUTO_EXTRACTIONS = 10` per local day (`memory_meta`) and routed via `resolveBackgroundAiStatus()` to lightweight high-RPD models (`gemini-2.5-flash-lite` or tier-matched `groq`) without ever escalating `free` → `byok_payg`.
- **1-Click "Learn My Voice" & Draft Chips (`v5.0.0`):** `memory.voice.learn` reads only the user's own last 5 `in:sent` Gmail messages (`stripQuotedEmailReply()` removes quoted inbound replies), runs 1 lightweight background-routed call, and updates the account's Tier 1 profile + up to 2 style facts. `draft.refine` rewrites drafts in 1 tap (`shorter`, `formal`, `warmer`, `bullets`) and deterministically logs a `draft_edit` Tier 2 preference fact with 0 extra LLM calls.
- **Full Thread Reading & Outlook Parity (`v4.8.0–v5.1.0`):** `gmail_read_thread_live` reads up to the last 5 messages of a Gmail thread in 1 call (bounded `3,500` chars/message, `12,000` chars/thread). `v5.1.0` adds Microsoft Graph OAuth 2.0 + PKCE (`src/edge/microsoft-async.ts`, `src/edge/oauth/microsoft-routes.ts`) for personal Outlook and institutional Microsoft 365 accounts with 3 new Remote MCP tools (`outlook_list_messages_live`, `outlook_read_message_live`, `outlook_create_draft` — **48 live tools total**, 0 send tools).
- **Strict Account Scoping & Anti-Poisoning:** `buildMemoryPromptBlock()` injects only `'global'` + active conversation `allowedConnectionIds` inside `<USER_MEMORY_PROFILE>`. Background extraction via `ctx.waitUntil(...)` reads strictly from trusted `role: 'user'` messages and explicit user draft edits (`source: 'draft_edit'`) — never untrusted inbound email/Doc/Classroom tool outputs.

---

## Key Sequence Flows

### 1. Google / Zoho / Microsoft OAuth 2.1 + PKCE Account Connect

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as Web / Android UI
    participant Worker as Edge Worker (OAuth 2.1)
    participant D1 as D1 SQLite & Secret Vault
    participant IdP as Google / Zoho OAuth

    User->>UI: Click "Connect Google" or "Connect Zoho" (select scopes/region)
    UI->>Worker: POST /api/rpc (account.connect) or GET /oauth/zoho/link
    Worker->>D1: Store SHA-256(state), PKCE verifier, tenant_id, capabilities in oauth_pending_google (10m TTL)
    Worker-->>UI: Return authorization URL (with S256 code_challenge + state)
    UI->>IdP: Redirect user to Google / Zoho consent screen
    User->>IdP: Approve least-privilege scopes
    IdP-->>Worker: GET /oauth/google/callback or /oauth/zoho/callback?code&state
    Worker->>D1: Lookup & atomically consume SHA-256(state) from oauth_pending_google
    Worker->>IdP: POST token endpoint (code + pkce_verifier + client_secret)
    IdP-->>Worker: access_token + refresh_token + granted scopes
    Worker->>D1: Encrypt grant JSON with AES-256-GCM (AAD: tenantId\0grant:<connId>) in tenant_secrets
    Worker->>D1: Upsert non-secret ConnectionView in records (kind=edge_connections)
    Worker-->>UI: Redirect to workspace (or issue OAuth 2.1 code for Android App Link / MCP PKCE client)
```

### 2. AI Propose -> Human Approve -> Execute

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as Ask AI UI
    participant Stream as POST /api/agent/stream
    participant LLM as BYOK AI Provider
    participant D1 as D1 Store & Vault
    participant Ext as Gmail / Zoho / Google Workspace

    User->>UI: Send prompt (with allowedConnectionIds scope)
    UI->>Stream: POST /api/agent/stream (cookie/Android Bearer)
    Stream->>D1: Load AGENT_STREAM_KINDS + decrypt tenant BYOK keys
    Stream->>LLM: Stream request with scoped tools & untrusted-data boundary prompt
    LLM-->>Stream: Tool call (e.g. calendar_upsert_event_live or gmail_create_draft)
    alt Confirmation-Gated Write Tool (6 tools)
        Stream->>D1: Persist StoredPendingAgentAction (status=pending; force allowCalendarWrite=false)
        Stream-->>UI: SSE event: pending_action (confirm_agent_action)
    else Draft Creation (gmail_create_draft / zoho_create_draft)
        Stream->>Ext: Create remote draft (mode=draft, never send)
        Stream->>D1: Persist versioned ReplyDraft (status=draft)
        Stream-->>UI: SSE event: pending_action (confirm_send_draft)
    end
    LLM-->>Stream: Final summary tokens
    Stream-->>UI: SSE delta* + done (flushed UiState)

    User->>UI: Review human-readable KV summary / full draft body & click Approve
    alt Confirm Agent Write Action
        UI->>Stream: POST /api/rpc (agent.action.confirm, approve=true) [first-party human session only]
        Stream->>Ext: Execute validated write (e.g. writable calendar / Doc / Sheet / Task / Routine)
        Stream->>D1: Mark pending_action executed + record activity
    else Confirm Email Send
        UI->>Stream: POST /api/rpc (draft.send) or POST /api/drafts/send (version + bodyHash + instruction="send")
        Stream->>Ext: Check Gmail DRAFT_DIVERGED (when synced)
        Stream->>D1: Flush durable status="pending" lock BEFORE external send
        Stream->>Ext: Send exact locked message via Gmail / Zoho
        Stream->>D1: Mark status="sent" (or "unknown" on failure — never auto-retry)
    end
    Stream-->>UI: Updated UiState + approved receipt
```

---

## Architecture Decision Records (ADRs)

### ADR-001: Cloudflare Workers + D1 SQLite Over Google Apps Script + Sheets
- **Context:** Legacy Google Apps Script + Google Sheets suffered 1–3.5 s RPC latency, full-sheet lock contention, single-owner limits, and lack of native SSE streaming or OAuth 2.1 endpoints.
- **Decision:** Run the primary WorkEnvoy platform on Cloudflare Workers + D1 SQLite (`migrations/0001_init.sql`) using pure Web Standard APIs (Web Crypto, Fetch, TransformStream), while keeping `AppService` portable for local demo/MCP and legacy Apps Script builds.
- **Consequences:** Sub-10 ms edge RPC execution, clean multi-tenant isolation, native `/mcp` + `/api/agent/stream`, and ₹0 self-hosted deployment on Cloudflare's free tier; requires strict subrequest budgeting (`MAX_AGENT_SUBREQUESTS = 35`, `MAX_SYNC_SUBREQUESTS = 40`, `MAX_CRON_SUBREQUESTS = 45`) to stay below the 50-subrequest free cap.

### ADR-002: OAuth 2.1 + Mandatory S256 PKCE + Refresh Rotation
- **Context:** Remote MCP clients and the Android native app are public clients that cannot safely embed static client secrets.
- **Decision:** Implement an OAuth 2.1 authorization server (`src/edge/oauth21.ts`) requiring S256 PKCE on all authorization code flows, storing only SHA-256 hashes of codes/tokens/states in D1, and rotating refresh tokens with whole-family revocation on reuse.
- **Consequences:** Eliminates plaintext token exposure in D1 and mitigates intercepted-code and refresh-replay attacks; requires clients to persist rotated refresh tokens atomically.

### ADR-003: Mandatory Human Approval Before Irreversible Actions
- **Context:** Untrusted emails, attachments, and Classroom descriptions are prime vectors for indirect prompt injection against tool-using AI agents.
- **Decision:** Forbid autonomous email sending across every layer (Ask AI, Remote MCP, local MCP, scheduled routines). Gate `draft.send` behind first-party human sessions, exact saved version + optional `bodyHash` + `DRAFT_DIVERGED` verification, and durable `pending` send locks. Gate 6 interactive external write tools behind inline `confirm_agent_action` approval cards.
- **Consequences:** Indirect prompt injection cannot silently send emails, mutate Docs/Sheets/Tasks/Calendars, or escalate routine permissions; adds one deliberate human click before side effects.

### ADR-004: Multi-Provider BYOK AI Abstraction with Explicit Tier Gating
- **Context:** Users have diverse free-tier and personal paid API keys across providers and face frequent `429`/`503` rate limits, while accidental paid charges must never occur silently.
- **Decision:** Support 11 AI providers via a unified provider abstraction (`src/ai/provider.ts`, `src/edge/agent/ai-provider.ts`) with per-tenant encrypted multi-key pools, explicit `free` vs `byok_payg` confirmation flags, same-tier failover chains, and an atomic weekly spend cap (INR/USD).
- **Consequences:** Zero vendor lock-in and resilient failover without surprise billing; requires maintaining provider-specific quirk adapters (e.g., Gemini `thoughtSignature` and `v1beta` schema sanitization).

### ADR-005: Server-Sent Events (SSE) Streaming with `round_reset` Boundaries
- **Context:** Multi-round tool-calling agent turns take several seconds; blocking JSON RPCs feel unresponsive, whereas naive streaming concatenates interim "Let me check your inbox..." text into the final answer.
- **Decision:** Stream upstream LLM deltas and tool traces over `POST /api/agent/stream` (`text/event-stream`), emitting `event: round_reset` between tool-calling rounds so clients clear interim text while preserving `toolTraces`, `pendingActions`, and `usage`, with automatic fallback to `POST /api/rpc` `agent.run`.
- **Consequences:** Responsive token-by-token UX with clean final responses and `AbortController` stop support; works natively over HTTP/2 on Cloudflare Workers without WebSocket state complexity.

### ADR-006: Per-Tenant AES-256-GCM Vault Encryption with AAD Binding
- **Context:** OAuth refresh tokens and BYOK AI keys must be encrypted at rest in D1 and protected against cross-tenant or cross-key ciphertext swapping.
- **Decision:** Encrypt every secret in `tenant_secrets` via `EdgeSecretVault` using Web Crypto AES-256-GCM, a fresh 96-bit random IV per write, and Additional Authenticated Data set to `${tenantId}\0${key}` (plus optional `v1:<keyId>:` key-version framing).
- **Consequences:** Compromising a D1 SQL snapshot without `ORBITDESK_MASTER_KEY` yields no plaintext credentials, and ciphertexts cannot be transplanted between tenants or keys. Operators deploying to production should configure `ORBITDESK_MASTER_KEY` as a Cloudflare Worker Secret rather than relying on D1 auto-bootstrap.

### ADR-007: Hardened Android WebView + Installable PWA Dual Mobile Shell
- **Context:** Mobile users need native Android Keystore token persistence and verified OAuth App Links, while iOS and desktop users benefit from zero-install PWA updates and Web Push VAPID alerts.
- **Decision:** Ship both an installable PWA (`/manifest.webmanifest`, offline-safe `orbitdesk-shell-v5` `/sw.js`, Web Push) and a minimal hardened Android 16 WebView shell (`targetSdk 36`, Keystore `TokenVault`, origin-locked `OrbitDeskNative` bridge, verified HTTPS App Links via `/.well-known/assetlinks.json`).
- **Consequences:** Single Haven v4.0 UI codebase across desktop, PWA, and Android with strong native token security; Android WebView cannot receive browser Web Push notifications, so push alerts remain a PWA/desktop feature.
