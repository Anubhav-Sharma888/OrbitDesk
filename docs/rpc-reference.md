# WorkEnvoy RPC & API Reference

Authoritative reference for every workspace RPC command accepted by `POST /api/rpc` (handled in `handleApiRpc` in `src/edge/worker.ts` / `src/edge/routes/rpc-routes.ts` and delegated to `AppService` in `src/app/service.ts`), plus companion Edge HTTP/SSE endpoints.

---

## Transport & Auth Contract

### Request Envelope (`POST /api/rpc`)

```json
{
  "type": "task.create",
  "requestId": "req_12345",
  "payload": {
    "title": "Submit lab report"
  }
}
```

### Response Envelope

```json
{
  "ok": true,
  "value": {},
  "state": {}
}
```

On error:

```json
{
  "ok": false,
  "error": {
    "code": "INVALID_INPUT",
    "message": "Human-readable, secret-scrubbed message."
  },
  "state": {}
}
```

### Common Enforcement Rules

- **Authentication:** Requires either a browser session cookie (`__Host-` / `workenvoy_session`) or a valid OAuth 2.1 Bearer token (`resolveSessionAuth()`). Unauthenticated requests return `401 UNAUTHENTICATED`.
- **CSRF Protection:** Cookie-authenticated `POST` requests must pass same-origin validation (`isSameOriginPost()`), otherwise `403 CSRF_BLOCKED`.
- **Human-Only Session Boundary (`SESSION_ONLY_RPC_COMMANDS`):** Dynamic third-party MCP Bearer tokens are rejected (`403 FORBIDDEN`) on `draft.send`, `agent.action.confirm`, `ai.key.save`, `ai.key.remove`, `ai.usage.budget.save`, `ai.usage.week.reset`, `ai.usage.alerts.dismiss`, `routine.save`, `routine.delete`, and `routine.runNow`. Only browser cookie sessions and the pre-registered first-party `workenvoy-android` PKCE client are permitted.
- **Global RPC Rate Limit:** `120 requests / 60 seconds` per tenant (`rpc:<tenantId>`). Exceeding returns `429 RATE_LIMITED` with a `Retry-After` header.
- **Body Size Limit:** JSON request body capped by `readJsonLimited()` (`400 INVALID_INPUT` / `PAYLOAD_TOO_LARGE` on malformed or oversized payloads).
- **Telemetry:** Responses include `Server-Timing: d1-load;dur=..., app;dur=..., d1-flush;dur=...`.
- **Full-State Projection:** All state-returning commands load `ALL_STATE_KINDS` (`projectFullState()`) so clients never receive partial/wiped `UiState`. Lightweight read-only commands (`ai.usage.get`, `routine.list`) omit `state` and return `value` only.

---

## Edge-Handled RPC Commands (`handleApiRpc`)

These 22 commands are intercepted directly in the Edge Worker RPC handler before falling back to `AppService`.

