# Changelog

All notable changes to **WorkEnvoy** are documented in this file. Release history is verified against repository git tags and commits from `v2.3.1-hotfix` through `v6.0.0`.

---

## [6.0.0] — Complete WorkEnvoy Hard Rename (Breaking, Android `versionCode 26`)

### Breaking Changes
- **Full Hard Rename from `OrbitDesk` → `WorkEnvoy` across active code, APIs, Android, MCP & tooling:**
  - **Environment Variables & Secrets:** `ORBITDESK_MODE` → `WORKENVOY_MODE`, `ORBITDESK_BASE_URL` → `WORKENVOY_BASE_URL`, `ORBITDESK_MASTER_KEY` → `WORKENVOY_MASTER_KEY`, `ORBITDESK_KEY_ID` → `WORKENVOY_KEY_ID`, `ORBITDESK_APP_LINK_HOST` → `WORKENVOY_APP_LINK_HOST`, `ORBITDESK_KEYSTORE_*` → `WORKENVOY_KEYSTORE_*` (APK workflow falls back to legacy `ORBITDESK_*` secrets temporarily until renamed in GitHub Settings).
  - **Cookies, Headers & Service Worker:** `orbitdesk_session` → `workenvoy_session`, `orbitdesk_csrf` → `workenvoy_csrf`, `X-OrbitDesk-Confirm` → `X-WorkEnvoy-Confirm`, `orbitdesk-shell-v5` → `workenvoy-shell-v6`.
  - **Remote & Local MCP:** `orbitdesk-remote-mcp` → `workenvoy-remote-mcp`, all `orbitdesk_*` tool names → `workenvoy_*`, OAuth scopes `orbitdesk:read|write|sync` → `workenvoy:read|write|sync`.
  - **Android App:** Package ID `com.orbitdesk.app` → `com.workenvoy.app`, Java package moved to `com/workenvoy/app/`, `OrbitDeskOriginUtils` → `WorkEnvoyOriginUtils`, `OrbitDeskUnitTest` → `WorkEnvoyUnitTest`, JS bridge `OrbitDeskNative` → `WorkEnvoyNative`, custom scheme `orbitdesk://auth` → `workenvoy://auth`.
  - **Plugins & Scripts:** `plugins/orbitdesk/` → `plugins/workenvoy/`, `skills/orbitdesk/` → `skills/workenvoy/`, package name `"orbitdesk"` → `"workenvoy"`.
  - **AI System Prompt & Copy:** Agent now introduces itself as **WorkEnvoy** everywhere across system prompt, tool descriptions, push notifications, demo chat, and OAuth consent pages.
- **Migration Notes:**
  1. Copy your existing `ORBITDESK_MASTER_KEY` value into `WORKENVOY_MASTER_KEY` (to preserve encrypted D1 secrets) and rename `ORBITDESK_MODE` / `ORBITDESK_BASE_URL` → `WORKENVOY_MODE` / `WORKENVOY_BASE_URL` in local `wrangler.toml` before deploying `v6.0.0`.
  2. Re-pair Remote MCP clients (`mcp_config.json`) with updated `workenvoy_*` tool names and `workenvoy:read|write|sync` scopes.
  3. Install the new `WorkEnvoy-android-release.apk` (`com.workenvoy.app`) alongside/replacing the previous package.

---

## [5.1.0] — Microsoft / Outlook & Microsoft 365 Connector (Android `versionCode 25`)

### Added
- **Microsoft Graph OAuth 2.0 + PKCE Client (`src/edge/microsoft-async.ts`):**
  - Supports personal Outlook / Hotmail / Live (`consumers`), university / work Microsoft 365 (`organizations`), and combined (`common`) Entra ID authorities.
  - Strict HTTPS SSRF allowlist (`login.microsoftonline.com` and `graph.microsoft.com`), rejects embedded userinfo and explicit non-default ports, enforces `redirect: 'manual'`, 2 MB response cap, and 12s timeout.
  - Provides `buildMicrosoftAuthorizeUrl`, `exchangeMicrosoftCodeAsync`, `refreshMicrosoftTokenAsync`, `getMicrosoftProfileAsync`, `listMicrosoftMessagesLiveAsync`, `readMicrosoftMessageLiveAsync`, `createMicrosoftDraftAsync` (draft-only), `sendMicrosoftConfirmedMessageAsync` (human-confirmed only), and `listMicrosoftCalendarsAsync`.
