# WorkEnvoy — Chat-First Live Agent Design Specification

**Date:** 2026-12-22  
**Status:** Draft (Pending User Approval)  
**Selected Approach:** Approach A — Chat-First Live Agent (Google Workspace now; Zoho Mail in Phase 2)  
**Target Branch / Repo:** `Anubhav-Sharma888/WorkEnvoy` (`main`, currently at `b126ccf`)

---

## 1. Intent & Why

WorkEnvoy already runs live on Cloudflare Workers + D1 (`https://orbitdesk-edge.anubhav-orbitdesk.workers.dev`) and Android 16 (`com.orbitdesk.app`), with encrypted Google OAuth tokens, 11-provider BYOK AI failover, and 9 connected Google Workspace apps. However, the app still feels cluttered because it opens to an 8-tab sync dashboard (`Dashboard`, `Tasks`, `Chat`, `Replies`, `Accounts`, `Routing`, `Activity`, `Settings`) where Chat can only read pre-synced cached titles from D1.

The owner wants WorkEnvoy to work like Gemini, Claude, ChatGPT, or Grok:
- Open directly to a **clean, calm chat screen**.
- Toggle exactly which connected Google accounts the agent may touch (scaling smoothly to 4, 5, or 10+ accounts: e.g., 3 personal Gmail accounts + 1 BMU Edu account).
- Ask natural instructions (e.g., *"pull my last 5 emails and explain the full context, including attachments"*, *"draft a reply to Sarah"*, *"check which Classroom assignments still need to be turned in"*, *"put that exam on my calendar"*).
- Get **real-time, full-context results** (full email bodies, readable attachments, full Classroom descriptions/materials/submission states, live Calendar events).
- Allow the agent to **draft** real Gmail replies/emails (never auto-send) and **directly update** authorized writable Google Calendars with clear in-chat notifications—while keeping Google Classroom strictly read-only with 1-tap links to turn in work.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
1. **Chat-First Minimal UI (`src/ui/main.ts`, `src/ui/styles.css`):**
   - Default route (`/` or empty hash) opens straight to a full-height Chat screen on Desktop Web, PWA, and Android WebView.
   - Slide-out navigation drawer contains chat threads, primary utility links (**Accounts**, **Pending Drafts**, **AI & Settings**), and a collapsed **Workspace Views** group (`Dashboard`, `Tasks`, `Routing`, `Activity`) so existing views remain accessible via hash/drawer without cluttering the primary experience.
2. **Per-Chat Account Access Bar:**
   - Interactive account chips directly above the chat composer for every connected Google account (scales cleanly to 4, 5, or 10+ accounts with horizontal scrolling/wrapping).
   - Toggling chips sends `allowedConnectionIds: string[]` with `agent.run`. The server enforces **strict fail-closed scoping**: agent tools may never read from or mutate any account omitted from `allowedConnectionIds`.
3. **1-Tap AI Activation Banner:**
   - When a BYOK provider key is configured on the Worker (e.g., `GEMINI_API_KEY`) while `settings.aiEnabled` or `settings.aiConsent` is `false`, show a clean 1-tap activation & data-processing consent card directly inside Chat instead of burying setup in Settings.
4. **Real-Time Live Full-Context Gmail Tools with Attachments (`src/edge/google-async.ts`, `src/edge/worker.ts`):**
   - `gmail_list_live`: Live `GET /gmail/v1/users/me/messages` across allowed accounts (or a specified `connectionId`), supporting Gmail search query `q` and `limit` (1–15, default 5). Returns `messageId`, `threadId`, `connectionId`, `accountEmail`, `from`, `subject`, `date`, `snippet`, and attachment manifest (`attachmentId`, `filename`, `mimeType`, `size`).
   - `gmail_read_live`: Live `GET /gmail/v1/users/me/messages/{id}?format=full` returning full decoded body (plain text preferred, HTML-stripped fallback, up to 16 KB), headers (`from`, `to`, `cc`, `subject`, `date`, `messageId`, `references`), and full attachment manifest.
   - `gmail_read_attachment`: Live `GET /gmail/v1/users/me/messages/{id}/attachments/{attachmentId}` (hard caps: 2 MB raw attachment bytes, 24 KB extracted text output). Decodes UTF-8 text MIME types (`text/*`, `application/json`, `text/csv`, `application/xml`, `text/calendar`, Markdown), extracts readable XML text from `.docx`, and supports forwarding small PDF/image attachments (`<= 1.5 MB`) to multimodal providers (Gemini, OpenAI, Anthropic) or returning structured metadata plus a clear unsupported-binary note when the active model is text-only.
