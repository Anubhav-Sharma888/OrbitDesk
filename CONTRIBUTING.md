# Contributing to WorkEnvoy

Thank you for helping improve **WorkEnvoy**. This guide covers local setup, running every runtime and test suite, local OAuth configuration, documentation validation, and pull request requirements.

---

## Prerequisites

- **Node.js 24+** (`engines.node: ">=24"` in `package.json`) and `npm`
- **Java 17 or 21** (Eclipse Temurin recommended) — required for Android Java syntax checks and JUnit 4 unit tests
- **Android SDK (API 36)** & **Gradle 8.10.2** — required only when modifying or testing `android/`
- **Wrangler CLI** (installed via `npx wrangler`) — required only when deploying to Cloudflare Workers + D1

> **Windows PowerShell 5.1 note:** Use `;` instead of `&&` to chain commands in Windows PowerShell 5.1, or run commands one per line.

---

## 1. Local Setup

Install dependencies cleanly without lifecycle scripts:

```sh
npm ci --ignore-scripts
```

If you plan to run the Edge Worker with live Google/Zoho OAuth or BYOK AI keys locally, copy the example environment file:

```sh
cp .dev.vars.example .dev.vars
```

Never commit `.dev.vars`, `wrangler.toml` with live database IDs, or real API keys.

---

## 2. Running WorkEnvoy Locally

### Web App (Demo Mode — Zero Credentials Required)

Runs the full Haven v4.0 UI backed by `AppService` on clearly labeled sample data at `http://127.0.0.1:4174`:

```sh
npm run build
npm run preview
```

### Edge Worker Backend (Local Node Adapter)

Builds `dist/edge/worker.mjs` and `dist/edge/node-server.mjs` and starts the local Edge server (with live SSE streaming, OAuth 2.1, and `/mcp`) at `http://127.0.0.1:8787`:

```sh
npm run build:edge
npm run edge:dev
```

### Local Stdio MCP Server

```sh
npm run build
npm run mcp
```

Pass `--export <path-to-export.json>` to run in strictly read-only export snapshot mode.

---

## 3. Running Tests & Quality Gates

### Typecheck

```sh
npm run typecheck
```

### Unit, Edge & Contract Tests (Vitest)

```sh
npm test
```

Run a single test file while iterating:

```sh
npx vitest run tests/contracts/docs-check.test.ts
```

### Documentation Validation

Run the zero-dependency documentation validator (verifies relative links, zero UTF-8 mojibake, Haven v4.0 currency in `DESIGN.md`, and 100% RPC command coverage in `docs/rpc-reference.md`):

```sh
node scripts/check-docs.mjs
```

### Playwright Browser & Accessibility Tests

Install Chromium once (if not already installed):

```sh
npx playwright install --with-deps chromium
```

Run the full browser suite or target a specific spec:

```sh
npm run test:browser
npx playwright test tests/browser/a11y-audit.spec.ts
```

### Android Java Compilation & JUnit 4 Tests

Requires `JAVA_HOME` (Java 17/21), `ANDROID_HOME` (Android API 36), and Gradle 8.10.2:

```sh
# Syntax-check Android Java sources against API 36
javac --release 17 -cp "$ANDROID_HOME/platforms/android-36/android.jar" -d /tmp/od-javac android/app/src/main/java/com/workenvoy/app/*.java

# Run Android JUnit 4 unit tests
cd android
gradle --no-daemon testDebugUnitTest
```

### Full Production Build Verification

```sh
npm run build
npm run build:edge
```

---

## 4. Local OAuth Setup (Optional Live Testing)

1. **Google Cloud Console:**
   - Create a Web Application OAuth 2.0 Client ID.
   - Add Authorized Redirect URI: `http://127.0.0.1:8787/oauth/google/callback`
   - Under **Google Auth Platform -> Audience**, add your test Google account(s) (or switch to **In production** unverified for personal use without 7-day token expiry).
   - Enable the Google APIs you intend to test (Gmail, Calendar, Classroom, Tasks, Drive, Docs, Sheets, People/Contacts, Slides).
   - Put `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `WORKENVOY_MASTER_KEY` (32-byte random base64url), and `OWNER_EMAIL` into `.dev.vars` (or environment variables when running `npm run edge:dev`).
2. **Zoho Mail (Optional):**
   - Create a Server-based Application in the Zoho API Console.
   - Add Redirect URI: `http://127.0.0.1:8787/oauth/zoho/callback`
   - Configure `ZOHO_CLIENT_ID` and `ZOHO_CLIENT_SECRET`.
3. **Web Push VAPID (Optional):**
   - Generate a local keypair with `node scripts/generate-vapid.mjs` and set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT`.

---

## 5. Architectural & Security Rules

- **Zero `innerHTML` in `src/ui/**`:** Never introduce `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval(`, or `new Function(`. CI enforces this automatically.
- **No autonomous email sends or unconfirmed external writes:** Preserve all human-confirmation gates (`draft.send`, `/api/drafts/send`, `confirm_agent_action`, `SESSION_ONLY_RPC_COMMANDS`).
- **Keep read-only Workspace apps read-only:** Classroom, Drive, Contacts, and Slides must never add write scopes or mutating tools.
- **Keep `docs/rpc-reference.md` in sync:** Whenever you add or change an RPC command in `handleApiRpc`, update [docs/rpc-reference.md](docs/rpc-reference.md) and run `node scripts/check-docs.mjs`.
- **Protected local files:** Never commit personal `wrangler.toml` database IDs, `.dev.vars`, or secrets. Use `node scripts/bump-version.mjs <semver> [versionCode]` when cutting a release.

---

## 6. Pull Request Checklist

Before opening or marking a PR ready for review, confirm:

- [ ] `npm run typecheck` passes with 0 errors.
- [ ] `npm test` passes (all unit, edge, integration, and contract tests, including `tests/contracts/docs-check.test.ts`).
- [ ] `node scripts/check-docs.mjs` exits `0` with no broken links, mojibake, or undocumented RPC commands.
- [ ] `npm run build` and `npm run build:edge` succeed cleanly.
- [ ] `npm run test:browser` passes (including Playwright accessibility checks) for any UI or RPC changes.
- [ ] Android JUnit tests pass (`gradle --no-daemon testDebugUnitTest`) for any `android/` changes.
- [ ] Zero forbidden DOM sinks (`innerHTML`, `eval`, etc.) in `src/ui/**` and zero secrets/tokens in `git diff`.
- [ ] [CHANGELOG.md](CHANGELOG.md), [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), or [docs/rpc-reference.md](docs/rpc-reference.md) updated if architecture, security controls, or RPCs changed.
