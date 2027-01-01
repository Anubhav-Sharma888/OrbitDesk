---
name: workenvoy
description: Query and plan WorkEnvoy multi-account Gmail, Google Calendar, and Google Classroom workflows through the workenvoy-mcp server.
---

# WorkEnvoy Plugin Workflow

Use the `workenvoy_*` MCP tools exposed by `workenvoy-mcp` to inspect tasks, deadlines, imported Gmail/Classroom sources, routing rules, reply drafts, and selective per-account permissions.

## Operating Rules

1. Start with `workenvoy_workspace_summary` or `workenvoy_list_accounts` to verify whether the server is running in `demo` (sample data only) or `export` (read-only JSON snapshot of real WorkEnvoy data). State the mode clearly to the user before answering.
2. When onboarding a personal, work (Google Workspace), or education (Google Classroom) account, call `workenvoy_plan_connection` with least-privilege access levels (`gmail`: `off|read|read_send`, `calendar`: `off|list|read|read_write`, `classroom`: `off|read`). Remind the user about:
   - Adding the email under GCP Console → **Google Auth platform → Audience → Test users** while the OAuth app is in `Testing` status.
   - Using a single-account Incognito/private window for secondary/work/education accounts (avoids Google Apps Script's multi-login redirect bug).
   - Institution Workspace policies (`admin_policy_enforced` / `access_blocked`) if connecting a school or work account.
3. For tasks, always keep **Official deadlines** distinct from **Personal plans**, and label date-only deadlines as `8 PM IST default · source time unspecified`.
4. For replies, you may inspect drafts with `workenvoy_list_drafts` or create a draft in demo mode with `workenvoy_create_reply_draft`. Never claim an email was sent — sending requires explicit human confirmation inside the WorkEnvoy UI.
5. For routing changes, use `workenvoy_preview_route` (dry-run only; never mutates calendars).