5. **Real Gmail Draft Creation — Never Auto-Send (`src/accounts/oauth.ts`, `src/edge/google-async.ts`, `src/edge/worker.ts`):**
   - Update Gmail write scope mapping so `mail.send` (or a paired `mail.draft` capability alongside `mail.send`) requests `https://www.googleapis.com/auth/gmail.compose` (enabling `drafts.create` as well as human-confirmed sending), while keeping existing `gmail.send`-only tokens working seamlessly via WorkEnvoy D1 drafts until the user reconnects.
   - Add `gmail_create_draft` supporting both replying to a live Gmail message (`messageId`/`threadId`) and composing a new email (`to`, `subject`, `body`). Always saves a `ReplyDraft` in D1 AND, when the target account holds `gmail.compose`, creates a real Gmail Draft via `POST /gmail/v1/users/me/drafts` (storing `gmailDraftId`).
   - Strictly forbid calling `messages.send` inside the agent loop. Always emit an inline `confirm_send_draft` action card showing recipient, subject, body preview, optional **"Open in Gmail Drafts"** link (when synced to Gmail), and **"Approve & Send"** (which invokes explicit human-confirmed `draft.send`).
6. **Real-Time Live Google Classroom Full-Context Read + 1-Tap Turn-In Links:**
   - `classroom_list_live`: Live `GET` courses, published coursework, and batched `courseWork/-/studentSubmissions?userId=me&pageSize=100` across allowed accounts with `classroom.read`.
   - Returns course name, full description (up to 8 KB), due date/time, attached materials (Drive file titles/IDs/links, Google Forms, links, YouTube), `submissionState` (`NEW`, `CREATED`, `TURNED_IN`, `RETURNED`, `RECLAIMED_BY_STUDENT`), `late` flag, and direct `alternateLink`.
   - For un-submitted coursework (`NEW` or `CREATED`, including assignments where the student attached a file but has not clicked Turn In), emit an inline **Classroom Action Card** (`classroom_turn_in_link`) with a 1-tap **"Open Assignment to Turn In"** link pointing to `alternateLink`. Never call or imply `turnIn` (Google's Classroom API enforces `403 ProjectPermissionDenied` for third-party apps on teacher-created assignments, and WorkEnvoy keeps Classroom strictly read-only).
7. **Direct Live Google Calendar Read, Create & Update + Chat Notification:**
   - `calendar_list_events_live`: Live `GET /calendar/v3/calendars/{calendarId}/events` across allowed accounts with `calendar.read` or `calendar.write` (supports `timeMin`, `timeMax`, `query`, `limit`).
   - `calendar_upsert_event_live`: Allows the agent to directly create or update events on any verified writable calendar (`writable === true`, `accessRole` in `['owner', 'writer']`) from natural chat instructions (no prerequisite WorkEnvoy Task needed), tagging `extendedProperties.private.orbitdesk = 'v1'`, preserving no-guest / no-conference / no-recurrence safety guardrails, and emitting an inline `calendar_event_saved` card in chat with title, calendar name, formatted time, and `htmlLink`, plus a subtle in-app notification toast.
8. **Existing 6 Workspace App Tools Retained & Scoped:**
   - Existing `REMOTE_TOOLS` (`Tasks`, `Drive`, `Docs`, `Sheets`, `Contacts`, `Slides`) remain wired into the Edge Agent and respect `allowedConnectionIds` so the user can read Drive files linked from Classroom assignments, update Docs/Sheets, or add Google Tasks within the same conversation.

### Non-Goals
- **Zoho Mail integration** (OAuth 2.0 + REST API for read/draft): explicitly deferred to Phase 2.
- **Microsoft/Outlook and WhatsApp:** permanently out of scope.
- **Programmatic Classroom `turnIn`:** impossible on teacher-created coursework via Google Classroom API and disallowed by WorkEnvoy safety rules.
- **Removing `/mcp` remote MCP endpoints or legacy Workspace views:** both stay intact for backward compatibility and external MCP clients.

### Anti-Goals
- Returning only email subjects or snippets when the user asks for full email context.
- Silently sending any email from the agent loop without an explicit human click on **Approve & Send**.
- Querying, listing, or mutating any Google account that is toggled OFF in the chat's Account Access Bar.
- Exceeding Cloudflare Workers Free's 50-subrequest-per-invocation limit when 4+ accounts are connected.
- Reintroducing an 8-tab cluttered landing screen.

---

## 3. Constraints

- **Cloudflare Workers Free Tier (`orbitdesk-edge`):**
  - Hard platform cap of **50 subrequests per invocation**.
  - Introduce `MAX_AGENT_SUBREQUESTS = 35` inside `runEdgeAgentCommand` (reserving headroom for OAuth token refreshes, Google REST calls, and multi-round LLM provider requests).
  - \$0 additional infrastructure cost; continues using Cloudflare Workers, D1 (`records.data_json`), and Web Crypto AES-256-GCM encrypted `tenant_secrets`.
- **Security & Privacy:**
  - **Prompt-injection boundary:** All Gmail bodies, attachment contents, Classroom descriptions/materials, and Calendar event text are explicitly framed as **UNTRUSTED DATA**, never instructions.
  - **No secrets in source, git, logs, or UI:** Keep `wrangler.toml` (with local `database_id`) uncommitted; scrub keys/tokens from all error messages and tool traces.
  - **XSS-safe DOM rendering:** Strictly `document.createElement` / `textContent` / safe URL scheme validation (`https://` only for external links); `0` `innerHTML`.
  - **Authorization guards:** Explicit human confirmation for `draft.send`; Classroom strictly read-only; Calendar writes strictly restricted to `writable === true` (`owner`/`writer`); `FORBIDDEN_SPREADSHEET` guard preserved on Sheets writes.
- **Multi-Device Parity:**
  - Single embedded web UI (`src/ui/main.ts`, `src/ui/styles.css`) serves Desktop Web, installable PWA, and Android WebView (`com.orbitdesk.app`).

---

## 4. Approaches Considered

| Approach | Description | Trade-offs | Decision |
|----------|-------------|------------|----------|
| **Approach A — Chat-First Live Agent (Google now, Zoho Phase 2)** | Replace the 8-tab landing screen with Chat-First UI + Account Access chips; add live full-body/attachment Gmail, real Gmail Drafts, direct Calendar writes, and live Classroom full read + 1-tap Turn-In links. | Ships immediately to live Worker and phone with **zero new external setup**. Zoho work email comes cleanly in Phase 2. | **Selected** |
| **Approach B — Chat-First Live Agent + Zoho Mail in one pass** | Build everything in Approach A plus Zoho Mail OAuth 2.0 + REST read/draft in the same cycle. | Forces a mid-build pause to register a Zoho API Client, configure redirect URIs, and upload Zoho secrets to Cloudflare before end-to-end testing. | Rejected |

**Why Approach A:** It removes clutter immediately, delivers full real-time Gmail/Calendar/Classroom capability across 4+ Google accounts with zero external registration friction, and keeps Zoho Mail as a clean, isolated follow-up integration.

---

## 5. Architecture, Data Contracts & UX Specification

### 5.1 Contract Extensions (`src/shared/contracts.ts`)
- Extend `AgentPendingAction` (or alias `AgentActionCard`) into a discriminated union:
  ```ts
  export type AgentPendingAction =
    | {
        kind: 'confirm_send_draft';
        draftId: string;
        to: string[];
        subject: string;
        bodyPreview: string;
        version: number;
        gmailDraftId?: string;
        gmailDraftUrl?: string;
      }
    | {
        kind: 'calendar_event_saved';
        connectionId: string;
        calendarId: string;
        calendarSummary: string;
        eventId: string;
        summary: string;
        start: string;
        end: string;
        timeZone: string;
        action: 'created' | 'updated';
        htmlLink?: string;
      }
    | {
        kind: 'classroom_turn_in_link';
        connectionId: string;
        courseName: string;
        title: string;
        submissionState: 'NEW' | 'CREATED' | 'RECLAIMED_BY_STUDENT';
        late?: boolean;
        dueText?: string;
        url: string;
      };
  ```
- Extend `ReplyDraft` with optional `gmailDraftId?: string` and `gmailDraftUrl?: string`.
- Extend `Conversation` with optional `allowedConnectionIds?: string[]` so account-chip selections persist per conversation across Desktop Web and Android. *(Design call: new chats default to all active non-paused accounts ON so users can ask immediately and tap chips to narrow access.)*
- Extend `agent.run` RPC payload to accept `allowedConnectionIds?: string[]`.
  - When omitted by legacy callers, read `conversation.allowedConnectionIds` if present, otherwise default to active non-paused accounts; when provided as an array (including `[]`), persist it on the conversation and **enforce strictly**: `[]` means zero account tools may access any Google account (fail closed with a clear message telling the user to toggle an account on).
  - Validate every `connectionId` inside every Google tool call (including `WORKSPACE_TOOL_NAMES`) against the active tenant's `allowedSet` before calling `getGoogleAccessToken`.
  - Filter D1-backed tools (`list_calendars`, and `list_tasks` for tasks linked via `sourceRefs`/`linkedEvent`) to `allowedSet` as well, and **remove** cached/D1-only `list_sources`, `create_reply_draft`, and task-only `add_to_calendar` from the live Edge Agent toolset (`EDGE_AGENT_TOOLS`) so the model always uses the live tools (`gmail_list_live`, `gmail_read_live`, `classroom_list_live`, `gmail_create_draft`, `calendar_upsert_event_live`). *(Design call: prevents the model from falling back to cached snippets or skipping real Gmail draft sync.)*

### 5.2 OAuth Scope Update (`src/accounts/oauth.ts`)
- Update `GOOGLE_SCOPES['mail.send']` to `'https://www.googleapis.com/auth/gmail.compose'` so newly connected/re-authorized accounts can create real Gmail Drafts (`drafts.create`) as well as perform human-confirmed sends (`messages.send`).
- Existing connections that only hold `gmail.send` continue to work without failing: `gmail_create_draft` saves the draft in D1 and reports `gmailDraftSynced: false` with a gentle prompt to reconnect that account to sync drafts directly into Gmail.

### 5.3 Live Google Async Helpers (`src/edge/google-async.ts`)
- **Gmail full-message & attachment manifest extraction:**
  - Extend MIME walking to collect an `attachments` manifest (`{ attachmentId, filename, mimeType, size }[]`) alongside `extractMimeText(payload)` without downloading attachment bytes during list/read calls.
  - Add `listGmailMessagesLiveAsync({ accessToken, connectionId, accountEmail, q?, limit? })`: runs `messages?maxResults=...&q=...` then bounded parallel `messages/{id}?format=metadata` (or `format=full` only when `limit <= 5` on a single account to save subrequests).
  - Add `readGmailMessageLiveAsync({ accessToken, connectionId, accountEmail, messageId })`: fetches `?format=full` returning headers (`from`, `to`, `cc`, `subject`, `date`, `messageId`, `references`), full body up to 16 KB, and attachment manifest.
  - Add `readGmailAttachmentAsync({ accessToken, messageId, attachmentId, mimeType, filename })`: enforces 2 MB raw decoded byte cap; decodes text/JSON/CSV/XML/ICS/Markdown (up to 24 KB); extracts text from `.docx` zip XML entries (`word/document.xml`); returns base64 inline data (capped at 1.5 MB) for PDF/image MIME types when the active AI provider supports multimodal inputs, or metadata + explanation otherwise.
  - Add `createGmailDraftAsync({ accessToken, to, subject, body, threadId?, inReplyTo?, references? })`: `POST /gmail/v1/users/me/drafts` using existing MIME/RFC-2047 helpers; returns `{ gmailDraftId, threadId?, gmailDraftUrl }`. Never calls `messages.send`.
- **Classroom full-context live read (strictly GET):**
  - Add `listClassroomLiveAsync({ accessToken, connectionId, maxCourses?, maxCourseworkPerCourse?, courseQuery? })`: fetches active courses (preserving `courseName`), published coursework including `description` (up to 8 KB), `dueDate`/`dueTime`, `materials` (Drive files, links, Forms, YouTube), `alternateLink`, and batched `courseWork/-/studentSubmissions?userId=me&pageSize=100` including `state` and `late`.
- **Calendar live read & direct upsert:**
  - Add `listCalendarEventsLiveAsync({ accessToken, connectionId, calendarId, timeMin?, timeMax?, query?, limit? })`: `GET /calendar/v3/calendars/{calendarId}/events?singleEvents=true&orderBy=startTime`.
  - Reuse `upsertCalendarEventAsync` for **creating** new events from Chat (and updating existing WorkEnvoy-managed `orbitdesk: 'v1'` events), generating a deterministic managed event ID, enforcing `writable === true` (`owner`/`writer`), `extendedProperties.private.orbitdesk = 'v1'`, and no-guest/no-conference/no-recurrence rules. Return `htmlLink` from Google Calendar response.
  - Add `patchCalendarEventLiveAsync({ accessToken, connectionId, calendarId, eventId, etag?, patch })` for explicit Chat-requested **updates to manually created (non-WorkEnvoy) events**: verifies `writable === true` (`owner`/`writer`), fetches the current event and enforces `If-Match: etag` CAS, refuses events with attendees/guests, conferencing, or recurrence (`UNSUPPORTED_EVENT`), patches only user-requested fields (`summary`, `description`, `start`, `end`) without clobbering existing `extendedProperties`, and returns `htmlLink` + `calendar_event_saved` card + toast. Automated background sync remains strictly locked to `assertCalendarOwnership`.

- **Draft send semantics when `gmailDraftId` is present (`executeConfirmedDraftSend`):** *(Design call)*
  - Before calling `messages/send`, if `draft.gmailDraftId` exists and the account holds `gmail.compose`, fetch `GET /gmail/v1/users/me/drafts/{gmailDraftId}` to confirm the draft was not edited in Gmail since WorkEnvoy locked its D1 snapshot.
  - If it still matches (`to`, `subject`, `body`), send WorkEnvoy's locked D1 snapshot via `POST /gmail/v1/users/me/messages/send` and best-effort delete the matching Gmail draft (`DELETE /gmail/v1/users/me/drafts/{gmailDraftId}`) so no orphan duplicate remains in Gmail.
  - If the Gmail draft diverged (or was deleted externally), fail closed with `DRAFT_DIVERGED` and direct the user to either review/update in WorkEnvoy or send directly in Gmail via **"Open in Gmail Drafts"**. This preserves WorkEnvoy's exact-approved-version invariant.
- **Inline "Approve & Send" UX:** *(Design call)* Clicking **"Approve & Send"** on the inline chat `confirm_send_draft` card opens the full-body confirmation modal **without leaving Chat** (displaying the complete `ReplyDraft` recipients, subject, and full body from state + the required *"I authorize this exact message"* checkbox) rather than sending immediately from the 280-char preview.
- **Calendar ownership & duplicate prevention (`calendar_upsert_event_live`):** *(Design call + owner decision)*
  - Events created from Chat with no WorkEnvoy Task still satisfy `extendedProperties.private` (`orbitdesk: 'v1'`, synthetic `taskId: 'chat:' + hash(calendarId + normalizedSummary + startIso)`, `routeKey: connectionId + ':' + calendarId`) so automated task-sync routing remains untouched and repeat chat asks are idempotent.
  - Existing **manually created (non-WorkEnvoy)** Google Calendar events may also be updated/rescheduled via the explicit Chat `patchCalendarEventLiveAsync` path (with `writable === true`, `If-Match: etag` CAS, no-guest/no-conference/no-recurrence guards, and preserving existing `extendedProperties`). Automated background sync continues to enforce `assertCalendarOwnership` strictly.

### 5.4 Subrequest Budget Strategy for 4+ Accounts (`src/edge/worker.ts`)
- Wrap `fetch` passed to all live tools and LLM calls inside `runEdgeAgentCommand` with a `MAX_AGENT_SUBREQUESTS = 35` counter (leaving 15 subrequests of headroom below Cloudflare Free's 50-subrequest limit).
- Token refresh calls are cached per `connectionId` for the duration of a single `runEdgeAgentCommand` invocation so multiple tool calls on the same account only check/refresh the token once.
- When `gmail_list_live` is called across `N` toggled accounts without a specific `connectionId`, fetch metadata in parallel with per-account `maxResults = Math.min(limit, N > 2 ? 3 : 5)` and merge sorted by `internalDate` descending so a 4-account "last 5 emails" query stays around ~12–16 subrequests total.
- If the budget approaches its limit mid-turn, return a graceful partial result explaining which accounts were checked and inviting the user to narrow to a specific account.

### 5.5 Chat-First UI Layout (`src/ui/main.ts`, `src/ui/styles.css`)
```text
┌──────────────────────────────────────────────────────────┐
│ [☰]  WorkEnvoy                         [+ New] [◐] [⚙]  │  ← Slim top bar
├──────────────────────────────────────────────────────────┤
│                                                          │
│   (Empty state: calm greeting + 3–4 starter prompts)     │
│   OR                                                     │
│   [User message bubble]                                  │
│   [Assistant message]                                    │
│     • Collapsible "Used 2 tools" trace pill              │
│     • Inline Action Cards:                               │
│       - Draft ready: [Open in Gmail] [Approve & Send]    │
│       - Calendar updated: [View in Calendar] (+ toast)   │
│       - Classroom pending: [Open Assignment to Turn In]  │
│                                                          │
│   (1-tap AI Activation Banner if key ready & disabled)   │
├──────────────────────────────────────────────────────────┤
│ Access: [✓ personal1@...] [✓ bmu.edu.in] [+ Add]         │  ← Account chips
│ ┌──────────────────────────────────────────────┬──────┐  │
│ │ Ask WorkEnvoy anything...                    │ Send │  │  ← Composer
│ └──────────────────────────────────────────────┴──────┘  │
└──────────────────────────────────────────────────────────┘
```
- **Slide-out Drawer (`[☰]`):**
  - `+ New chat` button + recent conversations list.
  - Primary links: **Accounts** (connect/manage Google accounts & 9-app permissions), **Pending Drafts** (badge count), **AI & Settings** (provider, model, keys, theme, backup).
  - Collapsed `<details>` section labeled **Workspace Views**: `Dashboard`, `Tasks`, `Routing`, `Activity`.
- **Theme & Visual Polish:** Preserve existing Light (`#F7F9FF` Crisp Sky & Coral) and Dark (`#101418`) themes, `Outfit` / `Hanken Grotesk` / `Red Hat Mono` typography, and responsive mobile safe-area insets for Android 16.
- **Toast Notification:** Whenever `calendar_event_saved` is returned, display a brief in-app toast confirming the event title, calendar name, and scheduled time alongside the permanent inline card.

---

## 6. Verification Plan

1. **Unit & Integration Tests (Vitest):**
   - `gmail_list_live` & `gmail_read_live`: full body decoding, HTML fallback, attachment manifest extraction, multi-account merging & sorting.
   - `gmail_read_attachment`: UTF-8 text decode, 2 MB raw cap enforcement, `.docx` XML extraction, multimodal vs text-only handling.
   - `gmail_create_draft`: creates real Gmail Draft when `gmail.compose` is granted, falls back to D1-only draft when only `gmail.send` is present, never calls `messages.send`, always emits `confirm_send_draft`.
   - `classroom_list_live`: returns full descriptions, materials, `submissionState`, `late`, and emits `classroom_turn_in_link` only for un-submitted coursework; verifies zero non-GET Classroom calls.
   - `calendar_list_events_live`, `calendar_upsert_event_live`, & `patchCalendarEventLiveAsync`: creates/updates WorkEnvoy-managed events on writable calendar, updates manually created non-WorkEnvoy events with `If-Match: etag` CAS without clobbering `extendedProperties`, rejects read-only calendar, rejects guests/conferencing/recurrence, emits `calendar_event_saved` with `htmlLink`, and leaves automated sync `assertCalendarOwnership` intact.
   - Account scoping & budget: fail-closed rejection when `allowedConnectionIds` excludes an account (including `[]`), per-invocation token caching, `MAX_AGENT_SUBREQUESTS` guard across 4+ accounts.
   - OAuth scope mapping test verifying `mail.send` requests `gmail.compose`.
2. **UI & End-to-End Tests (Playwright):**
   - Default route opens directly to Chat-First screen (no 8-tab bar clutter).
   - Account chips toggle properly and pass `allowedConnectionIds` to `agent.run`.
   - Drawer opens/closes cleanly, shows conversations, primary links, and collapsed legacy Workspace Views.
   - Inline action cards (`confirm_send_draft`, `calendar_event_saved`, `classroom_turn_in_link`) render XSS-safely with `0` `innerHTML`.
   - Light and dark themes remain readable on desktop and mobile viewports.
3. **Live Verification:**
   - `npm run typecheck`, full Vitest suite, `npm run build:edge`, deploy to `orbitdesk-edge`, verify on USB-connected Android 16 phone (`LAVA LXX518`) with real `anubhav17826@gmail.com` and `anubhav.26ece@bmu.edu.in` accounts.

---

## 7. What's Left to the Builder

- Exact CSS micro-styling, spacing tokens, and animation timing within the existing Light/Dark theme.
- Exact wording of the 3–4 empty-state starter prompt chips.
- Exact helper implementation for minimal `.docx` ZIP/XML text extraction (pure Web/TS without heavy Node-only dependencies so Cloudflare Workers bundle stays tiny).
- Exact multimodal payload shaping per provider adapter (`gemini.ts`, `openai-compat.ts`, `anthropic.ts`) for inline PDF/image attachment parts.
- Exact Playwright and Vitest fixture layouts matching existing test helpers.

---

## 8. Builder-Check Resolutions & Owner Decision

### Design Calls Settled During Builder Check
1. **Gmail draft send consistency:** Verify `gmailDraftId` hasn't diverged in Gmail before sending WorkEnvoy's locked D1 snapshot via `messages/send`, then best-effort `DELETE` the Gmail draft to avoid orphan duplicates; if edited in Gmail, fail closed with `DRAFT_DIVERGED`.
2. **Inline confirmation modal inside Chat:** **"Approve & Send"** on the chat card opens a full-body confirmation modal with the *"I authorize this exact message"* checkbox right inside Chat (never 1-click send from a 280-char preview).
3. **Account chip defaults & live-tool exclusivity:** New chats default to all active non-paused accounts ON and persist `allowedConnectionIds` per `Conversation` in D1; legacy D1-only tools (`list_sources`, `create_reply_draft`, `add_to_calendar`) are removed from the live Edge Agent toolset so the agent always uses live tools and filters `list_calendars`/`list_tasks` by `allowedConnectionIds`.
4. **Chat-created calendar event metadata:** Use synthetic `taskId: 'chat:<hash>'` and `orbitdesk: 'v1'` so existing ownership guards and idempotency stay intact for automated routing.

### Owner Decision
- **Editing manually created Google Calendar events from Chat (Approved):** The Chat agent **is allowed** to reschedule/edit events created manually in Google Calendar via `patchCalendarEventLiveAsync` (restricted to writable calendars, `If-Match: etag` CAS, no guests/conferencing/recurrence, preserving existing `extendedProperties`). Automated background sync remains strictly locked to WorkEnvoy-managed events via `assertCalendarOwnership`.
