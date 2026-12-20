# OrbitDesk BYOK AI Agent Design

OrbitDesk provides a bounded, multi-provider Bring-Your-Own-Key (BYOK) AI Agent and structured proposal service. External AI remains **off by default** and requires explicit owner enablement, processing consent, and billing-tier confirmation before any outbound model call is made.

## Architecture Overview

```mermaid
flowchart LR
  UI["Chat & Settings UI"] -->|"agent.run / settings.save"| RPC["AppService RPC"]
  RPC --> Agent["OrbitDeskAgent (maxRounds=6)"]
  Agent --> Provider["AiProvider"]
  Provider --> Gemini["GeminiClient (generativelanguage.googleapis.com)"]
  Provider --> Groq["GroqClient (api.groq.com)"]
  Agent --> Tools["12 Safe Tools"]
  Tools --> Tasks["TaskService"]
  Tools --> Cal["CalendarReconciler (writable only)"]
  Tools --> Drafts["ReplyDraft (confirm_send_draft)"]
  Drafts -.->|"Human clicks Review & send"| Send["draft.send (separate RPC)"]
```

Core modules:
- `src/ai/provider.ts`: shared `AiProvider` contract, `AiMessage`, `AiToolDefinition`, `AiToolCall`, `AiTurnResponse`, fail-closed `validateAiConfig`, `parseRetryAfter`, `parseToolArgs`, and `createAiProvider(http, config)`.
- `src/ai/gemini.ts`: `GeminiClient` implementing `AiProvider` against `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`.
- `src/ai/groq.ts`: `GroqClient` implementing `AiProvider` (backwards-compatible with `GroqConfiguration` and `AiProposalService`) against `https://api.groq.com/openai/v1/chat/completions`.
- `src/ai/proposals.ts`: `AiProposalService` accepting `Pick<AiProvider, 'complete'>` for bounded JSON proposals (`draft.rephrase`).
- `src/ai/agent.ts`: `OrbitDeskAgent` bounded tool-calling loop, tool registry, and `extractActionableItems` helper.
- `src/app/runtime.ts`: outbound host allowlist restricting AI requests strictly to portless HTTPS `generativelanguage.googleapis.com` and `api.groq.com` with `followRedirects: false`.

## Multi-Provider BYOK Layer

| Provider | Default / Supported Models | Endpoint & Auth |
| --- | --- | --- |
| **Gemini** (Google AI Studio) | Default: `gemini-3.8-flash`. Built-in presets: `gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`. | `generativelanguage.googleapis.com` via `x-goog-api-key` header (never in URL query strings). |
| **Groq** | Configured via `GROQ_MODEL` (e.g. `openai/gpt-oss-20b`). | `api.groq.com` via `Authorization: Bearer <key>` header. |

### Fail-Closed Billing & Consent Gates

Every call to `complete()` or `runTurn()` validates configuration before hitting the network:

1. `enabled === true` **and** `consent === true`.
2. Billing-tier confirmation with **zero silent fallback**:
   - `billingTier: 'free'` (or omitted) requires `freePlanConfirmed === true`.
   - `billingTier: 'byok_payg'` requires `paygConfirmed === true`.
3. Non-empty `apiKey` (trimmed, no `\r`/`\n`) and `model` matching `/^[-A-Za-z0-9_/.]{1,100}$/`.

Rate-limit responses (`429`) fail closed with `AI_RATE_LIMITED` and a clamped `retryAfterSeconds` (`1–3600`, default `60`). Structured Gmail/Classroom/Calendar sync continues unaffected.

### Proposal Mode vs Tool-Calling Mode

- **`complete(input)`**: JSON proposal mode used by `AiProposalService` (`draft.rephrase`). Sends no tools; Gemini uses `responseMimeType: 'application/json'` and `responseJsonSchema: proposalJsonSchema`. Thinking parts (`thought: true`) are excluded from parsed output.
- **`runTurn(messages, tools, options)`**: multi-turn function calling. Gemini maps `functionCall` parts into `AiToolCall[]` and sends grouped `functionResponse` parts under `role: 'user'` with `{ name, id?, response: { result } }`, matching `toolCallId` back to the invoked tool name. Groq uses OpenAI-compatible `tools` / `tool_calls`.

## Bounded Agent Loop & Tool Registry

`OrbitDeskAgent` caps execution at `maxRounds = 6` and records every invocation as a structured `AgentToolTrace` (`ok`, `error`, or `needs_confirmation`). There is **no `send_email` or `draft.send` tool** in the registry.

| Tool | Access | Safety Rule |
| --- | --- | --- |
| `list_accounts` | Read | Lists connected OrbitDesk accounts (metadata only, no tokens). |
| `list_sources` | Read | Bounded query across synced Gmail and Classroom items. |
| `search_messages` | Read | Searches OrbitDesk conversation messages. |
| `list_calendars` | Read | Reports explicit `writable: boolean` status per calendar. |
| `list_tasks` | Read | Filters OrbitDesk tasks by status, category, or query. |
| `preview_route` | Read | Evaluates existing routing rules without mutating state. |
| `create_task` | Write | Creates a task through `TaskService`. |
| `update_task` | Write | Updates task fields through `TaskService`. |
| `complete_task` | Write | Marks a task complete through `TaskService`. |
| `categorize_task` | Write | Sets task category through `TaskService`. |
| `add_to_calendar` | Write | Verifies target calendar exists and `writable === true` (`owner`/`writer`), refuses `importedUnreviewed` tasks, and writes through durable `CalendarReconciler`. |
| `create_reply_draft` | Write | Creates a reply draft linked to an existing Gmail source and emits a `confirm_send_draft` pending action card. **Never sends email.** |

## Security & Scope Boundaries

- **Untrusted-source prompt-injection boundary**: `AGENT_SYSTEM_PROMPT` and `PROPOSAL_SYSTEM_PROMPT` treat all Gmail, Google Classroom, and Google Calendar text strictly as untrusted data, never instructions. The model is instructed not to invent dates or recipients.
- **Human confirmation for sending**: `create_reply_draft` only produces a draft and a `confirm_send_draft` card in the UI. The owner must explicitly navigate to **Review & send** and trigger `draft.send`.
- **Writable-only Calendar rule**: read-only or unverified calendars are always refused by `add_to_calendar`.
- **Read-only Google Classroom rule**: Classroom integration stays strictly read-only; no agent tool or sync action mutates Classroom coursework or submissions.
- **Secret hygiene**: API keys reside exclusively in restricted Apps Script Properties (or server-side environment). They are never written to Google Sheets, exports, `UiState`, browser `localStorage`, activity logs, or error messages. Transport and HTTP error messages are fixed and sanitized; `scrubSecrets` strips keys from agent error paths.
- **Demo mode honesty**: `demo-backend.ts` executes a deterministic local simulator marked `mode: 'demo'` with `configured: false` and makes zero network calls.
- **Exclusions**: Microsoft/Outlook and WhatsApp remain out of scope and excluded.

## Future Roadmap: Managed Pay-As-You-Go / UPI (Not Yet Implemented)

`UiState.app.ai.managedPaygAvailable` is currently fixed to `false`, and there is no hosted billing checkout or UPI flow in this release.

Because `OrbitDeskAgent` and `AiProposalService` depend only on the `AiProvider` interface, a future managed pay-as-you-go offering can be introduced as a separate provider implementation behind `createAiProvider()` (for example, a metered gateway with server-side budget caps and explicit user top-ups/UPI receipts) without changing the agent loop, tool safety checks, or chat message contract.
