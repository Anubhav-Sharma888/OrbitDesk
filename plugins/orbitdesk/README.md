# OrbitDesk Plugin & Multi-Account MCP Server

Connect AI assistants (**Antigravity**, **Gemini CLI**, **Claude Desktop**, and any MCP stdio client) to OrbitDesk's multi-account workspace (**Gmail**, **Google Calendar**, and **Google Classroom**).

## Data Modes (Zero Secrets Required)

| Mode | Flag / Env | What it accesses | Writes |
| :--- | :--- | :--- | :--- |
| **Demo sandbox** *(default)* | `--demo` | Real `AppService` with clearly labeled `(sample)` data, zero network calls | Sandbox only (no live email send or calendar writes) |
| **Export snapshot** *(real data, offline)* | `--export <path>` or `ORBITDESK_EXPORT_FILE=<path>` | A credential-free JSON bundle from OrbitDesk **Settings → Export workspace** | Read-only (mutations fail closed) |

> **Security invariant:** There is **no `send_reply` tool**. Sending any email always requires explicit exact-version owner confirmation in the OrbitDesk UI. No OAuth secrets or tokens ever enter this plugin or MCP server.

## Build the MCP Server

```powershell
cd "c:\Anubhav Sharma\AVI Work Projects\Automating Mailbox and Calender"
npm run build
# outputs dist/mcp/server.mjs
```

## Install in Each Assistant

### 1. Antigravity
Installed at `%USERPROFILE%\.gemini\config\plugins\orbitdesk\`. Manage/toggle it on the **Plugins / Customizations** page (`customization://orbitdesk`).

To use your real exported OrbitDesk workspace snapshot instead of demo data, add `"ORBITDESK_EXPORT_FILE": "C:/path/to/orbitdesk-export.json"` under `env` in `mcp_config.json` and refresh the plugin.

### 2. Gemini CLI (`~/.gemini/settings.json`)
```json
{
  "mcpServers": {
    "orbitdesk": {
      "command": "node",
      "args": ["c:/Anubhav Sharma/AVI Work Projects/Automating Mailbox and Calender/dist/mcp/server.mjs"],
      "env": {
        "ORBITDESK_EXPORT_FILE": "C:/path/to/orbitdesk-export.json"
      }
    }
  }
}
```

### 3. Claude Desktop (`claude_desktop_config.json`)
Same `mcpServers.orbitdesk` block as Gemini CLI above.

### 4. ChatGPT & Gemini Web Apps (Remote HTTPS Connectors)
Web apps like ChatGPT Connectors and Gemini web extensions require a **public HTTPS Streamable-HTTP MCP endpoint with OAuth 2.1**. OrbitDesk currently runs on an owner-only Google Apps Script web app (`access: MYSELF`), so it does not expose a public HTTPS endpoint yet. When migrating to the multi-tenant backend (`docs/roadmap.md`), wrap the same `TOOLS` / `handleMcpMessage` contract behind an authenticated HTTPS Streamable-HTTP adapter with per-user OAuth 2.1.

## Exposed Tools
- `orbitdesk_workspace_summary`
- `orbitdesk_list_accounts`
- `orbitdesk_plan_connection` *(selective Gmail / Calendar / Classroom permission planner for personal, work, and education accounts)*
- `orbitdesk_list_tasks` / `orbitdesk_get_task`
- `orbitdesk_list_sources` *(Gmail + Google Classroom coursework across all accounts)*
- `orbitdesk_list_calendars` / `orbitdesk_list_drafts` / `orbitdesk_list_routes` / `orbitdesk_list_activity`
- `orbitdesk_preview_route` *(dry-run)*
- `orbitdesk_create_task` *(demo mode only)*
- `orbitdesk_create_reply_draft` *(demo mode only; never sends)*