- **OAuth Routes, Token Rotation, Sync, Confirmed Send & Disconnect (`src/edge/oauth/microsoft-routes.ts`, `src/edge/oauth/tokens.ts`, `src/edge/sync.ts`, `src/edge/routes/send-routes.ts`, `src/edge/routes/rpc-routes.ts`):**
  - Added `/oauth/microsoft/link` (`GET`/`POST` with CSRF & rate limiting) and `/oauth/microsoft/callback` (`GET` with atomic state consume, encrypted `grant:m_*` vault record, and helpful `AADSTS65001` IT admin consent error page).
  - Automatic refresh-token rotation with `REAUTH_REQUIRED` marking connections `status: 'reconnect'`; background sync imports `ms_*` mail sources and Outlook calendars; confirmed `draft.send` writes durable `pending` lock before calling Graph `/sendMail`; disconnect removes `grant:m_*` unconditionally.
- **3 New Remote MCP & Edge Agent Tools (48 total, 0 send tools):**
  - Added `outlook_list_messages_live`, `outlook_read_message_live`, and `outlook_create_draft` (draft-only) across `src/mcp/remote/tools-live.ts`, `src/mcp/remote.ts`, `src/edge/agent/tool-schemas.ts`, `src/edge/agent/tool-executors.ts`, `src/edge/agent/step-labels.ts`, and `src/edge/agent/prompt.ts`.
- **Accounts UI, Chat Chips, Setup Page & Tests:**
  - Added connected Outlook/M365 cards and the **Connect Outlook / Microsoft 365** card with tenant selector and collapsible **Self-hosting & Institute Setup** guidance in `src/ui/views/accounts.ts`.
  - Added `OUTLOOK · M365` badges & reconnect routing in `src/ui/views/chat-view.ts` and `src/ui/components/composer-popovers.ts`, Outlook-aware copy in `src/ui/views/memory-panel.ts`, Haven `--info-*` styles in `src/ui/styles/07-mobile.css`, and optional `microsoftRedirectUri` on `/setup`.
  - Added `tests/edge/microsoft-outlook.test.ts` (10 unit/integration tests) and Playwright desktop + mobile 390×844 coverage in `tests/browser/wave2b-ui.spec.ts`.

---

## [5.0.0] — 1-Click "Learn My Voice" & 1-Tap Draft Refinement Chips (Android `versionCode 24`)

### Added
- **1-Click "Learn from last 5 Sent emails" (`memory.voice.learn`):**
  - Added per-account button in **Settings → Memory** (`src/ui/views/memory-panel.ts`) using existing `mail.read` permission (no OAuth re-consent required).
  - Reads up to the last 5 `in:sent` Gmail messages, strips quoted inbound replies/forwarded blocks/signatures via `stripQuotedEmailReply()`, and makes **1 lightweight background-routed LLM call** (`gemini-2.5-flash-lite` or tier-matched `groq`) to populate `writingVoice`, `preferences`, and up to 2 style facts.
  - Fails closed with helpful guidance on Zoho, paused/disconnected, or non-`mail.read` accounts.
- **1-Tap Draft Refinement Chips (`draft.refine`):**
  - Added compact **`Shorter`**, **`More formal`**, **`Warmer`**, and **`Bullets`** chips on both `confirm_send_draft` cards in **Ask AI** (`approval-controller.ts`) and the **Drafts** editor (`replies.ts`), with 44px mobile touch targets.
  - Rewrites draft body in 1 call (preserving recipients, subject, dates, and facts), increments draft version (`rephrased: true`), and deterministically logs a Tier 2 `draft_edit` style preference fact with **0 extra LLM calls**.
- **Demo & Apps Script Parity:** Wired `memory.voice.learn` and `draft.refine` into `AppService` (`src/app/service.ts`) for deterministic offline/Playwright verification.

### Security
- Both `memory.voice.learn` and `draft.refine` are enforced as `SESSION_ONLY_RPC_COMMANDS` (never callable by Bearer/MCP tokens), and `stripQuotedEmailReply()` prevents quoted inbound emails from poisoning Sent-mail voice analysis.

---

## [4.8.0] — Quota-Smart AI, Thread Reading & Grounded Prompt Craft (`2225eb5`, Android `versionCode 23`)

