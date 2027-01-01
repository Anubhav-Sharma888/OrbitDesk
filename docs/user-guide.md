# WorkEnvoy User Guide

Welcome to **WorkEnvoy** — your private command center unifying **9 Google Workspace apps** across personal, work, and student/edu accounts, with a **BYOK Gemini AI Agent**, **Remote MCP** support (Antigravity, Gemini CLI, Claude, ChatGPT), and a **mobile app (Android APK + PWA)**.

---

## Table of Contents

1. [Choosing How to Run WorkEnvoy](#1-choosing-how-to-run-workenvoy)
2. [Navigating the Interface & Dark Mode](#2-navigating-the-interface--dark-mode)
3. [Connecting Accounts & the 9-App Permission Picker](#3-connecting-accounts--the-9-app-permission-picker)
4. [Tasks, Routing Rules & Category Training](#4-tasks-routing-rules--category-training)
5. [Replies & Safe Human-Approval Sending](#5-replies--safe-human-approval-sending)
6. [Setting Up & Using the BYOK Gemini AI Agent](#6-setting-up--using-the-byok-gemini-ai-agent)
7. [Connecting Antigravity, Gemini CLI, Claude & ChatGPT (MCP)](#7-connecting-antigravity-gemini-cli-claude--chatgpt-mcp)
8. [Installing on Mobile (Android APK & PWA)](#8-installing-on-mobile-android-apk--pwa)
9. [Troubleshooting & Safety FAQ](#9-troubleshooting--safety-faq)

---

## 1. Choosing How to Run WorkEnvoy

| Option | Best For | Cost | Limits |
| :--- | :--- | :--- | :--- |
| **Local Demo (`npm run preview`)** | Trying the full UI & agent safely offline | ₹0 | Sample data only; no Google calls |
| **Local Edge (`npm run edge:dev`)** | Testing OAuth 2.1 + live `/mcp` on your PC | ₹0 | In-memory database (resets on restart) |
| **Cloudflare Workers + D1 (`self_hosted`)** | Your personal cloud (or sharing with the public — each user deploys their own) | **₹0** | Unlimited public users; zero Google CASA fee |
| **Cloudflare Workers + D1 (`beta_multi_tenant`)** | Hosting 1 shared app for friends/testers | **₹0** | Up to `100` GCP Testing users; 7-day token refresh |
| **Google Apps Script (legacy)** | Existing Gates 0–5 owner-only workspace | ₹0 | Slower (~1–3 s/RPC) due to Sheets storage |

> **Need the step-by-step free cloud setup?** See [deploy-cloudflare-free.md](deploy-cloudflare-free.md).

---

## 2. Navigating the Interface & Dark Mode

![WorkEnvoy Dashboard Light](screenshots/dashboard-light.png)

- **Living Orbit Hub:** shows your connected accounts and item counts orbiting a central core.
- **This week's horizon (7-day strip):** click any day to focus deadlines on that date.
- **Orbit Momentum & By Category:** tracks open vs. completed tasks, flagged reviews, and reply drafts.
- **Connected Google Workspace · 9 apps:** quick status row across Gmail, Calendar, Classroom, Tasks, Drive, Docs, Sheets, Contacts, and Slides — click **Manage permissions →** to adjust access.
- **Light / Dark mode toggle:** click **Dark mode** (bottom of the desktop sidebar) or the **moon / sun** icon (mobile top bar). Your choice is saved locally in your browser (`workenvoy_theme`).
- **Sync now & + Quick task:** top-right controls available from every page.

---

## 3. Connecting Accounts & the 9-App Permission Picker

![9-App Permission Picker](screenshots/workspace-9app-picker.png)

1. Go to **Accounts → Connect Google account**.
2. Enter the Google email you want to connect (personal `@gmail.com`, work Workspace, or student `.edu` / `.edu.in`).
3. Pick a **Quick preset** or customize each of the 9 apps individually:
   - **Personal:** Gmail (`Read & Send*`), Calendar (`Read & Write`), Tasks (`Read & Write`), Contacts (`Read only`).
   - **Work (read-only):** Gmail (`Read`), Calendar (`Read`), Drive, Docs, Sheets, Slides, Contacts (`Read only`).
   - **Student / Edu:** Gmail (`Read`), Calendar (`Read`), Classroom (`Read only`), Drive, Docs, Slides (`Read only`).
   - **Full Workspace:** enables read/write on Calendar, Tasks, Docs, Sheets (an **amber warning** reminds you internal storage Sheets stay protected and Gmail sending always requires approval in Replies).
4. **Before clicking Begin Google authorization:**
   - Enable the corresponding APIs in your Google Cloud project (`gmail`, `calendar-json`, `classroom`, `tasks`, `drive`, `docs`, `sheets`, `people`, `slides`).
   - While your OAuth app is in **Testing** mode, add every email you connect under **Google Cloud Console → OAuth consent screen → Test users** (max 100).
5. **Multi-account tip:** If connecting a *secondary*, *work*, or *edu* account (like `you@bmu.edu.in`), click **Copy link** and open it in an **Incognito / separate browser profile** signed into **only** that account so Google doesn't switch back to your default account.
6. Return to WorkEnvoy, refresh account status, and click **Sync now**.

> **Read-only guarantees:** **Classroom**, **Drive**, **Contacts**, and **Slides** never request write permissions. Completing a Classroom task in WorkEnvoy only tracks your progress locally — it never submits coursework.

---

## 4. Tasks, Routing Rules & Category Training

- **Tasks:** Filter by status (`Open`, `Needs review`, `Complete`, `Dismissed`) or category (`Assignment`, `Exam`, `Meeting`, `Interview`, `Book return`, `Other`).
  - Use **Complete** / **Dismiss** for fast triage.
  - Edit `Official Due` vs `Planned Due` independently so you can schedule earlier personal buffers without losing the real deadline.
  - **Add to Calendar** only works on explicitly authorized **writable** calendars (`owner` / `writer`) — read-only calendars (like Google Classroom course calendars) are automatically refused.
- **Routing:** Create rules matching sender, course ID, or keyword to decide whether items route `automatic`, stay in `review`, or `ignore`. Always test rules safely with **Preview route**.
- **Category Training:** Add phrases (e.g., `"mid-sem"`, `"library due"`, `"OA invite"`) so incoming items auto-tag accurately.

---

## 5. Replies & Safe Human-Approval Sending

WorkEnvoy **never** sends an email silently — not from the UI, not from the AI Agent, and not from MCP.

1. Open **Replies** (or click **Review & send** on an approval card inside AI Agent Chat).
2. Inspect the exact **`To`**, **`Subject`**, and message body.
3. Save your edits (optionally click **Rephrase** if your BYOK AI key is enabled).
4. Click **Authorize & send** — WorkEnvoy verifies the exact saved draft version (`v1`, `v2`, …) and marks a durable `pending` record before calling Gmail send so retries never double-send.

---

## 6. Setting Up & Using the BYOK Gemini AI Agent

![Settings BYOK AI Provider](screenshots/settings-byok-ai.png)

WorkEnvoy uses **Bring Your Own Key (BYOK)** so your AI usage stays **₹0** on Google AI Studio’s free tier (zero raw API keys are ever saved in Google Sheets, exports, or browser storage).

### Step A — Add Your Server-Side Key
1. Create a free API key in **Google AI Studio** (`https://aistudio.google.com/`). *(Never paste your key into chat, Git, or Google Sheets.)*
2. Store it server-side:
   - **Cloudflare Workers:** run `wrangler secret put GEMINI_API_KEY` (and set `GEMINI_MODEL`, `GEMINI_BILLING_TIER=free`, `GEMINI_FREE_PLAN_CONFIRMED=true`).
   - **Apps Script:** open **Project Settings → Script Properties** and add:
     - `AI_PROVIDER` = `gemini`
     - `GEMINI_API_KEY` = *(your key)*
     - `GEMINI_MODEL` = `gemini-3.8-flash` *(or `gemini-4-hydrogen`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`)*
     - `GEMINI_BILLING_TIER` = `free`
     - `GEMINI_FREE_PLAN_CONFIRMED` = `true`
3. *(Optional)* To use Groq instead, set `AI_PROVIDER=groq`, `GROQ_API_KEY`, `GROQ_MODEL`, and `GROQ_FREE_PLAN_CONFIRMED=true`.

### Step B — Enable in Settings
1. Open **Settings → AI Agent Configuration**.
2. Toggle **Enable AI Agent** and check **I consent to sending selected content to my configured AI provider for processing**.
3. Pick your **Provider**, **Model**, and **Billing tier** (`Free tier (confirmed)` or `Personal BYOK pay-as-you-go` — no silent paid fallback).
4. *(Optional)* Enable **Auto-extract tasks & deadlines on sync** (off by default).
5. Click **Save AI settings**.

### Step C — Use AI Agent Chat

![AI Agent Chat](screenshots/ai-agent-chat.png)

- Try any **starter chip**: *Summarize my Classroom & Gmail*, *Add upcoming deadlines to Calendar*, *What needs my review?*, or *Draft a reply to the latest email*.
- Expand any **Tool Action Trace** (`OK list_sources`, `OK list_tasks`, …) to inspect exact arguments read.
- Whenever the agent drafts a reply, it produces a **`HUMAN APPROVAL REQUIRED`** card (`v1 · Not sent`). Click **Review & send** to open Replies and confirm manually.

---

## 7. Connecting Antigravity, Gemini CLI, Claude & ChatGPT (MCP)

### Live Remote MCP (`/mcp` — Recommended)
Once your Cloudflare Worker is deployed (or running locally via `npm run edge:dev`), point any OAuth 2.1 MCP client to:

```text
https://<your-worker>.workers.dev/mcp
```

- Uses **OAuth 2.1 + PKCE (`S256`)** — click **Connect**, choose your Google account & selective Workspace apps on the WorkEnvoy consent screen, and start calling **32 live tools** across Tasks, Calendar, Gmail, Classroom, Drive, Docs, Sheets, Contacts, and Slides.
- Full client config snippets for **Antigravity**, **Gemini CLI**, **Claude**, and **ChatGPT** live in [deploy-cloudflare-free.md](deploy-cloudflare-free.md#connecting-ai-clients).

### Local Stdio MCP (`demo` / offline `export` snapshot)
For offline testing or Antigravity’s local plugin, see [multi-account-and-mcp.md](multi-account-and-mcp.md).

---

## 8. Installing on Mobile (Android APK & PWA)

![Mobile Dashboard](screenshots/mobile-dashboard.png)

### Option A — Android APK (Direct Download)
1. Go to **[GitHub Releases](https://github.com/Anubhav-Sharma888/WorkEnvoy/releases)** and download **`WorkEnvoy-android-debug.apk`**.
2. Open the APK on Android and allow installation from your browser/files app if prompted.
3. On launch, WorkEnvoy opens immediately in standalone **demo mode** with the full Stitch mobile interface.
4. To connect your **live workspace**, tap the **Server URL** icon (gear) in the Android app bar and enter your HTTPS **Cloudflare Workers URL** (`https://<your-worker>.workers.dev`) or **Apps Script Web App URL**. *(Only HTTPS URLs are allowed.)*

### Option B — PWA (Android Chrome & iOS Safari)
1. Open your deployed Cloudflare Worker URL in Chrome (Android) or Safari (iOS).
2. Tap **⋮ → Install app** (Android) or **Share → Add to Home Screen** (iOS).
3. WorkEnvoy installs as a full-screen standalone app with its own home-screen icon and cached shell.

---

## 9. Troubleshooting & Safety FAQ

- **Why did my connected Google account stop syncing after 7 days?**
  Google automatically expires refresh tokens every 7 days while a GCP OAuth app is in **Testing** mode. Open **Accounts**, click **Reconnect**, and re-approve consent.
- **Why does `workenvoy_append_sheet_row` return `FORBIDDEN_SPREADSHEET`?**
  Safety guardrail: WorkEnvoy refuses to write to its own internal `STORAGE_SPREADSHEET_ID` database Sheet. Pick any separate user spreadsheet instead.
- **Why does `workenvoy_read_doc` / `workenvoy_search_drive` return `CAPABILITY_REQUIRED`?**
  Either the connected Google account wasn't granted that app's permission (update via **Accounts → Apps & access**), or the MCP token lacks that scope (reconnect MCP).
- **Why does `self_hosted` return `403 Owner configuration required`?**
  In `self_hosted` mode, WorkEnvoy intentionally fails closed until `OWNER_EMAIL` is set in your Worker environment/secrets.
- **Can I connect Microsoft/Outlook or WhatsApp?**
  No — both are intentionally excluded. Personal `@gmail.com` Google Chat API is also blocked by Google itself.
- **Does WorkEnvoy charge me anything?**
  No. Self-hosted mode runs for **₹0** on Cloudflare Workers + D1 free tier + your own GCP project + Google AI Studio free tier. Managed Pay-As-You-Go is roadmap-only (`managedPaygAvailable: false`).
