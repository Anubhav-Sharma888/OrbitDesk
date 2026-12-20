# OrbitDesk

Private personal assistant for multiple Gmail/Google Workspace accounts, Google Calendar routing and Google Classroom, with a shared phone/laptop workspace and user-instructed replies.

**Current status (16 December 2026):** **Gates 0–5 are live-verified** on Google Apps Script **Version 7**, locked and published as GitHub release [`v1.0.0-gate5-verified`](https://github.com/Anubhav-Sharma888/OrbitDesk/releases/tag/v1.0.0-gate5-verified) (`feefb2f`). The `main` branch now includes the **v3 Living Orbit desktop & mobile web UI** (obsidian-indigo aurora canvas, interactive 3D Living Orbit Core with connected account satellites, interactive 7-day calendar strip, live momentum donut ring, gradient category tiles, split-pane Tasks & Triage inspector, and a floating liquid-glass mobile dock), **selective per-account app permission pickers** (Personal / Work / Student-Edu presets for Gmail, Calendar, and Classroom), and the **OrbitDesk MCP server + Antigravity plugin** ([setup guide](docs/multi-account-and-mcp.md), `plugins/orbitdesk/`, `dist/mcp/server.mjs`). Build outputs `dist/web/`, `dist/apps-script/Index.html` (pending optional Version 8 Apps Script deployment), and `dist/mcp/server.mjs`. **Gate 6** (optional free-tier Groq AI) has not been run yet and AI remains **off**; automation defaults to **off**. A standalone Android APK has not been built yet. See [Gate 5 live record](docs/gate5-record.md), [QA report](docs/qa-report.md), [scope](docs/spec.md), and [human checklist](docs/tomorrow-checklist.md).

No billing activation or paid fallback. Microsoft and WhatsApp are excluded. Never commit credentials. No live email send, calendar mutation or external AI processing happens in local checks — external providers are simulated there.

## BYOK AI Agent & Gemini Flash

OrbitDesk includes an optional, fail-closed **BYOK AI Agent** supporting **Google AI Studio Gemini Flash** (`gemini-3.8-flash` default, plus `gemini-4-hydrogen`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`) and **Groq**, wired to a bounded 12-tool loop (`agent.run`) with collapsible tool traces, writable-only Calendar checks, read-only Classroom access, and `confirm_send_draft` human approval cards (no autonomous email sending). API keys stay strictly in restricted Apps Script Properties; see [docs/ai-agent-design.md](docs/ai-agent-design.md) and [docs/setup.md](docs/setup.md). Managed Pay-As-You-Go / UPI is roadmap-only (`managedPaygAvailable: false`).

## ₹0 Edge Remote MCP (Cloudflare Workers + D1)

OrbitDesk also ships a zero-cost, zero-extra-dependency **Edge Remote MCP** runtime supporting both **self-hosted personal clouds** (`self_hosted`, unlimited users on their own deploys) and **100-user hosted betas** (`beta_multi_tenant`, `MAX_BETA_TENANTS=100`). It pairs the same v3 Living Orbit UI with **Cloudflare D1 SQLite**, **AES-256-GCM encrypted secrets**, **OAuth 2.1 + PKCE S256**, and **live Streamable HTTP `/mcp`** (no `send_email` tool; Classroom strictly read-only).

```sh
npm run build:edge   # builds dist/edge/worker.mjs + dist/edge/node-server.mjs
npm run edge:dev     # local edge server at http://127.0.0.1:8787
```

See [docs/deploy-cloudflare-free.md](docs/deploy-cloudflare-free.md) for the complete ₹0 / $0 deployment guide and MCP configs for Antigravity, Gemini CLI, Claude, and ChatGPT.

## Local checks

Node.js 24 or newer:

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
npm run test:browser
```

## Local demo

```sh
npm run preview   # http://127.0.0.1:4174 — real backend, simulated providers, sample data only
```

Setup and deployment guidance (after owner authorization): [docs/setup.md](docs/setup.md).