### Added
- **Quota Guardrails & High-RPD Background Router (`src/shared/memory.ts`, `src/edge/memory.ts`):**
  - Added daily auto-extraction cap (`MAX_DAILY_AUTO_EXTRACTIONS = 10` per local day via `memory_meta`) so background memory extraction never silently drains free-tier RPD quotas; manual edits in Settings → Memory always cost 0 AI calls.
  - Added `resolveBackgroundAiStatus()` routing background extraction to `gemini-2.5-flash-lite` (when primary is Gemini) or tier-matched `groq` (`llama-3.1-8b-instant`) without ever silently escalating `free` → `byok_payg`.
- **Full Gmail Thread Reading (`gmail_read_thread_live`):**
  - Added `readGmailThreadLiveAsync()` in `src/edge/google/gmail.ts`, registered as the **45th Remote MCP tool** (`orbitdesk:read`, still 0 email-sending tools) and in Edge Agent (`tool-schemas.ts`, `tool-executors.ts`, `step-labels.ts`).
  - Reads up to the last 5 messages in chronological order in 1 call (bounded `3,500` chars/msg, `12,000` chars/thread, attachment manifest + quarantine/sanitization support), reducing multi-round tool calls and saving RPD quota.
- **Recipient-Aware Tone Matching & Grounded Briefing Prompt Craft:**
  - Added `extractMatchedContacts()` in `src/shared/memory.ts` to surface `## Matched Recipient / Contact Context` when the user mentions a person/email from allowed `keyPeople` entries (zero leakage from disabled accounts).
  - Updated `EDGE_AGENT_SYSTEM_PROMPT` to prefer `gmail_read_thread_live` when `threadId` is known and format briefings cleanly under **Action Required**, **Upcoming Deadlines**, and **FYI** with grounded source tags (`[Gmail · Dec 30]`, `[Zoho · Jan 1]`, `[Classroom · Course]`, `[Calendar · Jan 3]`).

---

## [4.7.0] — 2-Tier Personal Memory & Cross-Chat Recall (`bf62187`, Android `versionCode 22`)

### Added
- **2-Tier Zero-Cost Personal Memory Engine (`src/shared/memory.ts`, `src/edge/memory.ts`):**
  - **Tier 1 — Living Profiles (`memory_profiles`):** Global and per-account profiles (Identity, Writing Voice & Sign-off, Key People, Active Projects, Hard Preferences, Notes) deterministically capped at `1,500` Markdown characters and exportable as `MEMORY.md` or JSON.
  - **Tier 2 — Episodic Recall Ledger (`memory_facts`):** Timestamped 1-line facts (deduplicated, `240`-char cap, `100`-fact FIFO cap preserving manual entries) retrieved dynamically by keyword/tag + recency (top `5` facts / `800` chars per chat).
- **Safe Async Learning & Scoped Prompt Injection:**
  - `buildMemoryPromptBlock()` injects only `'global'` + selected conversation `allowedConnectionIds` inside `<USER_MEMORY_PROFILE>`, never leaking disabled accounts and never overriding `SECURITY BOUNDARY`.
  - Background extraction via `ctx.waitUntil(...)` learns strictly from trusted `role: 'user'` messages (gated by `shouldExtractFromUserText()`) and explicit user draft edits (`source: 'draft_edit'`) — zero latency on chat turns and zero untrusted email/tool poisoning.
- **Settings → Memory Inspector UI (`src/ui/views/memory-panel.ts`):** Pause/resume toggle, scope pill bar, live character budget & `MEMORY.md` preview, Tier 2 fact CRUD, export (`MEMORY.md` / JSON), and Clear All confirmation dialog (zero `innerHTML`/`eval`, 44px mobile targets, axe-core clean).
- **6 New Session-Only RPC Commands:** `memory.toggle`, `memory.profile.save`, `memory.profile.clear`, `memory.fact.add`, `memory.fact.delete`, and `memory.clear_all`, plus matching `AppService` and demo backend support with seeded sample memory.

### Security
- Enforced strict `role: 'user'`-only extraction boundary (negative anti-poisoning tests in `tests/edge/memory.test.ts`), blocked MCP/Bearer access to all `memory.*` mutations, and preserved `settings.memoryEnabled` across workspace settings saves.

---