| Command | Purpose | Auth / Scope | Key Params | Side Effects | Rate Limit | Errors |
| --- | --- | --- | --- | --- | --- | --- |
| `auth.logout` | Revoke the active session token or cookie and clear the session cookie. | Cookie or Bearer session | None (`{}`) | Revokes current token hash in D1 `oauth_tokens`; sends `Set-Cookie` clearing browser session cookie. | 120 req/min (`rpc`) | `UNAUTHENTICATED`, `CSRF_BLOCKED`, `RATE_LIMITED` |
| `sync.now` | Run a bounded manual workspace sync across connected Google & Zoho accounts. | Cookie or Bearer session | None (`{}`) | Fetches Gmail, Classroom, Calendar, and Zoho Mail updates under `MAX_SYNC_SUBREQUESTS = 40`; updates `sources`, `tasks`, `calendars`, `sync_meta`, and `activity`; returns full `state`. | 120 req/min (`rpc`) + 40 subrequests/call | `SYNC_BUDGET_REACHED`, `UNAUTHENTICATED`, `RATE_LIMITED`, `INTERNAL_ERROR` |
| `ai.key.save` | Encrypt and store 1–5 BYOK AI API keys for a provider in the tenant vault. | **First-party human session only** | `provider` (`AiProviderId`), `keys` / `apiKey` (string), `tier` (`free` \| `byok_payg`), optional `baseUrl` (for `custom`), `model` | Encrypts key pool into D1 `tenant_secrets` (AES-256-GCM + AAD); updates `settings.aiBillingTier` (and `aiProvider` if unset); logs `activity`; returns masked metadata + full `state`. | 120 req/min (`rpc`) | `FORBIDDEN`, `INVALID_INPUT`, `SETUP_REQUIRED`, `RATE_LIMITED` |
| `ai.key.remove` | Delete a tenant's saved BYOK key pool for a provider. | **First-party human session only** | `provider` (`AiProviderId`) | Deletes `ai_keys:<provider>` from `tenant_secrets`; logs `activity`; returns `{ provider, removed: true }` + full `state`. | 120 req/min (`rpc`) | `FORBIDDEN`, `INVALID_INPUT`, `SETUP_REQUIRED`, `RATE_LIMITED` |
| `ai.usage.get` | Fetch current AI token usage, rate-limit counts, and weekly spend cap status. | Cookie or Bearer session | None (`{}`) | Read-only (selective D1 load; returns `value` only without `state`). | 120 req/min (`rpc`) | `UNAUTHENTICATED`, `RATE_LIMITED` |
| `ai.usage.budget.save` | Update soft daily/monthly budgets, weekly paid spend cap, currency (`INR`/`USD`), and exchange rate. | **First-party human session only** | `currency`, `usdToInr`, `weeklyCapEnabled`, `weeklyCapAmount`, `dailyRequestTarget`, `monthlyTokenTarget`, `milestonePercents` | Persists `ai_usage_budget` in `records`; logs `activity`; returns updated usage summary + full `state`. | 120 req/min (`rpc`) | `FORBIDDEN`, `INVALID_INPUT`, `RATE_LIMITED` |
| `ai.usage.week.reset` | Reset the current week's accrued paid AI spend counter to `$0.00`. | **First-party human session only** | None (`{}`) | Resets active week record in `ai_usage_weekly`; logs `activity`; returns updated usage summary + full `state`. | 120 req/min (`rpc`) | `FORBIDDEN`, `RATE_LIMITED` |
| `ai.usage.alerts.dismiss` | Dismiss one or all active weekly spend milestone alerts. | **First-party human session only** | Optional `alertId` or `id` (string; omit to dismiss all) | Updates dismissed alert state in `ai_usage_meta`; returns updated usage summary + full `state`. | 120 req/min (`rpc`) | `FORBIDDEN`, `RATE_LIMITED` |
| `routine.list` | List all scheduled agent routines with computed next run timestamps. | Cookie or Bearer session | None (`{}`) | Read-only (selective D1 load; returns `value` array without `state`). | 120 req/min (`rpc`) | `UNAUTHENTICATED`, `RATE_LIMITED` |
| `routine.save` | Create or update a scheduled agent routine (`once`, `hourly`, `daily`, `weekdays`, `weekly`, `monthly`). | **First-party human session only** | `id?`, `version?`, `title`, `prompt`, `frequency`, `timeOfDay?`, `runDate?`, `dayOfWeek?`, `dayOfMonth?`, `intervalHours?`, `timeZone?`, `enabled?`, `allowCalendarWrite?`, `allowedConnectionIds?` | Upserts routine in `records` (`routines`); logs `activity`; returns saved routine + full `state`. | 120 req/min (`rpc`) | `FORBIDDEN`, `INVALID_INPUT`, `VERSION_CONFLICT`, `RECORD_LIMIT`, `RATE_LIMITED` |
| `routine.delete` | Delete a scheduled agent routine. | **First-party human session only** | `id` (string), optional `version` (int) | Removes routine from `records`; logs `activity`; returns full `state`. | 120 req/min (`rpc`) | `FORBIDDEN`, `INVALID_INPUT`, `NOT_FOUND`, `VERSION_CONFLICT`, `RATE_LIMITED` |
| `routine.runNow` | Trigger immediate execution of a saved scheduled routine. | **First-party human session only** | `id` (string) | Executes `runEdgeAgentCommand()` in unattended mode (`readOnlyExternal = true`, Calendar write only if `routine.allowCalendarWrite === true`); records outcome, conversation message, and `activity`; returns `{ routine, message }` + full `state`. | 120 req/min (`rpc`) + 35 subrequests/turn | `FORBIDDEN`, `INVALID_INPUT`, `NOT_FOUND`, `AI_DISABLED`, `AI_NOT_CONFIGURED`, `SPEND_CAP_REACHED`, `AGENT_BUDGET_REACHED` |
| `agent.run` | Run a synchronous (non-SSE) live multi-round AI agent turn for a conversation. | Cookie or Bearer session | `conversationId` (string), `text` (string), optional `allowedConnectionIds` (`string[]`) | Appends user & assistant `messages`, executes scoped read tools, emits `confirm_agent_action` / `confirm_send_draft` pending cards, updates AI usage ledger, logs `activity`, returns turn result + full `state`. | 120 req/min (`rpc`) + 35 subrequests/turn | `INVALID_INPUT`, `AI_DISABLED`, `AI_NOT_CONFIGURED`, `SPEND_CAP_REACHED`, `ACCOUNT_SCOPE_FORBIDDEN`, `AGENT_BUDGET_REACHED`, `AI_RATE_LIMITED` |
| `agent.action.confirm` | Approve or dismiss a pending confirmation-gated write action (`confirm_agent_action`). | **First-party human session only** | `id` (pending action ID), `approve` (boolean), optional `allowCalendarWrite` (boolean, strictly human-controlled for `schedule_task_create`) | On `approve: false`, marks action `dismissed`. On `approve: true`, executes validated target tool (`schedule_task_create`, `calendar_upsert_event_live`, `workenvoy_create_doc`, `workenvoy_append_sheet_row`, `workenvoy_create_google_task`, or `workenvoy_complete_google_task`), marks `executed`/`failed`, syncs chat card, logs `activity`, returns full `state`. | 120 req/min (`rpc`) | `FORBIDDEN`, `INVALID_INPUT`, `NOT_FOUND`, `ACTION_ALREADY_RESOLVED`, `ACCOUNT_SCOPE_FORBIDDEN`, `CALENDAR_UNWRITABLE`, `CAPABILITY_REQUIRED`, `UNSUPPORTED_EVENT`, `TOOL_FORBIDDEN` |
| `draft.send` | Send an explicitly approved Gmail or Zoho Mail reply draft. | **First-party human session only** | `id` (draft ID), `version` (exact int), `instruction: "send"`, optional `to`, `subject`, `bodyHash` (SHA-256) | Checks version, `importedUnreviewed`, `bodyHash`, and Gmail `DRAFT_DIVERGED`; flushes durable `status="pending"` lock before calling provider; sends exact message; marks `sent` (or `unknown` on failure — never auto-retries); best-effort deletes synced Gmail draft; logs `activity`; returns full `state`. | 120 req/min (`rpc`) | `FORBIDDEN`, `CONFIRMATION_REQUIRED`, `NOT_FOUND`, `VERSION_CONFLICT`, `REVIEW_REQUIRED`, `DRAFT_LOCKED`, `CONTENT_REQUIRED`, `INSUFFICIENT_SCOPE`, `DRAFT_DIVERGED`, `PROVIDER_RATE_LIMITED`, `PROVIDER_UNAVAILABLE` |
| `account.connect` | Start an incremental Google OAuth account linking flow. | Cookie or Bearer session | `capabilities` (`Capability[]`), optional `email` (hint) | Inserts pending OAuth state into `oauth_pending_google` (10 min TTL); logs `activity`; returns `{ authUrl, authorizationUrl, pendingId }` + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `SETUP_REQUIRED`, `RATE_LIMITED` |
| `background.connect` | Start a background-capable Google OAuth linking flow (alias to `createLinkAuthUrl` on Edge). | Cookie or Bearer session | `capabilities` (`Capability[]`), optional `email` (hint) | Inserts pending OAuth state into `oauth_pending_google` (10 min TTL); logs `activity`; returns `{ authUrl, authorizationUrl, pendingId }` + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `SETUP_REQUIRED`, `RATE_LIMITED` |
| `draft.rephrase` | Ask the configured BYOK AI provider to propose a tone-rephrased version of `userContent`. | Cookie or Bearer session | `id` (draft ID), `version` (exact int), optional `tone` (`clear` \| `friendly` \| `formal`) | Calls BYOK AI provider (JSON proposal only — never saves, alters recipients, or sends); updates usage ledger; logs `activity`; returns proposal + full `state`. | 120 req/min (`rpc`) | `AI_DISABLED`, `AI_NOT_CONFIGURED`, `NOT_FOUND`, `VERSION_CONFLICT`, `REVIEW_REQUIRED`, `USER_CONTENT_REQUIRED`, `INVALID_AI_PROPOSAL` |
| `task.addToCalendar` | Schedule an existing reviewed task onto an explicitly writable Google Calendar. | Cookie or Bearer session | `id` (task ID), `destination: { connectionId, calendarId }` | Verifies `writable === true` (`owner`/`writer`), upserts deterministic WorkEnvoy-tagged Calendar event (`extendedProperties.private.workenvoy = 'v1'`), saves `linkedEvent` & override on task, logs `activity`, returns `{ task, event }` + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `NOT_FOUND`, `REVIEW_REQUIRED`, `CALENDAR_NOT_WRITABLE`, `RATE_LIMITED` |
| `account.disconnect` | Disconnect a linked Google or Zoho account and delete its stored credentials. | Cookie or Bearer session | `id` (connection ID) | Best-effort revokes upstream Google/Zoho token; deletes `grant:<id>` from `tenant_secrets`; marks `edge_connections` row `disconnected` & `paused: true`; strips connection ID from conversation/routine `allowedConnectionIds` and `remindersCalendar`; logs `activity`; returns full `state`. | 120 req/min (`rpc`) | `NO_CONNECTION`, `RATE_LIMITED` |
| `settings.save` | Save workspace settings including time zone, automation toggle, AI consent/provider/tier, retention, and `strictQuarantineReader`. | Cookie or Bearer session | `settings` object (`timeZone`, `automationEnabled`, `aiEnabled`, `aiConsent`, `accountDefaults`, `retentionDays`, `remindersCalendar?`, `aiProvider?`, `aiModel?`, `aiBillingTier?`, `aiAutoExtract?`, `strictQuarantineReader?`) | Validates IANA time zone and consent preconditions via `AppService`, persists `settings/owner` record (including `strictQuarantineReader`), logs `activity`, returns saved settings + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `RATE_LIMITED` |
| `account.pause` | Pause or resume sync and AI tool access for a connected account without revoking tokens. | Cookie or Bearer session | `id` (connection ID), `paused` (boolean) | Updates `paused` flag on `edge_connections` record; returns full `state`. | 120 req/min (`rpc`) | `NO_CONNECTION`, `RATE_LIMITED` |
| `memory.toggle` | Enable or pause 2-tier personal memory & cross-chat recall without deleting saved data. | **Cookie session only** (`SESSION_ONLY_RPC_COMMANDS`) | `enabled` (boolean) | Persists `settings.memoryEnabled`, logs `activity`, returns `{ enabled }` + full `state`. | 120 req/min (`rpc`) | `MCP_TOKEN_FORBIDDEN`, `INVALID_INPUT`, `RATE_LIMITED` |
| `memory.profile.save` | Save or update a Tier 1 living memory profile (`global` or per-account scope), capped at 1,500 Markdown chars. | **Cookie session only** (`SESSION_ONLY_RPC_COMMANDS`) | `scope` (`"global"` or connection ID), `label?`, `identity?`, `writingVoice?`, `keyPeople?`, `activeProjects?`, `preferences?`, `notes?` | Sanitizes & truncates deterministically to `MAX_PROFILE_CHARS = 1500`, persists `memory_profiles/<scope>`, logs `activity`, returns saved profile + full `state`. | 120 req/min (`rpc`) | `MCP_TOKEN_FORBIDDEN`, `INVALID_INPUT`, `RATE_LIMITED` |
| `memory.profile.clear` | Reset and remove the Tier 1 living memory profile for a single scope. | **Cookie session only** (`SESSION_ONLY_RPC_COMMANDS`) | `scope` (`"global"` or connection ID) | Deletes `memory_profiles/<scope>`, logs `activity`, returns `{ scope, cleared }` + full `state`. | 120 req/min (`rpc`) | `MCP_TOKEN_FORBIDDEN`, `INVALID_INPUT`, `RATE_LIMITED` |
| `memory.fact.add` | Add a manual Tier 2 episodic recall fact (deduplicated, <=240 chars, max 100 facts/tenant). | **Cookie session only** (`SESSION_ONLY_RPC_COMMANDS`) | `scope?` (defaults `"global"`), `fact` (string, <=240), `tags?` (`string[]` or CSV) | Deduplicates by normalized text, FIFO-prunes oldest non-manual facts when capped, persists `memory_facts/<id>`, logs `activity`, returns added fact + full `state`. | 120 req/min (`rpc`) | `MCP_TOKEN_FORBIDDEN`, `INVALID_INPUT`, `RATE_LIMITED` |
| `memory.fact.delete` | Delete a single Tier 2 episodic recall fact by ID. | **Cookie session only** (`SESSION_ONLY_RPC_COMMANDS`) | `id` (fact ID) | Deletes `memory_facts/<id>`, logs `activity`, returns `{ id, deleted }` + full `state`. | 120 req/min (`rpc`) | `MCP_TOKEN_FORBIDDEN`, `INVALID_INPUT`, `RATE_LIMITED` |
| `memory.clear_all` | Permanently wipe every Tier 1 living profile and Tier 2 recalled fact for the tenant. | **Cookie session only** (`SESSION_ONLY_RPC_COMMANDS`) | `confirm: true` (required) | Removes all `memory_profiles` and `memory_facts` records, logs `activity`, returns `{ profilesRemoved, factsRemoved }` + full `state`. | 120 req/min (`rpc`) | `MCP_TOKEN_FORBIDDEN`, `CONFIRMATION_REQUIRED`, `RATE_LIMITED` |
| `memory.voice.learn` | 1-click user-triggered voice analysis from the user's own last 5 Sent Gmail messages (strips quoted replies, uses high-RPD background router). | **Cookie session only** (`SESSION_ONLY_RPC_COMMANDS`) | `scope` (Gmail connection ID with `mail.read`) | Reads up to 5 `in:sent` messages, strips quoted inbound replies via `stripQuotedEmailReply()`, makes 1 lightweight LLM call to extract style/cadence only, updates `memory_profiles/<scope>` + up to 2 `draft_edit` facts, logs `activity`, returns `{ learned, samplesAnalyzed, profile, factsAdded, modelUsed }` + full `state`. | 120 req/min (`rpc`) | `MCP_TOKEN_FORBIDDEN`, `INVALID_INPUT`, `UNSUPPORTED_PROVIDER`, `INSUFFICIENT_SCOPE`, `NO_SENT_SAMPLES`, `AI_DISABLED`, `AI_NOT_CONFIGURED` |
| `draft.refine` | 1-tap rewrite of an unlocked reply draft body (`shorter`, `formal`, `warmer`, `bullets`) with automatic Tier 2 style preference logging. | **Cookie session only** (`SESSION_ONLY_RPC_COMMANDS`) | `id`, `version` (exact int), `style` (`"shorter"` \| `"formal"` \| `"warmer"` \| `"bullets"`) | Calls AI once to rewrite body while preserving meaning/dates/recipients, increments draft version (`rephrased: true`), records deterministic `draft_edit` style fact in Memory when enabled, logs `activity`, returns updated draft + full `state`. | 120 req/min (`rpc`) | `MCP_TOKEN_FORBIDDEN`, `INVALID_INPUT`, `VERSION_CONFLICT`, `DRAFT_LOCKED`, `REVIEW_REQUIRED`, `CONTENT_REQUIRED`, `AI_DISABLED`, `INVALID_AI_PROPOSAL` |

