# WorkEnvoy setup and run guide

Status: code-ready development checkpoint. Deployment and live Google access require the human steps in [tomorrow-checklist.md](tomorrow-checklist.md); nothing here authorizes live sends, calendar mutations or billing.

## Local development

Node.js 24 or newer, Windows PowerShell (the project is developed and verified with Windows-native Node.js, npm and Git; no WSL or Linux tooling is used).

**Runtime caution (measured):** `npm run …` children inherit the Node runtime that launched npm. If `node -v` in your shell is older than 24, npm scripts run under it and fail with `EBADENGINE`. Fix: put a Node 24 installation first on `PATH` (or launch npm through its binary: `& "<Node24>\node.exe" "<npm>\npm-cli.js" run test`). Confirm with `node -v` in the same shell before running anything.

```powershell
node -v                                  # must print v24 or newer in THIS shell
$env:PATH = "<Node24-install-dir>;" + $env:PATH   # if needed
npm ci --ignore-scripts
npm run typecheck   # tsc --noEmit
npm test            # vitest (tests/contracts + tests/integration, no network)
npm run build       # dist/apps-script + dist/web + ESM test twin
npm run test:browser  # Playwright; starts the labelled demo server automatically
npm run preview     # same demo server alone, on 127.0.0.1:4174
```

Artifact integrity (optional but recommended before deploying):

```powershell
Get-FileHash -Algorithm SHA256 dist\apps-script\Code.gs, dist\apps-script\Index.html, dist\apps-script\appsscript.json
# At commit c954a50 these are:
# Code.gs         6C7FCF1C6818F71596D763ECE60D3D9FF8AF1F70C12811EED1F356665AED0EAB
# Index.html      F2966021AAA0A0210EE9FC2DE7C68330B2190F92B57EE76E3878D8B8CDC2AB88
# appsscript.json C3CCD9560D912709762E6BE6044D0C21ABC514F0647CF33C5A16A3DD272D8B6E
```

