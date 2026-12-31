# Chat-First Live Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Transform WorkEnvoy into a Chat-First Live Agent across 4+ Google accounts with per-chat account scoping, full-body + attachment Gmail read, real Gmail Drafts (human-confirmed send only), full Classroom read + 1-tap Turn-In links, and direct writable Calendar read/write (including manual user events).

**Architecture:** Extend the Cloudflare Workers + D1 Edge backend with pure-Web attachment decoding (`src/edge/attachments.ts`), live Google Workspace REST helpers (`src/edge/google-async.ts`), and a strictly scoped, subrequest-budgeted agent loop (`src/edge/worker.ts`) while keeping automated background sync ownership guards untouched. Replace the 8-tab landing screen with an embedded zero-`innerHTML` Chat-First UI (`src/ui/main.ts`, `src/ui/styles.css`) featuring per-chat account chips, a 1-tap AI activation banner, a slide-out drawer, and inline action cards.

**Tech Stack:** TypeScript, Cloudflare Workers + D1, Web Crypto / `DecompressionStream`, Vitest, Playwright, esbuild.

**Spec:** `docs/superpowers/specs/2026-12-22-chat-first-live-agent-design.md`

## Global Constraints

- Cloudflare Workers Free Tier: `MAX_AGENT_SUBREQUESTS = 35` per `runEdgeAgentCommand` invocation (hard platform cap 50); \$0 extra infrastructure; pure Web/TS (no Node-only dependencies in edge bundle).
- Gmail attachment caps: 2 MB (`2 * 1024 * 1024` bytes) raw decoded cap, 24 KB (`24576` chars) extracted text cap, 1.5 MB (`1_572_864` bytes) inline multimodal cap; email body cap 16 KB (`16000` chars); Classroom description cap 8 KB (`8000` chars).
- Security & Safety: Prompt-injection boundary treating all email/attachment/Classroom/Calendar text as UNTRUSTED DATA; never call `messages.send` inside the agent loop; Classroom strictly read-only (`GET` only, never `turnIn`); Calendar writes strictly on `writable === true` (`owner`/`writer`) with no guests/conferencing/recurrence; automated background sync keeps strict `assertCalendarOwnership`; `FORBIDDEN_SPREADSHEET` preserved; `0` `innerHTML` and `https://`-only external links; never commit `wrangler.toml`.
- Windows PowerShell 5.1 shell conventions: use `;` and check `$LASTEXITCODE`, never `&&` or `||`.

## Review Focus

1. Unchecked or empty `allowedConnectionIds` leaking data across live tools, `WORKSPACE_TOOL_NAMES`, `list_calendars`, or `list_tasks` — pinned in Task 4 (`enforcesFailClosedAccountScopingAcrossAllTools`).
2. Oversized (>2 MB), corrupted/zip-bomb `.docx`, or XSS-named Gmail attachments — pinned in Task 2 (`enforcesSizeLimitsAndGuardsCorruptDocx`) and Task 5 (`rendersActionCardsAndAttachmentsXssSafely`).
3. Gmail draft edited externally in Gmail before WorkEnvoy **Approve & Send** (`DRAFT_DIVERGED`) — pinned in Task 4 (`failsClosedWhenGmailDraftDivergedAndDeletesAfterCleanSend`).
4. Manual Google Calendar event containing attendees/guests, conferencing, recurrence, or a stale `etag` (`UNSUPPORTED_EVENT` / `REMOTE_CONFLICT`) — pinned in Task 3 (`patchesManualCalendarEventWithEtagAndRejectsUnsupported`).
5. 4–5 connected Google accounts hitting Cloudflare's 50-subrequest limit during a multi-account chat query — pinned in Task 4 (`mergesFiveAccountsWithinAgentSubrequestBudget`).

---

## File Structure