---

## AppService-Delegated RPC Commands

Commands not intercepted in `handleApiRpc` load `ALL_STATE_KINDS` and delegate to `AppService.handle()` (`src/app/service.ts`), executing inside an atomic `RecordStore` transaction with Zod schema validation.

| Command | Purpose | Auth / Scope | Key Params | Side Effects | Rate Limit | Errors |
| --- | --- | --- | --- | --- | --- | --- |
| `state.get` | Return the complete projected `UiState` snapshot for the signed-in tenant. | Cookie or Bearer session | None (`{}`) | Read-only; merges `edge_connections`, `routines`, `aiKeyMeta`, and `aiUsage`. | 120 req/min (`rpc`) | `UNAUTHORIZED`, `STORAGE_CORRUPT`, `RATE_LIMITED` |
| `task.create` | Create a manual task in WorkEnvoy. | Cookie or Bearer session | `title` (<=500), optional `notes` (<=12000), `due`, `plannedDue`, `category` | Inserts `tasks` record and `activity`; returns created task + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `INVALID_DUE`, `RECORD_LIMIT`, `STORAGE_LIMIT` |
| `task.update` | Edit an existing task's fields or reschedule its `plannedDue`. | Cookie or Bearer session | `id`, `version` (int), `patch` (`title`, `notes`, `officialDue`, `override`, `plannedDue`, `category`, `linkedEvent`) | Updates `tasks` record with CAS version check; logs `activity`; returns updated task + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `NOT_FOUND`, `VERSION_CONFLICT`, `OFFICIAL_DUE_READ_ONLY` |
| `task.complete` | Mark an open task complete locally (never submits Google Classroom work). | Cookie or Bearer session | `id`, `version` (int) | Sets task `status = "complete"`; logs `activity`; returns task + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `NOT_FOUND`, `VERSION_CONFLICT` |
| `task.dismiss` | Dismiss an unwanted/irrelevant task from the active queue. | Cookie or Bearer session | `id`, `version` (int) | Sets task `status = "dismissed"`; logs `activity`; returns task + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `NOT_FOUND`, `VERSION_CONFLICT` |
| `task.restore` | Restore a completed or dismissed task back to `open`. | Cookie or Bearer session | `id`, `version` (int) | Sets task `status = "open"`; logs `activity`; returns task + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `NOT_FOUND`, `VERSION_CONFLICT` |
| `category.train` | Teach a local phrase-to-category triage rule. | Cookie or Bearer session | `phrase` (2–100 chars), `category` (`assignment` \| `book_return` \| `exam` \| `interview` \| `meeting` \| `other`) | Persists `category_rules` record; logs `activity`; returns rule + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `RECORD_LIMIT` |
| `conversation.create` | Create a new Ask AI conversation thread. | Cookie or Bearer session | `title` (<=200 chars) | Inserts `conversations` record; logs `activity`; returns conversation + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `RECORD_LIMIT` |
| `message.append` | Append a user message to a conversation (deduplicated by `requestId`). | Cookie or Bearer session | `conversationId`, `text` (<=12000 chars) | Inserts `messages` record + request dedup entry; logs `activity`; returns message + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `NOT_FOUND`, `IDEMPOTENCY_CONFLICT` |
| `draft.create` | Create a versioned reply draft from an imported Gmail source. | Cookie or Bearer session | `sourceId`, `connectionId`, `userContent` (<=16000 chars) | Inserts `drafts` record (status `draft`, never sends); logs `activity`; returns draft + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `NOT_FOUND`, `INVALID_SOURCE` |
| `draft.save` | Save edits to an existing unlocked reply draft. | Cookie or Bearer session | `id`, `version` (int), `to` (`string[]`, 1–10), `body` (<=16000), `userContent` (<=16000) | Updates `drafts` record with CAS version check; clears `importedUnreviewed` on review; logs `activity`; returns draft + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `NOT_FOUND`, `VERSION_CONFLICT`, `DRAFT_LOCKED` |
| `route.save` | Create or update a priority-ordered calendar routing rule. | Cookie or Bearer session | `rule` (`label`, `sourceConnectionIds`, `priority`, `enabled`, `conditions`, `decision`), optional `version` | Upserts `routes` record; logs `activity`; returns rule + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `INVALID_ROUTE`, `VERSION_CONFLICT` |
| `route.preview` | Dry-run evaluate a routing rule against cached calendars without writing events. | Cookie or Bearer session | `rule` object | Read-only; returns preview decision and writability checks + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `INVALID_ROUTE` |
| `export.create` | Export workspace records as a credential-free JSON bundle. | Cookie or Bearer session | None (`{}`) | Read-only data export (excludes OAuth grants, BYOK keys, tokens); logs `activity`; returns export bundle + full `state`. | 120 req/min (`rpc`) | `EXPORT_LIMIT` |
| `import.preview` | Validate and stage an WorkEnvoy JSON export bundle for human review before applying. | Cookie or Bearer session | `bundle` (export JSON object) | Stores temporary import preview record (no live workspace mutation); logs `activity`; returns `{ previewId, count, ... }` + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `INVALID_IMPORT`, `IMPORT_LIMIT` |
| `import.apply` | Apply a previously reviewed import preview to the workspace. | Cookie or Bearer session | `previewId` (string) | Imports validated records with `importedUnreviewed: true` on tasks/drafts and forces `automationEnabled = false`, `aiEnabled = false`; logs `activity`; returns apply summary + full `state`. | 120 req/min (`rpc`) | `INVALID_INPUT`, `NOT_FOUND`, `STALE_PREVIEW`, `IMPORT_LIMIT` |