## [4.6.0] — Modular Architecture, History Scrub & Release Validation (`0992850`, Android `versionCode 21`)

### Changed
- **P1 Module Decomposition (100% Backward-Compatible Re-Exports):**
  - Split `src/mcp/remote/tool-schemas.ts` (`96.9 KB → 1.0 KB`) into `shared.ts`, `tools-core.ts`, `tools-agent.ts`, `tools-workspace.ts`, and `tools-live.ts` (44 tools preserved, zero circular deps).
  - Split `src/edge/agent/agent-runner.ts` (`91.0 KB → 22.3 KB`) into `step-labels.ts`, `approved-executor.ts`, and `tool-executors.ts`.
  - Split `src/ui/views/chat-view.ts` (`67.5 KB → 46.7 KB`) into `chat-dialogs.ts` and `nav-chrome.ts`.
  - Split `src/edge/ai-usage.ts` (`58.1 KB → 15.3 KB`) into `ai-usage-pricing.ts` and `ai-usage-spend.ts` (exact default budget values preserved).
- **Automated Release Metadata Validation:** Extended `scripts/check-docs.mjs` to enforce matching versions across `package.json`, `README.md`, and `CHANGELOG.md` plus live MCP tool count parity (`44`).

### Security
- **Full Git History Scrub:** Scrubbed personal `docs/google-setup.json` from all historical commits and tags, verified 0 remaining occurrences on `origin/main`, and kept strict `main` branch protection enabled (`verify` + `browser-smoke` required, force-pushes blocked).

---

## [4.5.0] — Official WorkEnvoy Rebrand & Flagship Icon (`c9b4071`, `ca45e09`, Android `versionCode 20`)

### Changed
- **Brand Identity & Iconography:** Rebranded all user-facing UI, PWA manifest, `/setup`, `/privacy`, `/terms`, OAuth consent, Android `app_name` & launcher icons (`ic_launcher_foreground_img.png` + `mipmap-*`), GitHub repository (`Anubhav-Sharma888/WorkEnvoy`), release history, and documentation to **WorkEnvoy** while preserving internal technical identifiers (`com.orbitdesk.app`, `ORBITDESK_*` secrets, `orbitdesk_*` MCP tools) for zero-downtime live upgrades.
- **Security Hygiene (`a8df148`):** Removed personal `docs/google-setup.json` from the public repository, replaced it with sanitized [docs/google-setup.example.json](docs/google-setup.example.json), and enabled strict GitHub branch protection on `main`.

---

## [4.4.1] — Standalone MCP Gmail Drafts, Multi-Key Pooling & Gemini Fallbacks (`71bf284`, Android `versionCode 19`)

### Added
- **Direct Standalone `gmail_create_draft` on Remote `/mcp`:** Brings Remote `/mcp` to **44 tools** (zero email-sending tools), allowing MCP clients to save Gmail drafts directly without an upstream LLM call.
- **Multi-Key Pool Append & Custom Fallback Models:** Added `append: true` key-pool merging (up to 5 keys/provider) and per-provider `fallbackModels` in the encrypted BYOK vault and Settings UI.
- **Resilient Gemini Fallbacks:** Added `gemini-2.5-flash` and `gemini-2.5-flash-lite` to `GEMINI_CAPACITY_FALLBACK_MODELS`.

---

## [4.4.0] — Engineering, Security & Experience Quality (`ca47576`, Android `versionCode 18`)