Isolated clean-install variant (never touches your main checkout's `node_modules`):

```powershell
git archive --format=zip -o "$env:TEMP\workenvoy-clean.zip" <commit>
Expand-Archive "$env:TEMP\workenvoy-clean.zip" "$env:TEMP\workenvoy-clean"
Set-Location "$env:TEMP\workenvoy-clean"
npm ci --ignore-scripts
npm run typecheck; npm test; npm run build
```

The local demo (`npm run preview`) runs the **real** application service and domain modules with simulated external providers. It binds 127.0.0.1 only, holds one shared in-memory store per process (open two browser windows: a task created in one is visible after refresh in the other — the phone/laptop continuity shape), labels every sample row "(sample)", and performs no network calls. Its reset/seed endpoints answer 404 unless the server was started with `WORKENVOY_DEMO_ALLOW_RESET=1`, and the demo code is never bundled into the Apps Script deployment.

Browser acceptance against the integrated backend (not the in-page UI-contract fixture):

```sh
WORKENVOY_DEMO_ALLOW_RESET=1 node tests/browser/demo-server.mjs   # window 1 (tests seed state through guarded /__test endpoints)
WORKENVOY_BASE_URL=http://127.0.0.1:4174 npm run test:browser     # window 2
```

## Apps Script deployment (owner-only, after human authorization)

1. Open your Google Apps Script project (see `docs/google-setup.example.json` for the expected setup template; keep real project/script IDs local only) and paste the built `dist/apps-script/Code.gs`, `dist/apps-script/Index.html`, `dist/apps-script/appsscript.json` (or push with clasp).
2. Script properties (restricted; never in code, Sheets, exports or chat):
   - `OWNER_EMAIL` — the owner Google account, lowercased comparison target.
   - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` — the manual/direct OAuth web client.
   - `GOOGLE_AGENT_CLIENT_ID`, `GOOGLE_AGENT_CLIENT_SECRET` — the separate background/agent client used by scheduled sync.
   - `STORAGE_SPREADSHEET_ID` — the private Google Sheet that holds all app-owned records (first worksheet; the header row is created on first save).
   - Optional BYOK AI (off by default; see **BYOK AI Agent setup** below and [ai-agent-design.md](ai-agent-design.md)): restricted Script Properties for Gemini or Groq. AI also requires explicit in-app consent and billing-tier confirmation; there is no paid fallback and no default key.
3. `appsscript.json` scopes: `script.external_request`, `userinfo.email`, `spreadsheets` (private storage). Per-account Gmail/Calendar/Classroom access uses the vendored OAuth2 library with explicit per-account grants — not the script's own scopes.
4. Deploy as web app: execute as **user deploying the script**, access **only myself**. The RPC guard derives the actor from the signed-in session; other Google accounts get a fail-closed page.
5. Do **not** install a time-driven trigger until the live checklist has passed for every account/destination you intend to automate; automation is off by default and `scheduledSync` honors `settings.automationEnabled`.

### BYOK AI Agent setup (Gemini free tier or Groq)

WorkEnvoy never asks for raw API keys in the web UI, Google Sheets, exports, or browser storage. Configure your personal key strictly in Apps Script **Project Settings → Script Properties**:

| Script Property | Required | Purpose |
| --- | --- | --- |
| `AI_PROVIDER` | Optional | `'gemini'` (default) or `'groq'`. |
| `GEMINI_API_KEY` | For Gemini | Personal Google AI Studio API key. Sent strictly via `x-goog-api-key` header (never URL query strings). |
| `GEMINI_MODEL` | Optional | Defaults to `gemini-3.8-flash`. Built-in options: `gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`. |
| `GEMINI_BILLING_TIER` | Optional | `'free'` (default) or `'byok_payg'`. No silent fallback from free to paid. |
| `GEMINI_FREE_PLAN_CONFIRMED` | For Gemini free | Set to `'true'` only after confirming your key uses an eligible free tier. |
| `GEMINI_PAYG_CONFIRMED` | For Gemini `byok_payg` | Set to `'true'` only if you explicitly intend to use personal pay-as-you-go billing. |
| `GROQ_API_KEY` | For Groq | Personal Groq API key. |
| `GROQ_MODEL` | For Groq | Supported Groq model identifier (e.g. `openai/gpt-oss-20b`). |
| `GROQ_FREE_PLAN_CONFIRMED` | For Groq free | Set to `'true'` only after confirming your key uses an eligible free tier. |

How to get a free Google AI Studio API key safely:
1. Sign in to **Google AI Studio** (`https://aistudio.google.com/apikey`) with the Google account you want to use.
2. Create a new API key on an eligible free-tier project (check your project's billing status before enabling).
3. Copy the key directly into Apps Script **Project Settings → Script Properties → `GEMINI_API_KEY`**, set `GEMINI_FREE_PLAN_CONFIRMED` to `true`, and optionally set `GEMINI_MODEL` to `gemini-3.8-flash`.
4. **Never** commit API keys to Git, paste them into chat/screenshots, or enter them into Google Sheets. If a key is accidentally exposed, revoke and rotate it immediately in Google AI Studio.
5. Open WorkEnvoy **Settings → AI Provider**, enable **AI Agent** (`aiEnabled`), tick **Explicit processing consent** (`aiConsent`), choose matching provider/model/tier settings, and save. Sending email always requires clicking **Review & send** manually.

### Secondary Google account callback

The Apps Script `/usercallback` can fail before WorkEnvoy runs when Google returns the consent response in the secondary account's session. For an explicitly selected secondary email, the optional callback deployment uses the same project and its private Script Properties. It checks a signed, ten-minute, single-use request and exchanges the code with the saved PKCE verifier. It returns plain text. The existing workspace URL and its RPCs stay owner-only. Owner grants continue to use the existing redirect.

1. Keep automation off. Compare the generated `dist/apps-script/Code.gs` with the latest live source before saving the update. Use the same Apps Script project and preserve its existing owner-only deployment, properties, manifest scopes, and trigger.
2. From the updated source, create a **separate Web app deployment** for the callback. Set **Execute as** to the deploying user and allow **Anyone** so the endpoint can receive consent from another session. Keep the main deployment's **Only myself** access. Copy the new callback deployment URL and append `/oauth/secondary` to its `/exec` path. From a signed-out window check that the callback with no state returns a generic failure and the root shows **Owner access required**.
3. In Google Cloud Console, add the exact new callback URL to **Authorized redirect URIs** for both the direct and agent OAuth clients. Retain the existing `/usercallback` entries. In Apps Script **Script Properties**, set `GOOGLE_SECONDARY_CALLBACK_URL` to the new URL and set `WORKENVOY_OAUTH_STATE_KEY` to a private random 32-byte key represented by 64 hexadecimal characters. Set it directly in the editor. Keep it out of chat, logs, and source.
4. Update the existing owner-only web deployment to the tested version so it issues secondary authorization requests, preserving its URL and access. In **Accounts → Connect Google account**, enter the secondary email explicitly and select only **Gmail read**. To avoid Google Apps Script's multi-login `script.google.com/accounts?authuser=1` redirect bug ("Page not found"), copy the **Continue to Google** link and complete consent in an Incognito/private window or separate browser profile signed into only the secondary account (and ensure the granular Gmail read checkbox is ticked on Google's consent screen). After consent, reload the owner workspace and confirm both accounts are present. In the secondary account card, authorize background access with **Gmail read** only using the same single-account window. Leave existing owner permissions and Calendar settings in place.

## Storage layout

All app-owned records (settings, connections metadata, conversations, messages, tasks, drafts, routes, sources, activity, sync checkpoints, budgets) live in the private spreadsheet through a versioned record store. Credentials and tokens never enter the Sheet: they stay in restricted script properties / the OAuth2 property store. Exports exclude connections and secrets by design.

## Troubleshooting

- `SETUP_REQUIRED: Set the STORAGE_SPREADSHEET_ID...` — the property is missing or the spreadsheet needs at least one worksheet. Because storage opens before the app service, this surfaces as an error alert (not the in-app SETUP banner); the banner's `setupRequired` list covers checks made once the service is up (currently OAuth client credentials).
- `UNAUTHORIZED: Owner access required` — you are signed into a different Google account than `OWNER_EMAIL`.
- `BUSY` — another web/trigger execution holds the script lock; retry shortly.
- Browser shows the SETUP banner — check `state.app.setupRequired`; it lists what the configured setup checks found (OAuth client credentials). A missing storage spreadsheet appears as the SETUP_REQUIRED error above instead.