---

## Companion Edge HTTP & SSE Endpoints

| Endpoint | Method | Auth / Scope | Rate Limit | Purpose |
| --- | --- | --- | --- | --- |
| `/api/agent/stream` | `POST` | Cookie (same-origin) or Bearer | 30 req/min (`agent_stream`) | True SSE token streaming (`trace`, `delta`, `round_reset`, `pending_action`, `usage`, `done`, `error`) |
| `/api/drafts/send` | `POST` | **Browser session cookie only** + same-origin + `X-WorkEnvoy-Confirm: send` (or `confirm: true` + `instruction: "send"`) | Protected by durable send lock | Dedicated human-only confirmed email send route (always rejects Bearer/MCP tokens with `403 MCP_TOKEN_FORBIDDEN`) |
| `/api/account` | `DELETE` | **First-party human session only** + `X-WorkEnvoy-Confirm: DELETE` (or `{ "confirm": "DELETE" }`) | N/A (destructive) | Best-effort upstream Google/Zoho token revocation + batched purge of all 7 D1 tenant tables |
| `/api/push/status` | `GET` | **First-party human session only** | None | Inspect VAPID readiness and registered Web Push devices |
| `/api/push/subscribe` | `POST` / `DELETE` | **First-party human session only** + same-origin | 30 req/hr (`push_sub`) | Register (max 10/tenant, SSRF-guarded) or remove a Web Push subscription |
| `/api/push/test` | `POST` | **First-party human session only** + same-origin | 10 req/hr (`push:test`) | Send a live RFC 8292/8291 Web Push test notification |
| `/api/setup/status` | `GET` | Public (zero secrets) | None | Deployment readiness checklist JSON for `/setup` |
| `/api/health` | `GET` | Public (zero secrets) | None | Health check returning `{ ok, version, mode }` |
| `/mcp` | `POST` / `DELETE` | OAuth 2.1 Bearer (`workenvoy:read\|write\|sync`) | 120 req/min | Streamable HTTP Remote MCP server (48 live tools incl. `outlook_list_messages_live`, `outlook_read_message_live`, `outlook_create_draft`; zero email-send tools) |
