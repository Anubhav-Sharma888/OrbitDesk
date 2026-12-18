# Multi-Account Onboarding, Selective Permissions & MCP Plugin

Updated 19 December 2026 (IST).

## 1. Google Cloud Status (`orbitdesk-personal-17826`)
- **Publishing status:** `Testing` · **User type:** `External` · **No billing linked**
- **Enabled APIs verified:** Gmail API (`gmail.googleapis.com`), Google Calendar API (`calendar-json.googleapis.com`), Google Classroom API (`classroom.googleapis.com`). Drive, Docs, Tasks, and People APIs are not enabled yet.
- **Test users verified after reload (3 / 100 cap):**
  1. `anubhav17826@gmail.com` (owner)
  2. `anubhav17082006@gmail.com` (secondary test account)
  3. `anubhav.26ece@bmu.edu.in` (BMU education / Classroom account — added 19 Dec 2026)

## 2. Connecting Education (`@bmu.edu.in`) & Work (Google Workspace) Accounts
1. For any additional **work** Google Workspace email, add it first under **GCP Console → Google Auth platform → Audience → Test users** (required while Publishing status is `Testing`).
2. In OrbitDesk **Accounts → Connect Google account** (or **Apps & access** on an existing account), enter the email and select a preset or per-app access level:
   - **Gmail:** `Off` · `Read-only` (`mail.read`) · `Read & Reply` (`mail.read`, `mail.send`)
   - **Google Calendar:** `Off` · `List only` · `Read-only` · `Read & Manage events`
   - **Google Classroom:** `Off` · `Read-only coursework` (`classroom.read` — includes `courses.readonly` and `coursework.me.readonly`; personal tracking never submits work)
   - Quick presets: **Personal**, **Work (read-only)**, **Student / Edu**.
3. For secondary/work/education accounts, copy the **Continue to Google** URL and open it in a **single-account Incognito/private window** signed only into that account (avoids Google Apps Script's multi-login redirect bug). Tick every granular permission checkbox on Google's consent screen.
4. **Institution Workspace policy check:** If Google returns `admin_policy_enforced` or `access_blocked` on `anubhav.26ece@bmu.edu.in` or a work account, the organization's Google Workspace admin must allowlist the OAuth client ID (no code workaround exists).
5. **Email replies:** OrbitDesk already supports manual versioned Gmail reply drafts and explicit owner-confirmed sending (`Replies` view, `mail.send` scope) without AI. Optional AI wording suggestions (Groq free tier, Gate 6) remain off by default.
6. **Excluded providers:** Microsoft/Outlook and WhatsApp remain out of scope.

## 3. OrbitDesk MCP Server & Plugin
- **Canonical plugin source:** [`plugins/orbitdesk/`](../plugins/orbitdesk/README.md)
- **Built MCP server:** `dist/mcp/server.mjs` (`npm run build` / `npm run mcp`)
- **Installed in Antigravity:** `%USERPROFILE%\.gemini\config\plugins\orbitdesk\` (`customization://orbitdesk`)
- **Modes:**
  - `demo` *(default)*: runs the real `AppService` on clearly labeled `(sample)` data, zero network calls.
  - `export` (`--export <file>` or `ORBITDESK_EXPORT_FILE=<file>`): loads a credential-free OrbitDesk JSON export snapshot in **read-only** mode.
- **Safety:** Zero tokens/secrets ever enter MCP or plugin files; **no email-send tool is exposed**.
- **Assistant support:** Works immediately via stdio in **Antigravity**, **Gemini CLI**, and **Claude Desktop**. Web connectors (**ChatGPT**, **Gemini web**) require a future public HTTPS Streamable-HTTP endpoint with OAuth 2.1 (tracked in [roadmap.md](roadmap.md)).