### Added
- **Authoritative Documentation Suite:** Added [ARCHITECTURE.md](ARCHITECTURE.md) (12 architectural layers, Mermaid system/sequence diagrams, ADR-001 through ADR-007), [SECURITY.md](SECURITY.md) (threat model, data boundaries, honest Security Control Matrix), [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [docs/rpc-reference.md](docs/rpc-reference.md) covering every Edge and `AppService` RPC command.
- **Automated Documentation Validation:** Added zero-dependency [scripts/check-docs.mjs](scripts/check-docs.mjs) and contract test [tests/contracts/docs-check.test.ts](tests/contracts/docs-check.test.ts) verifying local links, clean UTF-8 (zero mojibake), Haven v4.0 currency, and complete RPC command coverage.
- **WCAG Accessibility & Quality Gates:** Automated `@axe-core/playwright` WCAG 2.1 A/AA verification across desktop/mobile and light/dark themes, plus CI `check:docs` enforcement.

### Changed
- **Haven v4.0 Design Reference:** Refreshed [DESIGN.md](DESIGN.md) to **Haven v4.0** matching exact CSS tokens in [src/ui/styles/01-tokens.css](src/ui/styles/01-tokens.css) and cleaned all UTF-8 typography.
- **README Navigation:** Linked the authoritative documentation suite from [README.md](README.md) and aligned version/MCP tool references cleanly without altering screenshots.

---

## [4.3.0] — Zoho Mail Full Parity (`5a112e2`, Android `versionCode 17`)

### Added
- **Background Zoho Mail Sync:** Extended `syncTenantAsync()` to sync Zoho Mail inbox items into WorkEnvoy tasks alongside Google accounts.
- **Human-Confirmed Zoho Mail Send:** Added `sendZohoConfirmedMessageAsync()` wired into `executeConfirmedDraftSend()` with durable `pending` lock, exact version verification, and `bodyHash` validation.
- **Ask AI Draft Cards & Remote MCP Parity:** `zoho_create_draft` persists local `ReplyDraft`s and emits `confirm_send_draft` approval cards; exposed 3 Zoho read/draft tools on Remote `/mcp` (**43 total tools**, zero autonomous send).

---

## [4.2.0] — 1-Click Cloudflare Deploy & Auto-Bootstrap (`7d01138`)

### Added
- **Zero-Terminal 1-Click Deploy:** Committed `wrangler.jsonc` and `.dev.vars.example` for Cloudflare's Deploy button.
- **Auto-Bootstrap (`src/edge/bootstrap.ts`):** Infers `ORBITDESK_BASE_URL`, auto-provisions `ORBITDESK_MASTER_KEY` and ES256 VAPID keys into D1 `bootstrap_config` when secrets are absent, and atomically claims first-login ownership in `self_hosted` mode.
- **Guided Setup Experience (`src/edge/routes/setup-page.ts`):** Added public `/setup` checklist page and `/api/setup/status` readiness endpoint, plus Option A (Shared Beta) + Option B (Self-Hosted) documentation.

---

## [4.1.0] — Hardening, Security Limits & Monolith Decomposition (`9dcaf9c`)

### Changed
- **Backend Modularization:** Split monolithic `src/edge/worker.ts` and `src/edge/oauth21.ts` into focused modules (`src/edge/agent/*`, `src/edge/oauth/*`, `src/edge/routes/*`, `src/edge/cron.ts`, `src/edge/sync.ts`, `src/edge/runtime.ts`, `src/edge/state-kinds.ts`).
- **Frontend & Android Modularization:** Extracted UI views (`src/ui/views/*`), shared UI components (`src/ui/components/ai-catalog.ts`, `dom-helpers.ts`, `usage-ring.ts`), and Android helpers (`OAuthPkceHelper.java`, `OrbitDeskOriginUtils.java`, `VoicePermissionHelper.java`).
- **Hardening & Tests:** Strengthened D1 batch preflight, expired-row GC, SWR selective loading, and security limits with dedicated test coverage (`d1-gc-batch.test.ts`, `swr-d1.test.ts`, `setup-cli.test.ts`).

---

## [4.0.0] — Haven v4.0 UI Overhaul & Pillar 8 Stability (`7641ea6`, `82e8a58`)

### Added
- **Haven v4.0 Visual System (`67.9 -> 95.8 / 100`):** Claude/Gemini rounded composer, `⌘K` / `Ctrl+K` Command Palette, compact `98px` Today briefing strip, 1-row `40px` mobile Ask AI sub-header (`57.8%` empty / `63.3%` active viewport height), mobile master-detail Drafts, chat-first mobile drawer with `56px` pinned footer, sleek `52px` desktop rail footer, human-readable `confirm_agent_action` KV cards, tone-aware `role="alert"` toasts, 7-step `rem` scale, and WCAG `>= 3:1` `--input-border`.
- **Pillar 8 Stability Fixes:** `ALL_STATE_KINDS` + `projectFullState()` eliminating partial-state projection wipes; multi-round SSE `event: round_reset`; live `text/event-stream` passthrough in `src/edge/node-server.ts`.

---

## [3.2.1] — Verified HTTPS Android App Links (`09986f6`)

### Added
- **Verified HTTPS App Links:** Added `/.well-known/assetlinks.json`, `/oauth/android-callback` (`Cache-Control: no-store`, `Referrer-Policy: no-referrer` fallback handoff), and build-time `ORBITDESK_APP_LINK_HOST` alongside `orbitdesk://auth` fallback.

---

## [3.2.0] — Live Web Push VAPID Delivery (`ad515b2`, `e894b77`)

### Added
- **Pure WebCrypto Web Push (`src/edge/push-send.ts`):** RFC 8292 ES256 JWT signing + RFC 8291/8188 `aes128gcm` payload encryption, `scripts/generate-vapid.mjs`, `POST /api/push/test` (`10/hr`), automatic `404`/`410 Gone` subscription pruning, routine-completion alerts, and daily digest cron pushes.
- **Offline-Safe Service Worker (`orbitdesk-shell-v5`):** Added `push` and same-origin `notificationclick` handlers.

---

## [3.1.0] — True LLM Token Streaming & Quarantine Reader (`87c707c`)

### Added
- **True Upstream SSE Token Streaming (`src/edge/ai-stream.ts`):** Live token-by-token streaming across Gemini, Anthropic, and OpenAI-compatible providers with `AbortController` stop button.
- **Selective D1 Loading & SWR Cache:** Single-query kind-scoped D1 loads and client SWR caching.
- **Dual-LLM Strict Quarantine Reader (`src/edge/agent/quarantine.ts`):** Opt-in tool-less quarantine pass defending against indirect prompt injection.
- **Interactive Setup CLI & Android SDK 36 CI:** Added `scripts/setup.mjs` (`npm run setup`) and CI verification against Android API 36.

---

## [3.0.2] — Continuous Voice Dictation (`00f8095`)

### Fixed
- Upgraded on-device voice dictation to continuous tap-to-toggle speech recognition with 10-second silence auto-off and smart punctuation (`src/ui/components/voice-format.ts`).

---

## [3.0.1] — Android Mic Permissions & Compliance Polish (`a3b924a`)

### Fixed
- Added Android WebView microphone runtime permission handling, mobile layout polish, Sign-In `/privacy` & `/terms` legal links, upstream token revocation on account disconnect/delete, and quarantine boundary sanitization.

---

## [3.0.0] — Security Hardening, Compliance & Initial Zoho Mail (`62cb848`)

### Added
- **P0/P1/P2 Security Remediation:** Hardened OAuth 2.1, rate limits, human-only session boundaries, and 6 confirmation-gated external write tools.
- **Compliance & Self-Service Deletion:** Added `/privacy`, `/terms`, and `DELETE /api/account` purging all 7 D1 tenant tables.
- **Initial Zoho Mail Integration:** Added regional Zoho OAuth linking and chat-only read/draft tools.

---

## [2.5.0] — Haven v3.0 Design System (`5092da6`)

### Changed
- Introduced the calm Morning Mist / Deep Fjord Haven visual system (zero gradients, whisper shadows, semantic pastels) and shipped live Android session & layout fixes.

---

## [2.4.0] — Scheduled Routines & Weekly Spend Caps (`04dff45`)

### Added
- **Scheduled Agent Routines:** 6 frequencies (`once`, `hourly`, `daily`, `weekdays`, `weekly`, `monthly`) with IANA time zones and draft-only unattended safety.
- **Atomic Weekly Paid Spend Cap:** Server-enforced INR/USD budget reservation, reconciliation, milestone alerts, and manual reset.
- **Android & Auth Improvements:** 30-day Android refresh token support, Saved Servers dialog, explicit Sign Out, and Quiet Studio authentication screen.

---

## [2.3.1-hotfix] — Full-Body Summarization, AI Usage Meter & Hardening (`b013c77`, `e7d8ac0`, `366af08`)

### Added
- Full-body Gmail summarization (`gmail_read_live`), bounded safe attachment extraction (`gmail_read_attachment`), collapsed tool action traces, and AI Usage Meter (`ai.usage.get`).

### Fixed
- Preserved Gemini 3 `thoughtSignature`, sanitized `v1beta` tool schemas, added Gemini `502`/`503` Flash-Lite capacity fallback with sticky round model reuse, stopped Android `401` `clearSession` reload loops, and hardened Worker, OAuth, cron, WebView, and UI contrast.
