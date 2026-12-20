<div align="center">

# OrbitDesk

**Your unified, privacy-first command center for 9 Google Workspace apps, a BYOK Gemini AI Agent, and universal Remote MCP.**

[![Release](https://img.shields.io/badge/release-v2.0.0--stitch--edge-006194?style=flat-square)](https://github.com/Anubhav-Sharma888/OrbitDesk/releases)
[![Tests](https://img.shields.io/badge/tests-262%20unit%20%7C%2025%20browser-006A61?style=flat-square)](#verification--benchmarks)
[![Apps](https://img.shields.io/badge/Google%20Workspace-9%20apps-B90538?style=flat-square)](#supported-google-workspace-apps)
[![MCP](https://img.shields.io/badge/MCP-32%20live%20tools%20(OAuth%202.1)-0284C7?style=flat-square)](#remote-mcp--ai-clients)
[![Cost](https://img.shields.io/badge/self--hosted-%E2%82%B90%20%2F%20%240-0D9488?style=flat-square)](docs/deploy-cloudflare-free.md)

[User Guide](docs/user-guide.md) · [Screenshots](#screenshots) · [Download Mobile App](#mobile-app--pwa) · [₹0 Edge Deploy](docs/deploy-cloudflare-free.md) · [AI Agent Design](docs/ai-agent-design.md) · [Design System](DESIGN.md)

</div>

---

OrbitDesk brings **personal, work, and student/edu Google accounts** into one fast, joyful workspace powered by the **Google Stitch Luminous Command Center** design system (**Crisp Sky & Coral** daylight-first + full **Dark Mode**), a fail-closed **BYOK Gemini AI Agent**, **32 live Remote MCP tools** (for **Antigravity, Gemini CLI, Claude, and ChatGPT**), and **dual hosting**:
- **₹0 Edge Platform** — **Cloudflare Workers + D1 SQLite + OAuth 2.1 + PKCE**, supporting both **self-hosted personal clouds** (Approach B, unlimited users, **₹0 CASA cost**) and **hosted 100-user betas** (Approach C Phase 1).
- **Google Apps Script Host** — Gates 0–5 live-verified on **Version 7** ([`v1.0.0-gate5-verified`](https://github.com/Anubhav-Sharma888/OrbitDesk/releases/tag/v1.0.0-gate5-verified)).

> **Strict safety guarantees:** No autonomous email sending (`draft.send` always requires explicit human approval), Google **Classroom**, **Drive**, **Contacts**, and **Slides** are strictly **read-only**, internal OrbitDesk storage Sheets are write-protected (`FORBIDDEN_SPREADSHEET`), API keys never enter source/Sheets/exports/browser storage, and **Microsoft/Outlook** & **WhatsApp** are intentionally excluded.

---

## Screenshots

### Dashboard — Light Mode (*Crisp Sky & Coral* default) & Dark Mode
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/dashboard-light.png" alt="OrbitDesk Dashboard Light Mode" /><br /><sub><b>Dashboard (Light)</b> — Living Orbit Hub, 7-day strip, momentum ring, 9-app quick-access strip</sub></td>
    <td width="50%"><img src="docs/screenshots/dashboard-dark.png" alt="OrbitDesk Dashboard Dark Mode" /><br /><sub><b>Dashboard (Dark)</b> — one-click theme toggle matching Stitch dark tokens</sub></td>
  </tr>
</table>

### BYOK AI Agent Chat & 9-App Selective Permission Picker
<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/ai-agent-chat.png" alt="OrbitDesk AI Agent Chat" /><br /><sub><b>AI Agent Chat</b> — collapsible tool traces &amp; human-approval reply card (<code>v1 · Not sent</code>)</sub></td>
    <td width="50%"><img src="docs/screenshots/workspace-9app-picker.png" alt="OrbitDesk 9-App Permission Picker" /><br /><sub><b>Accounts → Apps &amp; access</b> — 3×3 selective permission grid, 4 presets, write-access warning</sub></td>
  </tr>
</table>

### BYOK Settings & Mobile Experience (`390×844`)
<table>
  <tr>
    <td width="68%"><img src="docs/screenshots/settings-byok-ai.png" alt="OrbitDesk BYOK AI Provider Settings" /><br /><sub><b>Settings → AI Agent Configuration</b> — Gemini / Groq, billing tier gate, copyable Script Property names (zero raw key inputs)</sub></td>
    <td width="32%"><img src="docs/screenshots/mobile-dashboard.png" alt="OrbitDesk Mobile Dashboard" /><br /><sub><b>Mobile Dashboard</b> — floating glass bottom dock, zero horizontal overflow</sub></td>
  </tr>
</table>

---

## Supported Google Workspace Apps

Every capability is **strictly opt-in** per connected account using presets (`Personal`, `Work (read-only)`, `Student / Edu`, `Full Workspace`) or custom dropdowns:

| App | Supported Access | OAuth Scopes | Safety Rule |
| :--- | :--- | :--- | :--- |
| **Gmail** | `Off` · `Read` · `Read & Send*` | `gmail.readonly`, `gmail.send` | `*`Sending always requires explicit human confirmation in Replies |
| **Google Calendar** | `Off` · `List` · `Read` · `Read & Write` | `calendar.calendarlist.readonly`, `calendar.events.readonly`, `calendar.events` | Writes allowed **only** on authorized writable calendars |
| **Google Classroom** | `Off` · `Read only` | `classroom.courses.readonly`, `classroom.coursework.me.readonly` | Strictly read-only personal tracking (never submits coursework) |
| **Google Tasks** | `Off` · `Read` · `Read & Write` | `tasks.readonly`, `tasks` | Lists, creates, and completes tasks |
| **Google Drive** | `Off` · `Read only` | `drive.readonly` | Strictly read-only file search & metadata |
| **Google Docs** | `Off` · `Read` · `Read & Write` | `documents.readonly`, `documents` | Reads flattened headings/tables; creates new docs |
| **Google Sheets** | `Off` · `Read` · `Read & Write` | `spreadsheets.readonly`, `spreadsheets` | Blocks writes to internal OrbitDesk storage Sheet (`FORBIDDEN_SPREADSHEET`) |
| **Google Contacts** | `Off` · `Read only` | `contacts.readonly` | Strictly read-only People lookup |
| **Google Slides** | `Off` · `Read only` | `presentations.readonly` | Strictly read-only slide text, tables, and speaker notes |

> **Why Google Chat isn’t included:** Google Chat’s REST API rejects personal `@gmail.com` accounts (Workspace orgs only). **Microsoft/Outlook** and **WhatsApp** remain out of scope.

---

## Key Features

- **Unified Multi-Account Command Center:** Connect personal, work, and institute/edu accounts (verified live with BMU Google Workspace `bmu.edu.in`) with selective per-account permissions.
- **Luminous Command Center UI ([DESIGN.md](DESIGN.md)):** Generated in Google Stitch — `Outfit` / `Hanken Grotesk` / `Red Hat Mono`, `tabular-nums`, Daylight-first Light + Dark mode toggle, Living Orbit Hub, interactive 7-day strip, live momentum ring, and floating glass mobile dock.
- **BYOK Gemini AI Agent ([docs/ai-agent-design.md](docs/ai-agent-design.md)):** Supports **Google AI Studio Gemini** (`gemini-3.8-flash` default, plus `gemini-4-hydrogen`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`) via header-only `x-goog-api-key` and **Groq**. Fail-closed consent + explicit free/PAYG billing gate (zero silent paid fallback), 12 safe tools, untrusted-data prompt-injection boundary, collapsible tool traces, and `confirm_send_draft` approval cards.
- **32 Live Remote MCP Tools + OAuth 2.1 (`src/mcp/remote.ts`, `src/edge/oauth21.ts`):** Streamable HTTP `/mcp` with RFC 9728/8414 metadata, RFC 7591 dynamic client registration, mandatory `S256` PKCE, refresh-token rotation with reuse revocation, SHA-256-hashed D1 tokens, and **zero `send_email` tool**. Works across **Antigravity**, **Gemini CLI**, **Claude**, and **ChatGPT**.
- **Local Stdio MCP + Antigravity Plugin (`plugins/orbitdesk/`):** Zero-dependency `demo` and offline read-only `export` snapshot server (`npm run mcp`) with 13 tools and `orbitdesk_plan_connection` for all 9 apps.
- **AES-256-GCM Secret Vault & Sub-2ms Edge D1 Storage:** Per-tenant `tenantId\0key` AAD-bound Web Crypto encryption in `tenant_secrets`, dirty-only `db.batch()` flushes, and `Server-Timing` telemetry on every RPC and MCP call.

---

## Architecture & Speed

Moving the runtime from **Google Apps Script + Google Sheets** to **Cloudflare Workers + D1 SQLite** eliminates cold-start and full-sheet lock overhead — delivering a massive real-world speedup for **₹0** without needing a Rust rewrite:

| Metric | Legacy Apps Script + Sheets | Cloudflare Workers + D1 (`dist/edge/worker.mjs`) |
| :--- | :--- | :--- |
| Bundle size | `Code.gs` 1.07 MB + `Index.html` 188 KB | **874.2 KiB raw / 204.7 KiB gzipped** |
| `POST /api/rpc` `task.create` | ~1.5–3.5 s (lock + full sheet) | **1.63 ms** local (`d1-load 0.12 ms`, `app 0.44 ms`, `d1-flush 0.17 ms`)* |
| `POST /api/rpc` `state.get` | ~1.0–2.5 s | **1.19 ms** local* |
| `POST /mcp` `orbitdesk_list_tasks` | N/A | **0.42–0.70 ms** local* |
| Multi-tenant isolation | Single owner only | Per-tenant SQLite PK + AES-256-GCM AAD |
| Cost (self-hosted, unlimited users) | ₹0 | **₹0** (Cloudflare free tier + BYO GCP + Gemini free tier) |

*\*Local `InMemoryD1Database` micro-benchmark; real Cloudflare D1 adds ~1–5 ms SQLite RTT, still orders of magnitude faster than Sheets.*

---

## Quick Start

### 1. Run Locally (Demo Mode — zero credentials needed)

Requires **Node.js 24+**:

```sh
npm ci --ignore-scripts
npm run preview      # Web app + real backend on http://127.0.0.1:4174 (sample data)
npm run edge:dev     # Edge Worker + OAuth 2.1 + /mcp on http://127.0.0.1:8787
npm run mcp          # Local stdio MCP server (demo mode)
```

### 2. Deploy Free (₹0) to Cloudflare Workers + D1

Follow [docs/deploy-cloudflare-free.md](docs/deploy-cloudflare-free.md) to deploy either:
- **`self_hosted` (Approach B):** Unlimited public users running their own free Worker + GCP project (**₹0 CASA cost**, fails closed if `OWNER_EMAIL` is unset).
- **`beta_multi_tenant` (Approach C Phase 1):** One hosted instance for up to `100` GCP test users.

### 3. Legacy Google Apps Script Deployment

See [docs/setup.md](docs/setup.md) and [Gate 5 live record](docs/gate5-record.md). Built outputs live in `dist/apps-script/{Code.gs,Index.html,appsscript.json}`.

---

## Remote MCP & AI Clients

Connect **Antigravity**, **Gemini CLI**, **Claude**, or **ChatGPT** to your live `/mcp` URL (`https://<your-worker>.workers.dev/mcp` or `http://127.0.0.1:8787/mcp`). Full copy-paste configs are in [docs/deploy-cloudflare-free.md](docs/deploy-cloudflare-free.md#connecting-ai-clients).

- **Read/plan/task/routing/draft tools (21 core):** `orbitdesk_workspace_summary`, `orbitdesk_list_accounts`, `orbitdesk_plan_connection`, `orbitdesk_list_tasks`, `orbitdesk_get_task`, `orbitdesk_create_task`, `orbitdesk_update_task`, `orbitdesk_complete_task`, `orbitdesk_categorize_task`, `orbitdesk_list_sources`, `orbitdesk_list_calendars`, `orbitdesk_add_to_calendar`, `orbitdesk_list_drafts`, `orbitdesk_create_reply_draft`, `orbitdesk_list_routes`, `orbitdesk_preview_route`, `orbitdesk_save_route`, `orbitdesk_list_activity`, `orbitdesk_sync_now`, `orbitdesk_run_agent`, `orbitdesk_update_settings`.
- **Google Workspace tools (11 new):** `orbitdesk_list_google_tasklists`, `orbitdesk_list_google_tasks`, `orbitdesk_create_google_task`, `orbitdesk_complete_google_task`, `orbitdesk_search_drive`, `orbitdesk_read_doc`, `orbitdesk_create_doc`, `orbitdesk_read_sheet`, `orbitdesk_append_sheet_row`, `orbitdesk_search_contacts`, `orbitdesk_read_slides`.
- **Intentionally absent:** `send_email` / `draft.send` (human approval required inside OrbitDesk Replies).

---

## Mobile App & PWA

OrbitDesk offers **two ways** to run cleanly on your phone:

1. **Android APK (GitHub Release download):**
   - Download the latest `OrbitDesk-android-debug.apk` from [GitHub Releases](https://github.com/Anubhav-Sharma888/OrbitDesk/releases) (built automatically on GitHub Actions from [`android/`](android/) via [`.github/workflows/android-apk.yml`](.github/workflows/android-apk.yml)).
   - Launches straight into the **OrbitDesk Stitch Mobile UI** (works offline in sample mode) and includes a **Server URL** dialog (`⋮` / gear icon) to connect to your live **Cloudflare Workers** or **Apps Script** HTTPS URL (`usesCleartextTraffic="false"`).
2. **Installable PWA (Android Chrome & iOS Safari):**
   - Open your deployed Cloudflare Worker URL on your phone and tap **Add to Home Screen / Install OrbitDesk** — powered by `/manifest.webmanifest`, `/sw.js`, and `/icon.svg`.

---

## Verification & Benchmarks

```sh
npm run typecheck    # 0 errors
npm test             # 27/27 files, 262/262 passed
npm run build        # Apps Script + web bundle (0 secret/edge/demo leaks)
npm run build:edge   # Cloudflare Workers + Node edge server (874.2 KiB / 204.7 KiB gz)
npm run test:browser # 25/25 Playwright tests passed in 13.6s (6 workers)
```

---

## Documentation Index

| Document | Contents |
| :--- | :--- |
| [docs/user-guide.md](docs/user-guide.md) | Complete step-by-step end-user handbook (setup, 9 apps, AI agent, MCP, mobile, FAQ) |
| [docs/deploy-cloudflare-free.md](docs/deploy-cloudflare-free.md) | ₹0 Cloudflare Workers + D1 setup (Approach B & C Phase 1) + client MCP configs |
| [docs/ai-agent-design.md](docs/ai-agent-design.md) | BYOK Gemini/Groq architecture, prompt-injection boundaries, safety rules |
| [docs/multi-account-and-mcp.md](docs/multi-account-and-mcp.md) | Multi-account OAuth guide, edu accounts, local stdio MCP & Antigravity plugin |
| [docs/setup.md](docs/setup.md) | Google Cloud OAuth & Apps Script Properties setup |
| [DESIGN.md](DESIGN.md) | Google Stitch **Luminous Command Center** design system tokens |
| [docs/gate5-record.md](docs/gate5-record.md) | Live Gate 5 verification evidence on Apps Script Version 7 |

---

## Privacy, Security & Scope

- **No committed credentials** — API keys & OAuth tokens stay strictly in encrypted D1 `tenant_secrets` (AES-256-GCM) or restricted Apps Script Properties.
- **No silent billing or paid fallback** — free-tier AI requires explicit confirmation; managed PAYG is roadmap-only.
- **No autonomous sends** — sending real email always requires explicit owner confirmation matching the exact recipient, subject, body, and version.
- **Zero `innerHTML`** — all rich assistant markdown and UI elements render safely via DOM nodes (`createElement` / `createTextNode`).
- **Excluded providers** — Microsoft/Outlook and WhatsApp are out of scope.
