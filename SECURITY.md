# WorkEnvoy Security Model & Control Matrix

This document describes WorkEnvoy's threat model, data boundaries, implemented security controls, automated test coverage, and **honest audit status**. WorkEnvoy never overstates verification or compliance claims.

---

## Reporting a Vulnerability

If you discover a security issue in WorkEnvoy:

1. **Do not open a public GitHub issue** containing exploit details or sensitive traces.
2. Report privately via GitHub Security Advisories on the repository (`Security -> Advisories -> Report a vulnerability`) or contact the repository maintainer directly.
3. Include reproduction steps, affected endpoint/file, and potential impact. We aim to acknowledge reports within 72 hours.

---

## Threat Model

### Protected Assets
1. **Upstream OAuth Credentials:** Google Workspace and Zoho Mail access/refresh tokens (`tenant_secrets` `grant:*`).
2. **BYOK AI API Keys:** Per-tenant provider key pools (`tenant_secrets` `ai_keys:*`) and optional Worker-level owner keys.
3. **Tenant Workspace Data:** Synced emails, Classroom coursework, tasks, drafts, conversations, calendars, and routines (`records`).
4. **Irreversible External Side Effects:** Outbound emails (Gmail / Zoho Mail), Google Calendar events, Docs, Sheets, Google Tasks, and tenant account deletion.
5. **Session & OAuth Material:** Browser session cookies, Android Keystore tokens, OAuth 2.1 authorization codes, and refresh token families.

### Adversary Classes Considered
- **Cross-Tenant Attacker (in `beta_multi_tenant` mode):** Authenticated Tenant A attempting to read, overwrite, or transplant data or secrets belonging to Tenant B.
- **Compromised or Over-Privileged MCP Client:** A dynamic OAuth 2.1 Bearer client attempting to send emails, extract BYOK keys, create/run routines, delete the tenant account, or invoke out-of-scope tools.
- **Indirect Prompt-Injection Attacker:** Malicious instructions embedded inside incoming Gmail/Zoho emails, email attachments, Classroom descriptions, or Calendar event notes attempting to hijack AI tool calls or exfiltrate secrets.
- **Cross-Site / Client-Side Attacker (CSRF / XSS / Clickjacking):** Malicious third-party pages attempting cross-origin RPC/send requests, script injection in rendered assistant markdown, or iframe clickjacking.
- **SSRF Attacker:** Attempting to force the Cloudflare Worker to probe internal/private IP ranges or unauthorized hosts via Custom AI `baseUrl`, Web Push subscription endpoints, or OAuth redirects.
- **Token Theft / Replay Attacker:** Attempting to replay consumed OAuth authorization codes, revoked refresh tokens, or leaked OAuth state values.
- **Runaway Spend / Resource Exhaustion:** Abuse of `/api/rpc`, `/api/agent/stream`, `/mcp`, `/api/push/test`, oversized JSON/attachment payloads, or unbounded paid AI calls.

---

## Data Boundaries & Retention

| Data Category | Storage Location | Protection | Retention / Deletion |
| --- | --- | --- | --- |
| Workspace records (tasks, drafts, messages, routines, usage aggregates) | D1 `records` | Scoped by `(tenant_id, kind, id)` + optimistic `version` CAS | Retained until user deletes item or wipes account (`DELETE /api/account`) |
| Google/Zoho OAuth grants & BYOK AI keys | D1 `tenant_secrets` | AES-256-GCM, 96-bit random IV, AAD `tenant_id\0key`, never returned to UI or exports | Deleted on `account.disconnect`, `ai.key.remove`, or `DELETE /api/account` (with best-effort upstream revoke) |
| OAuth codes, tokens, sessions, pending OAuth states | D1 `oauth_*` & `mcp_sessions` | **SHA-256 hashes only** (plaintext never stored in D1) | Auto-pruned on every 10-min cron tick (`src/edge/gc.ts`) & wiped on `DELETE /api/account` |
| Prompts & workspace context sent to AI | External BYOK AI provider | Sent only when `aiEnabled && aiConsent` are explicitly enabled; governed by user's direct provider tier/agreement | Not stored in usage ledger (`ai_usage_*` records token counts & cost metadata only) |
| JSON Workspace Exports (`export.create`) | User download | **Credential-free** — excludes OAuth grants, BYOK keys, and tokens; `import.apply` resets `automationEnabled` & `aiEnabled` to `false` | User-managed |
| Android OAuth tokens | Android Keystore (`TokenVault.java`) | Hardware/OS Keystore-backed AES-256-GCM | Cleared on sign-out or server switch |

---

## Honest Security Control Matrix

Every control below explicitly separates **Implemented**, **Automated-Tested** (with real test files in this repository), and **Not Independently Audited**.

