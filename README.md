# OrbitDesk

Private personal assistant for multiple Gmail/Google Workspace accounts, Google Calendar routing and Google Classroom, with a shared phone/laptop workspace and user-instructed replies.

**Current status (16 December 2026):** **Gates 0–5 are live-verified** on Google Apps Script **Version 7**, locked and published as GitHub release [`v1.0.0-gate5-verified`](https://github.com/Anubhav-Sharma888/OrbitDesk/releases/tag/v1.0.0-gate5-verified) (`feefb2f`). The `main` branch now includes the **v3 Living Orbit desktop & mobile web UI** (obsidian-indigo aurora canvas, interactive 3D Living Orbit Core with connected account satellites, interactive 7-day calendar strip, live momentum donut ring, gradient category tiles, split-pane Tasks & Triage inspector, and a floating liquid-glass mobile dock), **selective per-account app permission pickers** (Personal / Work / Student-Edu presets for Gmail, Calendar, and Classroom), and the **OrbitDesk MCP server + Antigravity plugin** ([setup guide](docs/multi-account-and-mcp.md), `plugins/orbitdesk/`, `dist/mcp/server.mjs`). Build outputs `dist/web/`, `dist/apps-script/Index.html` (pending optional Version 8 Apps Script deployment), and `dist/mcp/server.mjs`. **Gate 6** (optional free-tier Groq AI) has not been run yet and AI remains **off**; automation defaults to **off**. A standalone Android APK has not been built yet. See [Gate 5 live record](docs/gate5-record.md), [QA report](docs/qa-report.md), [scope](docs/spec.md), and [human checklist](docs/tomorrow-checklist.md).

No billing activation or paid fallback. Microsoft and WhatsApp are excluded. Never commit credentials. No live email send, calendar mutation or external AI processing happens in local checks — external providers are simulated there.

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