- Modify: `src/shared/contracts.ts` — extend `AgentPendingAction` union, `ReplyDraft`, and `Conversation`.
- Modify: `src/accounts/oauth.ts` — upgrade `GOOGLE_SCOPES['mail.send']` to `gmail.compose` with legacy `gmail.send` recognition.
- Modify: `src/ai/provider.ts` — add `AiInlineAttachment` and optional `attachments` on `user` `AiMessage`.
- Create: `src/edge/attachments.ts` — pure-Web attachment manifest walker and safe decoder (text, `.docx` ZIP XML, multimodal passthrough).
- Modify: `src/providers/google-calendar.ts` — preserve optional `htmlLink` on `CalendarEvent`.
- Modify: `src/edge/google-async.ts` — live Gmail/Classroom/Calendar helpers, Gmail Draft CRUD, `patchCalendarEventLiveAsync`, and multimodal `attachments` encoding in `callGeminiAsync` and `callUniversalAiSingleKeyAsync`.
- Modify: `src/edge/worker.ts` — `MAX_AGENT_SUBREQUESTS = 35` budget, per-invocation token cache, `allowedConnectionIds` persistence/enforcement, live agent tools, removal of legacy D1-only tools, and `executeConfirmedDraftSend` divergence guard + draft cleanup.
- Modify: `src/ui/icons.ts` — add `'menu'` and `'external'` SVG icon paths.
- Modify: `src/ui/main.ts`, `src/ui/styles.css` — Chat-First landing screen, slide-out drawer, Account Access Chips, 1-tap AI banner, inline action cards + toast, full-body confirmation modal inside Chat.
- Tests (Create): `tests/edge/live-gmail-attachments.test.ts`, `tests/edge/live-classroom-calendar.test.ts`, `tests/edge/live-agent-scoped.test.ts`, `tests/browser/chat-first-agent.spec.ts`.
- Tests (Modify): `tests/contracts/workflows.test.ts`, `tests/edge/workspace-apps.test.ts`, `tests/integration/secondary-oauth.test.ts`, `tests/browser/acceptance.spec.ts`, `tests/browser/ai-agent.spec.ts`, `tests/browser/workspace-apps.spec.ts`.

---

### Task 1: Shared Contracts & `gmail.compose` Scope Upgrade

**Files:**
- Modify: `src/shared/contracts.ts:10-20`
- Modify: `src/accounts/oauth.ts:9-15,145-146`
- Modify: `src/ai/provider.ts:233-238`
- Test: `tests/contracts/workflows.test.ts`, `tests/edge/workspace-apps.test.ts`, `tests/integration/secondary-oauth.test.ts`

**Interfaces:**
- Produces:
  - `AgentPendingAction` discriminated union:
    - `{ kind: 'confirm_send_draft'; draftId: string; to: string[]; subject: string; bodyPreview: string; version: number; gmailDraftId?: string; gmailDraftUrl?: string }`
    - `{ kind: 'calendar_event_saved'; connectionId: string; calendarId: string; calendarSummary: string; eventId: string; summary: string; start: string; end: string; timeZone: string; action: 'created' | 'updated'; htmlLink?: string }`
    - `{ kind: 'classroom_turn_in_link'; connectionId: string; courseName: string; title: string; submissionState: 'NEW' | 'CREATED' | 'RECLAIMED_BY_STUDENT'; late?: boolean; dueText?: string; url: string }`
  - `ReplyDraft`: adds `gmailDraftId?: string; gmailDraftUrl?: string`.
  - `Conversation`: adds `allowedConnectionIds?: string[]`.
  - `AiInlineAttachment`: `{ mimeType: string; filename: string; base64Data: string }`, optional `attachments?: AiInlineAttachment[]` on `{ role: 'user'; content: string; attachments?: AiInlineAttachment[] }`.
  - `GOOGLE_SCOPES['mail.send'] = 'https://www.googleapis.com/auth/gmail.compose'`.

- [ ] **Step 1: Update scope expectations and add failing assertions**
  - Update `tests/edge/workspace-apps.test.ts:25` to assert `'mail.send': 'https://www.googleapis.com/auth/gmail.compose'`.
  - Update `tests/contracts/workflows.test.ts:16` and `tests/integration/secondary-oauth.test.ts:119` so `mail.send` checks `gmail.compose`, and add one test in `tests/contracts/workflows.test.ts` asserting a legacy token holding only `https://www.googleapis.com/auth/gmail.send` is still recognized as having `mail.send` capability.
- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run tests/contracts/workflows.test.ts tests/edge/workspace-apps.test.ts tests/integration/secondary-oauth.test.ts`
  - Expected: FAIL on `gmail.compose` mismatch and missing legacy `gmail.send` fallback.
- [ ] **Step 3: Implement contract & scope updates**
  - Update `src/shared/contracts.ts` (`Conversation`, `AgentPendingAction`, `ReplyDraft`).
  - Update `src/ai/provider.ts` (`AiInlineAttachment` and `user` variant of `AiMessage`).
  - Update `src/accounts/oauth.ts:11` to `'https://www.googleapis.com/auth/gmail.compose'`; update line 145 so `cap === 'mail.send'` accepts either `GOOGLE_SCOPES['mail.send']` or `'https://www.googleapis.com/auth/gmail.send'`, and include legacy `gmail.send` only as an accepted granted scope check (not requested on new grants).
- [ ] **Step 4: Run verification**
  - Run: `npm run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npx vitest run tests/contracts/workflows.test.ts tests/edge/workspace-apps.test.ts tests/integration/secondary-oauth.test.ts`
  - Expected: PASS (0 TS errors, all 3 files pass).
- [ ] **Step 5: Commit**
  - Run: `git add src/shared/contracts.ts src/accounts/oauth.ts src/ai/provider.ts tests/contracts/workflows.test.ts tests/edge/workspace-apps.test.ts tests/integration/secondary-oauth.test.ts; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; git commit -m "feat(contracts): upgrade mail.send to gmail.compose and extend agent action cards"`

---

### Task 2: Live Full-Context Gmail Helpers, Attachment Decoder & Real Gmail Drafts

**Files:**
- Create: `src/edge/attachments.ts`
- Modify: `src/edge/google-async.ts`
- Test: Create `tests/edge/live-gmail-attachments.test.ts`

**Interfaces:**
- Consumes: `AiInlineAttachment`, `AiMessage`, `AppError` from Task 1; `base64UrlDecode`, `base64UrlEncode` from `src/edge/d1-store.ts`.
- Produces (`src/edge/attachments.ts`):
  - `export const MAX_RAW_ATTACHMENT_BYTES = 2 * 1024 * 1024;`
  - `export const MAX_TEXT_ATTACHMENT_CHARS = 24576;`
  - `export const MAX_MULTIMODAL_BYTES = 1_572_864;`
  - `export interface GmailAttachmentMeta { attachmentId: string; filename: string; mimeType: string; size: number }`
  - `export type DecodedAttachmentResult = { kind: 'text'; filename: string; mimeType: string; size: number; text: string; truncated: boolean } | { kind: 'multimodal'; filename: string; mimeType: string; size: number; attachment: AiInlineAttachment } | { kind: 'metadata_only'; filename: string; mimeType: string; size: number; reason: string }`
  - `export function extractAttachmentManifest(payload: Record<string, unknown>): GmailAttachmentMeta[]`
  - `export function decodeAttachmentPayload(options: { base64UrlData: string; mimeType: string; filename: string; multimodalSupported: boolean }): Promise<DecodedAttachmentResult>`
- Produces (`src/edge/google-async.ts`):
  - `export interface LiveGmailMessageSummary { connectionId: string; accountEmail: string; messageId: string; threadId: string; from: string; subject: string; date: string; snippet: string; internalDateMs: number; attachments: GmailAttachmentMeta[] }`
  - `export interface LiveGmailMessageFull extends LiveGmailMessageSummary { to: string; cc: string; rfcMessageId: string; references: string; body: string }`
  - `export function listGmailMessagesLiveAsync(options: { accessToken: string; connectionId: string; accountEmail: string; q?: string; limit?: number; format?: 'metadata' | 'full'; fetchImpl?: typeof fetch }): Promise<LiveGmailMessageSummary[]>`
  - `export function readGmailMessageLiveAsync(options: { accessToken: string; connectionId: string; accountEmail: string; messageId: string; fetchImpl?: typeof fetch }): Promise<LiveGmailMessageFull>`
  - `export function readGmailAttachmentAsync(options: { accessToken: string; messageId: string; attachmentId: string; mimeType: string; filename: string; multimodalSupported: boolean; fetchImpl?: typeof fetch }): Promise<DecodedAttachmentResult>`
  - `export function createGmailDraftAsync(options: { accessToken: string; to: string[]; subject: string; body: string; threadId?: string; inReplyTo?: string; references?: string; fetchImpl?: typeof fetch }): Promise<{ gmailDraftId: string; threadId?: string; gmailDraftUrl: string }>`
  - `export function getGmailDraftAsync(options: { accessToken: string; gmailDraftId: string; fetchImpl?: typeof fetch }): Promise<{ gmailDraftId: string; to: string[]; subject: string; body: string } | null>`
  - `export function deleteGmailDraftAsync(options: { accessToken: string; gmailDraftId: string; fetchImpl?: typeof fetch }): Promise<boolean>`

- [ ] **Step 1: Write failing tests in `tests/edge/live-gmail-attachments.test.ts`**
  - `extractsManifestWithoutDownloadingBytes`: nested multipart MIME returns `{ attachmentId, filename, mimeType, size }[]` and excludes inline body text parts.
  - `decodesUtf8TextAndTruncatesAt24Kb`: decodes `text/plain`, `application/json`, `text/csv`, `text/calendar` and sets `truncated: true` at 24576 chars.
  - `enforcesSizeLimitsAndGuardsCorruptDocx`: rejects raw payloads > 2 MB with `ATTACHMENT_TOO_LARGE`; extracts text from a minimal valid `.docx` ZIP containing `word/document.xml` (both stored and deflate-raw via `DecompressionStream`); rejects corrupt ZIP or decompressed output > 2 MB with `INVALID_ATTACHMENT` / `ATTACHMENT_TOO_LARGE` without throwing unhandled errors.
  - `returnsMultimodalForSmallPdfOrImageOnlyWhenSupported`: PDF/PNG `<= 1_572_864` bytes returns `kind: 'multimodal'` when `multimodalSupported: true` and `kind: 'metadata_only'` with clear reason when `false`; PDF `> 1_572_864` bytes returns `metadata_only`.
  - `listsAndReadsFullGmailMessagesLive`: verifies `listGmailMessagesLiveAsync` returns sorted summaries with manifest, and `readGmailMessageLiveAsync` decodes full body (up to 16000 chars, HTML-stripped fallback) and headers (`to`, `cc`, `from`, `subject`, `date`, `rfcMessageId`, `references`).
  - `createsReadsAndDeletesGmailDraftNeverCallsSend`: asserts `POST /gmail/v1/users/me/drafts` (both reply with `threadId` and new compose without `threadId`), `GET /drafts/{id}` returns decoded `{ to, subject, body }` (or `null` on `404`), `DELETE /drafts/{id}` returns `true`, and **zero** requests hit `/messages/send`.
  - `encodesMultimodalAttachmentsForGeminiAnthropicAndOpenAi`: verifies `callGeminiAsync` (`inlineData`), `callUniversalAiSingleKeyAsync` Anthropic (`image`/`document` base64 source), and OpenAI-compat (`image_url` data URI / text note for PDF).
- [ ] **Step 2: Run test to verify failure**
  - Run: `npx vitest run tests/edge/live-gmail-attachments.test.ts`
  - Expected: FAIL (`Cannot find module '../../src/edge/attachments.js'`).
- [ ] **Step 3: Implement `src/edge/attachments.ts` and extend `src/edge/google-async.ts`**
  - In `src/edge/attachments.ts`: implement pure-Web ZIP central-directory/local-header parser reading `word/document.xml` using `DecompressionStream('deflate-raw')` (zero Node imports), aborting if declared or streamed inflated size exceeds `MAX_RAW_ATTACHMENT_BYTES`, stripping XML tags + decoding XML entities cleanly. Enforce UTF-8 MIME allowlist (`text/*`, `application/json`, `application/csv`, `text/csv`, `application/xml`, `text/calendar`, `.md`/`.txt`/`.csv`/`.json`/`.ics`).
  - In `src/edge/google-async.ts`: add the 6 live Gmail/Draft helpers reusing `edgeFetch`, `googleGetJson`, `encodeMimeSubject`, `foldWords`, `headerSafe`, and `extractMimeText`. Add `gmailDraftUrl` formatted as `https://mail.google.com/mail/u/0/#drafts?compose=${encodeURIComponent(id)}`. Extend `callGeminiAsync` and `callUniversalAiSingleKeyAsync` (Anthropic + OpenAI-compat branches) to emit `message.attachments` parts.
- [ ] **Step 4: Run verification**
  - Run: `npm run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npx vitest run tests/edge/live-gmail-attachments.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - Run: `git add src/edge/attachments.ts src/edge/google-async.ts tests/edge/live-gmail-attachments.test.ts; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; git commit -m "feat(edge): add live full-context Gmail, safe attachment decoder, and Gmail Drafts"`

---

### Task 3: Live Full-Context Classroom & Direct Live Calendar Helpers

**Files:**
- Modify: `src/providers/google-calendar.ts:5,15-21`
- Modify: `src/edge/google-async.ts:742-766` (add `htmlLink` + new exported functions)
- Test: Create `tests/edge/live-classroom-calendar.test.ts`

**Interfaces:**
- Consumes: `CalendarEvent`, `CalendarTime`, `assertCalendarOwnership` from `src/providers/google-calendar.ts`; `listCalendarsAsync`, `googleGetJson`, `edgeFetch` from `src/edge/google-async.ts`.
- Produces:
  - `CalendarEvent.htmlLink?: string` (preserved in `parseEvent` and `parseCalendarEvent`).
  - `export interface ClassroomMaterial { kind: 'driveFile' | 'link' | 'form' | 'youtubeVideo'; title: string; url?: string; id?: string }`
  - `export interface LiveClassroomItem { connectionId: string; courseId: string; courseName: string; courseworkId: string; title: string; description: string; due?: { kind: 'unknown' } | { kind: 'date'; date: string } | { kind: 'instant'; at: string; zone: string }; materials: ClassroomMaterial[]; submissionState?: 'NEW' | 'CREATED' | 'TURNED_IN' | 'RETURNED' | 'RECLAIMED_BY_STUDENT'; late?: boolean; url: string }`
  - `export function listClassroomLiveAsync(options: { accessToken: string; connectionId: string; maxCourses?: number; maxCourseworkPerCourse?: number; courseQuery?: string; fetchImpl?: typeof fetch }): Promise<LiveClassroomItem[]>`
  - `export function listCalendarEventsLiveAsync(options: { accessToken: string; connectionId: string; calendarId: string; timeMin?: string; timeMax?: string; query?: string; limit?: number; fetchImpl?: typeof fetch }): Promise<CalendarEvent[]>`
  - `export function patchCalendarEventLiveAsync(options: { accessToken: string; connectionId: string; calendarId: string; eventId: string; etag?: string; patch: { summary?: string; description?: string; start?: CalendarTime; end?: CalendarTime }; fetchImpl?: typeof fetch }): Promise<CalendarEvent>`

- [ ] **Step 1: Write failing tests in `tests/edge/live-classroom-calendar.test.ts`**
  - `listsClassroomLiveFullContextReadOnly`: asserts `courseName`, `description` (truncated at 8000 chars), all 4 `materials` types (`driveFile`, `link`, `form`, `youtubeVideo`), batched `studentSubmissions?userId=me&pageSize=100` `submissionState` and `late`, `alternateLink`, and verifies **only `GET` requests** are made (never `turnIn` or any POST/PATCH).
  - `listsCalendarEventsLiveWithHtmlLink`: queries `singleEvents=true&orderBy=startTime` and preserves `htmlLink`, `etag`, `extendedProperties`, `attendees`.
  - `patchesManualCalendarEventWithEtagAndRejectsUnsupported`:
    - Succeeds on a writable calendar (`owner`/`writer`) for a non-WorkEnvoy manual event, sending `If-Match: <currentEtag>`, patching only provided `{ summary, description, start, end }`, **not** sending `extendedProperties` in the PATCH body (so existing private properties aren't clobbered), and returning `htmlLink`.
    - Rejects read-only calendar (`reader`/`freeBusyReader`) with `CALENDAR_UNWRITABLE`.
    - Rejects manual event with `attendees`, `conferenceData`, `recurrence`, or `recurringEventId` with `UNSUPPORTED_EVENT`.
    - Rejects stale caller `etag` (mismatch with GET or HTTP `412`) with `REMOTE_CONFLICT`.
    - Leaves `upsertCalendarEventAsync` rejecting foreign events with `FOREIGN_EVENT`.
- [ ] **Step 2: Run test to verify failure**
  - Run: `npx vitest run tests/edge/live-classroom-calendar.test.ts`
  - Expected: FAIL (`listClassroomLiveAsync is not exported` / `patchCalendarEventLiveAsync is not exported`).
- [ ] **Step 3: Implement `htmlLink` preservation and live Classroom / Calendar helpers**
  - Update `src/providers/google-calendar.ts` (`CalendarEvent` & `parseEvent`) and `parseCalendarEvent` in `src/edge/google-async.ts` to preserve `htmlLink` only when it is a valid `https://` string.
  - Implement `listClassroomLiveAsync`, `listCalendarEventsLiveAsync`, and `patchCalendarEventLiveAsync` in `src/edge/google-async.ts`. Keep `upsertCalendarEventAsync` and `assertCalendarOwnership` strict and unchanged.
- [ ] **Step 4: Run verification**
  - Run: `npm run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npx vitest run tests/edge/live-classroom-calendar.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - Run: `git add src/providers/google-calendar.ts src/edge/google-async.ts tests/edge/live-classroom-calendar.test.ts; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; git commit -m "feat(edge): add live full-context Classroom read and manual Calendar patch helper"`

---

### Task 4: Scoped Live Edge Agent Loop, Subrequest Budget & Safe Draft Send Consistency

**Files:**
- Modify: `src/edge/worker.ts:629-1025,1330-1430`
- Test: Create `tests/edge/live-agent-scoped.test.ts`

**Interfaces:**
- Consumes: Task 1 contracts (`AgentPendingAction`, `Conversation.allowedConnectionIds`, `ReplyDraft.gmailDraftId`/`gmailDraftUrl`); Task 2 helpers (`listGmailMessagesLiveAsync`, `readGmailMessageLiveAsync`, `readGmailAttachmentAsync`, `createGmailDraftAsync`, `getGmailDraftAsync`, `deleteGmailDraftAsync`); Task 3 helpers (`listClassroomLiveAsync`, `listCalendarEventsLiveAsync`, `patchCalendarEventLiveAsync`, `CalendarEvent.htmlLink`).
- Produces (`src/edge/worker.ts`):
  - `MAX_AGENT_SUBREQUESTS = 35` wrapping both Google REST calls and LLM calls inside `runEdgeAgentCommand`.
  - Per-invocation `tokenCache: Map<string, Promise<{ accessToken: string; grant: GoogleGrantRecord }>>`.
  - `allowedConnectionIds` persisted onto `Conversation` in D1 on `agent.run` when passed as an array (including `[]`), defaulting to active non-paused accounts when omitted on a brand-new conversation.
  - Toolset `EDGE_AGENT_TOOLS`: removes D1-only `list_sources`, `create_reply_draft`, and `add_to_calendar`; adds `gmail_list_live`, `gmail_read_live`, `gmail_read_attachment`, `gmail_create_draft`, `classroom_list_live`, `calendar_list_events_live`, `calendar_upsert_event_live`; keeps `list_accounts`, `search_messages`, `list_calendars`, `list_tasks`, `preview_route`, `create_task`, `update_task`, `complete_task`, `categorize_task`, and `WORKSPACE_TOOL_NAMES` (all account-scoped to `allowedSet`).
  - `executeConfirmedDraftSend`: if `draft.gmailDraftId` is set and the account holds `gmail.compose`, fetches `getGmailDraftAsync` and verifies exact `{ to, subject, body }` match (failing closed with `DRAFT_DIVERGED` if missing or edited); after successful `sendGmailReplyAsync`, calls best-effort `deleteGmailDraftAsync`.

- [ ] **Step 1: Write failing tests in `tests/edge/live-agent-scoped.test.ts`**
  - `enforcesFailClosedAccountScopingAcrossAllTools`: passing `allowedConnectionIds: [accA]` blocks `gmail_read_live`, `WORKSPACE_TOOL_NAMES` (`orbitdesk_search_drive`), `calendar_upsert_event_live`, and filters `list_calendars` / `list_tasks` / `list_accounts` from returning `accB` data; passing `allowedConnectionIds: []` returns zero data from any Google account and persists `[]` on the `Conversation` record.
  - `mergesFiveAccountsWithinAgentSubrequestBudget`: with 5 connected accounts and a `gmail_list_live` request (`limit: 5`), verifies parallel per-account `maxResults = 3`, merged descending by date, token lookup cached once per account, and total `fetch` subrequests `<= 35`. When a simulated call hits `MAX_AGENT_SUBREQUESTS`, returns a partial-result JSON object naming which accounts were checked instead of crashing the turn.
  - `gmailCreateDraftSyncsToGmailWhenComposePresentAndNeverSends`: calls `gmail_create_draft` on an account with `gmail.compose` → saves D1 `ReplyDraft` with `gmailDraftId`/`gmailDraftUrl`, emits `confirm_send_draft` with both fields, never calls `/messages/send`; on legacy `gmail.send`-only account → saves D1-only draft with `gmailDraftSynced: false`.
  - `classroomListLiveEmitsTurnInLinkOnlyForUnsubmitted`: emits `classroom_turn_in_link` for `NEW`, `CREATED`, and `RECLAIMED_BY_STUDENT`, omits for `TURNED_IN` and `RETURNED`, and performs zero non-GET Classroom calls.
  - `calendarUpsertEventLiveHandlesCreateAndManualPatch`: creates new event via `upsertCalendarEventAsync` with synthetic `taskId: 'chat:<hash>'` and `orbitdesk: 'v1'`; updates existing manual event via `patchCalendarEventLiveAsync` when `eventId` is supplied; emits `calendar_event_saved` with `htmlLink` and `action: 'created' | 'updated'`.
  - `failsClosedWhenGmailDraftDivergedAndDeletesAfterCleanSend`:
    - When Gmail draft matches D1 snapshot, `executeConfirmedDraftSend` sends via `messages/send` and calls `DELETE /drafts/{gmailDraftId}`.
    - When Gmail draft body/subject/to changed (or returns `404`), `executeConfirmedDraftSend` throws `DRAFT_DIVERGED` and makes **zero** calls to `/messages/send`.
  - `injectsMultimodalAttachmentIntoNextLlmRound`: when `gmail_read_attachment` returns `kind: 'multimodal'`, appends a `{ role: 'user', content: ..., attachments: [...] }` message to `history` for the next LLM round so Gemini/Anthropic/OpenAI-compat receives the binary inline while `tool` JSON carries metadata only.
- [ ] **Step 2: Run test to verify failure**
  - Run: `npx vitest run tests/edge/live-agent-scoped.test.ts`
  - Expected: FAIL (new live tools and divergence check not yet wired).
- [ ] **Step 3: Implement changes in `src/edge/worker.ts`**
  - Update `EDGE_AGENT_SYSTEM_PROMPT` to reinforce: untrusted-data boundary for emails/attachments/Classroom/Calendar, always use live tools, never auto-send, always surface Turn-In links for un-submitted Classroom work, and confirm Calendar changes cleanly.
  - Implement `allowedSet` resolution + `Conversation.allowedConnectionIds` persistence, `MAX_AGENT_SUBREQUESTS = 35` budgeted `fetchImpl`, `tokenCache`, all 7 live tools, strict filtering on `list_accounts`/`list_calendars`/`list_tasks`/`WORKSPACE_TOOL_NAMES`, and removal of `list_sources`/`create_reply_draft`/`add_to_calendar`.
  - Update `executeConfirmedDraftSend` with the `getGmailDraftAsync` divergence guard and post-send best-effort `deleteGmailDraftAsync`.
  - Ensure `gmail_read_attachment` determines `multimodalSupported` from the active provider's protocol (`gemini`, `anthropic`, or `openai`).
- [ ] **Step 4: Run verification**
  - Run: `npm run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npx vitest run tests/edge/`
  - Expected: PASS (all edge suites including `live-agent-scoped.test.ts`).
- [ ] **Step 5: Commit**
  - Run: `git add src/edge/worker.ts tests/edge/live-agent-scoped.test.ts; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; git commit -m "feat(agent): wire scoped live Workspace tools, subrequest budget, and draft divergence guard"`

---

### Task 5: Chat-First Minimal UI, Account Access Chips, 1-Tap AI Banner & Inline Action Cards

**Files:**
- Modify: `src/ui/icons.ts` (add `'menu'` and `'external'` icons if absent)
- Modify: `src/ui/main.ts`
- Modify: `src/ui/styles.css`
- Test: Create `tests/browser/chat-first-agent.spec.ts`
- Test: Modify navigation helpers in `tests/browser/acceptance.spec.ts`, `tests/browser/ai-agent.spec.ts`, `tests/browser/workspace-apps.spec.ts`

**Interfaces:**
- Consumes: Task 1 contracts (`AgentPendingAction`, `Conversation.allowedConnectionIds`, `ReplyDraft.gmailDraftId`/`gmailDraftUrl`); Task 4 `agent.run` payload `{ conversationId, text, allowedConnectionIds }`.
- Produces:
  - Default route `/` (empty hash) renders `'Chat'` view directly with a slim top bar (`[☰]`, `WorkEnvoy`, `[+ New]`, theme toggle, settings shortcut) instead of the 8-tab sidebar/bottom-nav landing layout.
  - Slide-out drawer (`data-testid="chat-drawer"`): `+ New chat`, conversations list, primary links (`Accounts`, `Pending Drafts` with badge count, `AI & Settings`), and a collapsed `<details>` **Workspace Views** group (`Dashboard`, `Tasks`, `Routing`, `Activity`).
  - Per-chat Account Access Chips bar (`data-testid="account-access-bar"`): toggles active non-paused accounts, initializes from `activeConversation.allowedConnectionIds` (or all active accounts ON if unset), includes `+ Add` chip navigating to `Accounts`, and sends `allowedConnectionIds` with every `agent.run`.
  - 1-Tap AI Activation Banner (`data-testid="ai-activate-banner"`): when `ai.configuredProviders.length > 0` and `(!settings.aiEnabled || !settings.aiConsent)`, renders inside Chat with one button saving `{ ...settings, aiEnabled: true, aiConsent: true }` via `settings.save`.
  - Inline action cards (`renderPendingActionCard`, `0` `innerHTML`, `https://` URL validation helper `safeHttpsUrl`):
    - `confirm_send_draft`: shows recipient, subject, preview, optional **Open in Gmail Drafts** (`safeHttpsUrl`), and **Approve & Send** button that looks up the full `ReplyDraft` from `state.drafts` and opens `confirmReply(draft)` modal **right inside Chat** (full body + *"I authorize this exact message"* checkbox).
    - `calendar_event_saved`: shows action badge (`Created` / `Updated`), summary, calendar name, time, optional **View in Calendar** link (`safeHttpsUrl`), and triggers a subtle in-app toast (`role="status"`) on newly returned events.
    - `classroom_turn_in_link`: shows course name, title, status badge (`Attached · Not turned in` for `CREATED`, `Missing` for `NEW`, `Reclaimed` for `RECLAIMED_BY_STUDENT`), optional `Late` badge, and 1-tap **Open Assignment to Turn In** link (`safeHttpsUrl`).

- [ ] **Step 1: Write failing Playwright tests in `tests/browser/chat-first-agent.spec.ts` and update nav helpers**
  - Update `open` / `openView` helpers in `tests/browser/acceptance.spec.ts`, `tests/browser/ai-agent.spec.ts`, and `tests/browser/workspace-apps.spec.ts` to open the drawer (`[aria-label="Open menu"]`), expand `Workspace Views` when navigating to `Dashboard`/`Tasks`/`Routing`/`Activity`, and click the target view button.
  - Add `tests/browser/chat-first-agent.spec.ts` covering:
    - `opensDirectlyToChatFirstScreen`: `/` lands on Chat with slim top bar, no 8-tab bar visible until drawer opens, starter prompts visible, light & dark themes readable on desktop (`1280x800`) and mobile (`390x844`) with zero horizontal overflow.
    - `togglesAccountChipsAndPassesAllowedConnectionIds`: toggling off `bmu.edu.in` sends `allowedConnectionIds: ['personal']` in `agent.run` payload and persists across reload via conversation state.
    - `showsOneTapAiActivationBannerWhenKeyReady`: when `configuredProviders: ['gemini']` and `aiEnabled: false`, clicking **Enable WorkEnvoy Agent** calls `settings.save` with `aiEnabled: true, aiConsent: true`.
    - `rendersActionCardsAndAttachmentsXssSafely`: renders `confirm_send_draft` (clicking **Approve & Send** opens full-body dialog without leaving Chat and requires checkbox before sending), `calendar_event_saved` (shows link + toast, rejects `javascript:` URLs), `classroom_turn_in_link` (shows 1-tap link), and verifies untrusted `<img onerror=...>` / `<script>` payloads in summaries/titles/filenames render strictly as literal text with zero execution.
    - `drawerListsPrimaryLinksAndCollapsedLegacyViews`: confirms `Accounts`, `Pending Drafts`, `AI & Settings` are top-level drawer entries and `Dashboard`/`Tasks`/`Routing`/`Activity` sit inside a collapsed `<details>` element.
- [ ] **Step 2: Run Playwright test to verify failure**
  - Run: `npx playwright test tests/browser/chat-first-agent.spec.ts`
  - Expected: FAIL (new Chat-First layout, drawer, and chips not yet implemented).
- [ ] **Step 3: Implement Chat-First UI in `src/ui/icons.ts`, `src/ui/main.ts`, and `src/ui/styles.css`**
  - Add `'menu'` and `'external'` icons in `src/ui/icons.ts`.
  - Default `view` to `'Chat'` when hash is empty or unrecognized.
  - Build slim top bar + slide-out drawer shell (focus-safe Escape/backdrop close) preserving direct access to `Accounts`, `Replies`, `Settings`, and collapsed legacy views.
  - Add Account Access Chips bar above the composer, 1-tap AI Activation Banner, starter prompt chips (concise live-agent prompts), `safeHttpsUrl` helper, inline action card renderers (`confirm_send_draft` opening `confirmReply()` inline, `calendar_event_saved` + toast, `classroom_turn_in_link`), and responsive mobile safe-area CSS for Android 16.
- [ ] **Step 4: Run verification**
  - Run: `npm run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npx playwright test`
  - Expected: PASS (all browser specs including `chat-first-agent.spec.ts`).
- [ ] **Step 5: Commit**
  - Run: `git add src/ui/icons.ts src/ui/main.ts src/ui/styles.css tests/browser/chat-first-agent.spec.ts tests/browser/acceptance.spec.ts tests/browser/ai-agent.spec.ts tests/browser/workspace-apps.spec.ts; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; git commit -m "feat(ui): redesign WorkEnvoy into Chat-First Live Agent with account chips and action cards"`

---

### Task 6: Full Suite Verification, Edge Build, Live Worker Deploy & Android Phone Check

**Files:**
- Verification, deploy, and git sync only (no source edits).

- [ ] **Step 1: Run full typecheck, Vitest, Playwright, and Edge build**
  - Run: `npm run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npx vitest run; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npx playwright test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; npm run build:edge`
  - Expected: 0 TS errors, all Vitest and Playwright tests green, `dist/edge/worker.mjs` built cleanly.
- [ ] **Step 2: Deploy to live Cloudflare Worker**
  - Run: `wrangler deploy`
  - Expected: `Deployed orbitdesk-edge` with new Version ID.
- [ ] **Step 3: Live verification on USB-connected Android 16 phone (`LAVA LXX518`)**
  - Run: `& "C:\Users\anubh\AppData\Local\Android\Sdk\platform-tools\adb.exe" devices -l; & "C:\Users\anubh\AppData\Local\Android\Sdk\platform-tools\adb.exe" shell am start -n com.orbitdesk.app/.MainActivity`
  - Confirm app launches directly to Chat-First screen with zero crash logs (`adb logcat -d -s AndroidRuntime:E`), both `anubhav17826@gmail.com` and `anubhav.26ece@bmu.edu.in` appear as Account Access chips, and capture evidence screenshot if needed.
- [ ] **Step 4: Push `origin/main` and sync secondary checkout**
  - Run: `git status --short` (confirm `wrangler.toml` is **NOT** staged), then `git push origin main; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; git -C "C:\Anubhav Sharma\Projects\Orbitdesk" pull --ff-only origin main`.
  - Expected: `origin/main` and secondary checkout match new HEAD; local `wrangler.toml` stays uncommitted.