> **Audit Disclosure:** WorkEnvoy has **not** undergone an independent third-party penetration test, formal cryptographic audit, or Google CASA Tier 2/3 security assessment. All verification below reflects code implementation and automated CI tests only.

| Control Area | Control Mechanism | Implemented | Automated-Tested (Evidence) | Independent Audit Status |
| --- | --- | --- | --- | --- |
| **Tenant Isolation (D1 & Vault)** | Every SQL query filters by `tenant_id`; AES-256-GCM vault binds `tenant_id\0key` as AAD; `self_hosted` fail-closes non-owners; `beta_multi_tenant` caps at `MAX_BETA_TENANTS` | **Implemented** (`src/edge/d1-store.ts`, `src/edge/oauth/google-routes.ts`, `src/edge/bootstrap.ts`) | **Automated-Tested** ([storage.test.ts](tests/edge/storage.test.ts), [oauth-mcp.test.ts](tests/edge/oauth-mcp.test.ts), [p10-bootstrap.test.ts](tests/edge/p10-bootstrap.test.ts)) | **Not Independently Audited** |
| **At-Rest Secret Encryption** | AES-256-GCM with 96-bit random IV, master key strength validation (`>= 16` chars, `>= 4` distinct), optional `v1:<keyId>:` versioning | **Implemented** (`src/edge/d1-store.ts`, `src/edge/ai-keys.ts`) | **Automated-Tested** ([storage.test.ts](tests/edge/storage.test.ts), [byok-vault.test.ts](tests/edge/byok-vault.test.ts)) | **Not Independently Audited** |
| **OAuth 2.1 + PKCE S256 + Rotation** | Mandatory S256 PKCE, constant-time compare, SHA-256 hash-only storage, single-use auth codes, refresh rotation with whole-family revocation on reuse | **Implemented** (`src/edge/oauth21.ts`, `src/edge/oauth/tokens.ts`, `src/edge/oauth/crypto.ts`) | **Automated-Tested** ([oauth-mcp.test.ts](tests/edge/oauth-mcp.test.ts), [worker-live.test.ts](tests/edge/worker-live.test.ts)) | **Not Independently Audited** |
| **Human-Only Privilege Boundary** | `SESSION_ONLY_RPC_COMMANDS`, `/api/drafts/send` (cookie-only), `/api/account`, `/api/push/*` reject dynamic MCP Bearer tokens (`403`) | **Implemented** (`src/edge/state-kinds.ts`, `src/edge/worker.ts`, `src/edge/routes/send-routes.ts`, `src/edge/routes/account-routes.ts`, `src/edge/routes/push-routes.ts`) | **Automated-Tested** ([worker-live.test.ts](tests/edge/worker-live.test.ts), [wave3-launch.test.ts](tests/edge/wave3-launch.test.ts), [wave3-wiring.test.ts](tests/edge/wave3-wiring.test.ts)) | **Not Independently Audited** |
| **Zero Autonomous Email Sending** | No `send_email`/`draft.send` tool in Ask AI, local MCP, or Remote `/mcp`; send requires `instruction="send"`, exact `version`, optional `bodyHash`, Gmail `DRAFT_DIVERGED` check, and durable `pending` lock before API call | **Implemented** (`src/edge/routes/send-routes.ts`, `src/replies/send.ts`, `src/mcp/remote.ts`, `src/mcp/server.ts`) | **Automated-Tested** ([replies.test.ts](tests/integration/replies.test.ts), [worker-live.test.ts](tests/edge/worker-live.test.ts), [zoho-mail.test.ts](tests/edge/zoho-mail.test.ts), [mcp.test.ts](tests/contracts/mcp.test.ts)) | **Not Independently Audited** |
| **Interactive Write Confirmation Gates** | 6 write tools (`schedule_task_create`, `calendar_upsert_event_live`, `orbitdesk_create_doc`, `orbitdesk_append_sheet_row`, `orbitdesk_create_google_task`, `orbitdesk_complete_google_task`) emit `confirm_agent_action` cards; `allowCalendarWrite` forced `false` on LLM proposals | **Implemented** (`src/edge/agent/prompt.ts`, `src/edge/worker.ts`) | **Automated-Tested** ([live-agent-scoped.test.ts](tests/edge/live-agent-scoped.test.ts), [wave3-tooling.test.ts](tests/edge/wave3-tooling.test.ts), [workspace-apps.test.ts](tests/edge/workspace-apps.test.ts)) | **Not Independently Audited** |
| **Read-Only Workspace Guardrails** | Classroom, Drive, Contacts, Slides strictly read-only; Sheets blocks internal `STORAGE_SPREADSHEET_ID` (`FORBIDDEN_SPREADSHEET`); Calendar requires `writable=true` + `owner`/`writer` + no guests/recurrence | **Implemented** (`src/edge/google-async.ts`, `src/edge/google/workspace.ts`, `src/edge/google/calendar.ts`, `src/providers/classroom.ts`) | **Automated-Tested** ([access.test.ts](tests/contracts/access.test.ts), [live-classroom-calendar.test.ts](tests/edge/live-classroom-calendar.test.ts), [workspace-apps.test.ts](tests/edge/workspace-apps.test.ts), [workspace-mcp.test.ts](tests/edge/workspace-mcp.test.ts)) | **Not Independently Audited** |
| **Indirect Prompt-Injection Defenses** | Boundary sanitization (`sanitizeUntrustedText`, `stripControlAndBoundaryMarkers`), `untrustedExternalData: true`, bounded text-only attachments (`2 MB` raw / `24 KB` text, `attachedInline: false`), opt-in tool-less Quarantine Reader (`strictQuarantineReader`) | **Implemented** (`src/edge/agent/quarantine.ts`, `src/edge/agent/helpers.ts`, `src/edge/attachments.ts`) | **Automated-Tested** ([live-gmail-attachments.test.ts](tests/edge/live-gmail-attachments.test.ts), [v31-features.test.ts](tests/edge/v31-features.test.ts), [wave3-launch.test.ts](tests/edge/wave3-launch.test.ts)) | **Not Independently Audited** |
| **Per-Chat Account Scoping** | `allowedConnectionIds` persisted per conversation, enforced fail-closed across live tools, Workspace tools, calendars, tasks, and search; paused/disconnected accounts blocked | **Implemented** (`src/edge/worker.ts`) | **Automated-Tested** ([live-agent-scoped.test.ts](tests/edge/live-agent-scoped.test.ts)) | **Not Independently Audited** |
| **CSRF, CSP & Security Headers** | Same-origin `POST`/`DELETE` check (`isSameOriginPost`) for cookie auth; `HSTS`, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `nosniff`, `no-referrer`, SHA-256 `script-src` CSP | **Implemented** (`src/edge/oauth/crypto.ts`, `src/edge/routes/static.ts`) | **Automated-Tested** ([worker-live.test.ts](tests/edge/worker-live.test.ts), [oauth-mcp.test.ts](tests/edge/oauth-mcp.test.ts), [wave3-launch.test.ts](tests/edge/wave3-launch.test.ts)) | **Not Independently Audited** |
| **Zero-`innerHTML` UI & URL Safety** | Pure DOM construction in `src/ui/**`; `safeHttpsUrl` rejects non-`https://` and embedded userinfo URLs; CI blocks `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval(`, `new Function(` | **Implemented** (`src/ui/**`, `.github/workflows/ci.yml`) | **Automated-Tested** ([ci.yml](.github/workflows/ci.yml) static hygiene gate, [acceptance.spec.ts](tests/browser/acceptance.spec.ts), [chat-first-agent.spec.ts](tests/browser/chat-first-agent.spec.ts)) | **Not Independently Audited** |
| **SSRF Protection** | Custom AI `baseUrl` requires public HTTPS FQDN (rejects private/loopback/link-local IPs); Zoho restricted to official regional domains (`zohoHostAllowed`); Push endpoints SSRF-guarded | **Implemented** (`src/ai/provider.ts`, `src/providers/zoho-mail.ts`, `src/edge/zoho-async.ts`, `src/edge/push.ts`) | **Automated-Tested** ([universal-byok.test.ts](tests/contracts/universal-byok.test.ts), [zoho-mail.test.ts](tests/edge/zoho-mail.test.ts), [push-send.test.ts](tests/edge/push-send.test.ts)) | **Not Independently Audited** |
| **Rate Limiting & Subrequest Caps** | D1 fixed-window limits (`/api/rpc` 120/min, `/mcp` 120/min, `/api/agent/stream` 30/min, `/api/push/subscribe` 30/hr, `/api/push/test` 10/hr); bounded subrequest caps (`35` agent / `40` sync / `45` cron); atomic weekly paid AI spend cap | **Implemented** (`src/edge/oauth/crypto.ts`, `src/edge/worker.ts`, `src/edge/routes/agent-stream.ts`, `src/edge/routes/push-routes.ts`, `src/edge/ai-usage.ts`) | **Automated-Tested** ([ai-usage.test.ts](tests/contracts/ai-usage.test.ts), [live-agent-scoped.test.ts](tests/edge/live-agent-scoped.test.ts), [push-send.test.ts](tests/edge/push-send.test.ts)) | **Not Independently Audited** |
| **Secret Scrubbing & Export Safety** | `scrubKey()` / `scrubSecrets()` redact API keys from errors, compaction, and logs; `export.create` omits credentials; `import.apply` keeps automation & AI off | **Implemented** (`src/edge/agent/ai-provider.ts`, `src/ai/agent.ts`, `src/storage/exports.ts`) | **Automated-Tested** ([exports.test.ts](tests/integration/exports.test.ts), [byok-vault.test.ts](tests/edge/byok-vault.test.ts), [universal-byok-wiring.test.ts](tests/integration/universal-byok-wiring.test.ts)) | **Not Independently Audited** |
| **Self-Service Deletion & Upstream Revoke** | `DELETE /api/account` requires first-party human auth + `DELETE` confirmation, best-effort revokes Google/Zoho tokens (4 s timeout), and purges all 7 D1 tenant tables | **Implemented** (`src/edge/routes/account-routes.ts`, `src/edge/routes/compliance.ts`) | **Automated-Tested** ([wave3-launch.test.ts](tests/edge/wave3-launch.test.ts), [wave3-wiring.test.ts](tests/edge/wave3-wiring.test.ts)) | **Not Independently Audited** |
| **Android WebView, Keystore & App Links** | `setAllowFileAccess(false)`, `usesCleartextTraffic="false"`, origin-locked `OrbitDeskNative`, Keystore AES-256-GCM `TokenVault`, HTTPS App Links (`/.well-known/assetlinks.json` + `/oauth/android-callback` `no-store`/`no-referrer`) | **Implemented** (`android/app/src/main/java/com/orbitdesk/app/*.java`, `src/edge/routes/compliance.ts`, `src/edge/oauth/ui.ts`) | **Automated-Tested** ([OrbitDeskUnitTest.java](android/app/src/test/java/com/orbitdesk/app/OrbitDeskUnitTest.java), [wave3-launch.test.ts](tests/edge/wave3-launch.test.ts)) | **Not Independently Audited** |
| **Supply-Chain & Dependency Hygiene** | Single runtime dependency (`zod`), `npm ci --ignore-scripts`, CI `npm audit --omit=dev --audit-level=high` | **Implemented** (`package.json`, `.github/workflows/ci.yml`) | **Automated-Tested** (CI `verify` workflow) | **Not Independently Audited** |

