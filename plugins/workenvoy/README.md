# WorkEnvoy Plugin & Multi-Account MCP Server

Connect AI assistants (**Antigravity**, **Gemini CLI**, **Claude Desktop**, and any MCP stdio client) to WorkEnvoy's multi-account workspace (**Gmail**, **Google Calendar**, and **Google Classroom**).

## Data Modes (Zero Secrets Required)

| Mode | Flag / Env | What it accesses | Writes |
| :--- | :--- | :--- | :--- |
| **Demo sandbox** *(default)* | `--demo` | Real `AppService` with clearly labeled `(sample)` data, zero network calls | Sandbox only (no live email send or calendar writes) |
| **Export snapshot** *(real data, offline)* | `--export <path>` or `WORKENVOY_EXPORT_FILE=<path>` | A credential-free JSON bundle from WorkEnvoy **Settings → Export workspace** | Read-only (mutations fail closed) |

> **Security invariant:** There is **no `send_reply` tool**. Sending any email always requires explicit exact-version owner confirmation in the WorkEnvoy UI. No OAuth secrets or tokens ever enter this plugin or MCP server.

## Build the MCP Server

```powershell
cd "<path-to-workenvoy>"
npm run build
# outputs dist/mcp/server.mjs
```

## Install in Each Assistant

### 1. Antigravity
Installed at `%USERPROFILE%\.gemini\config\plugins\workenvoy\`. Manage/toggle it on the **Plugins / Customizations** page (`customization://workenvoy`).

To use your real exported WorkEnvoy workspace snapshot instead of demo data, add `"WORKENVOY_EXPORT_FILE": "C:/path/to/workenvoy-export.json"` under `env` in `mcp_config.json` and refresh the plugin.

### 2. Gemini CLI (`~/.gemini/settings.json`)
```json
{
  "mcpServers": {
    "workenvoy": {
      "command": "node",
      "args": ["<path-to-workenvoy>/dist/mcp/server.mjs"],
      "env": {
        "WORKENVOY_EXPORT_FILE": "C:/path/to/workenvoy-export.json"
      }
    }
  }
}
```

### 3. Claude Desktop (`claude_desktop_config.json`)
Same `mcpServers.workenvoy` block as Gemini CLI above.

### 4. ChatGPT & Gemini Web Apps (Remote HTTPS Connectors)
Web apps like ChatGPT Connectors and Gemini web extensions require a **public HTTPS Streamable-HTTP MCP endpoint with OAuth 2.1**. WorkEnvoy currently runs on an owner-only Google Apps Script web app (`access: MYSELF`), so it does not expose a public HTTPS endpoint yet. When migrating to the multi-tenant backend (`docs/roadmap.md`), wrap the same `TOOLS` / `handleMcpMessage` contract behind an authenticated HTTPS Streamable-HTTP adapter with per-user OAuth 2.1.

## Exposed Tools
- `workenvoy_workspace_summary`
- `workenvoy_list_accounts`
- `workenvoy_plan_connection` *(selective Gmail / Calendar / Classroom permission planner for personal, work, and education accounts)*
- `workenvoy_list_tasks` / `workenvoy_get_task`
- `workenvoy_list_sources` *(Gmail + Google Classroom coursework across all accounts)*
- `workenvoy_list_calendars` / `workenvoy_list_drafts` / `workenvoy_list_routes` / `workenvoy_list_activity`
- `workenvoy_preview_route` *(dry-run)*
- `workenvoy_create_task` *(demo mode only)*
- `workenvoy_create_reply_draft` *(demo mode only; never sends)*