---

## Known Limitations & Operational Hardening Notes

1. **Auto-bootstrapped `ORBITDESK_MASTER_KEY`:** For zero-terminal 1-Click Cloudflare Deploys (`v4.2.0+`), if `ORBITDESK_MASTER_KEY` is omitted from Cloudflare Worker Secrets, `src/edge/bootstrap.ts` generates a 32-byte random key and persists it in D1 `bootstrap_config`. **Recommendation:** For stronger separation between database backups and encryption keys in production, explicitly set `ORBITDESK_MASTER_KEY` via `npx wrangler secret put ORBITDESK_MASTER_KEY` before onboarding accounts.
2. **CSP `style-src 'unsafe-inline'`:** The embedded single-file HTML bundle currently permits `'unsafe-inline'` for CSS styles while enforcing strict SHA-256 hashes on `script-src` and `frame-ancestors 'none'`.
3. **LLM Prompt Injection Residual Risk:** No prompt-injection defense is 100% immune to novel adversarial inputs. WorkEnvoy's primary guarantee is **architectural containment**: untrusted text cannot trigger autonomous email sends, read-only Workspace mutations, or unconfirmed external writes. Enable `strictQuarantineReader` in Settings for high-sensitivity mailboxes.
4. **Live Provider Verification Scope:** Zoho Mail parity (`v4.3.0`) and multi-provider AI failover are covered extensively by mocked HTTP unit tests in CI; live Zoho production credentials are not exercised in automated CI pipelines.
5. **Android APK Web Push:** Browser Web Push VAPID notifications work on Desktop browsers and installed Mobile Chrome / iOS 16.4+ PWAs, not inside the Android APK WebView.
6. **Memory Anti-Poisoning Boundary (`v4.7.0–v5.0.0`):** Tier 1 living profiles and Tier 2 episodic facts are extracted **strictly** from trusted `role: 'user'` chat text, explicit user draft edits, and (on explicit click of `memory.voice.learn`) the user's own authored Sent Gmail messages with all quoted inbound reply blocks stripped via `stripQuotedEmailReply()` — untrusted inbound email, attachment, Doc, Calendar, and Classroom tool outputs never enter the memory extractor. All 8 `memory.*` / `draft.refine` RPC mutations are `SESSION_ONLY_RPC_COMMANDS` (blocked for Bearer/MCP tokens), strictly scoped per conversation `allowedConnectionIds`, wrapped inside `<USER_MEMORY_PROFILE>` with an explicit non-override reminder, and pausable/exportable/clearable at any time in Settings → **Memory**.
