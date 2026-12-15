# OrbitDesk Gate 5 live verification — VERIFIED (16 December 2026)

Updated 16 December 2026 (IST). **All Gate 5 acceptance criteria are now live-verified** on Apps Script **Version 7** (`cfceea7`), and automation has been restored to **off** (`automationEnabled: false`).

## Initial owner checks (17–19 November 2026)

| Check | Result | Live evidence |
| --- | --- | --- |
| Owner Gmail background import | Pass | Version 5 recorded four successful scheduled Gmail imports on 17 November under a Gmail read-only background grant. Calendar reconciliation reported insufficient permissions during that pilot. |
| Automation off | Pass | Version 6 `scheduledSync` was time-driven (`00:08:02 IST`, 19 November): `status=disabled pages=0 items=0`; owner `lastSuccessAt` (`2026-11-16T19:58:10.218Z`) unchanged. Re-verified on Version 7 (`00:18:02` and `00:28:03 IST`, 15 December): `status=disabled pages=0 items=0`. |
| Scheduled Calendar write | Pass | Version 6 `scheduledSync` (`01:28:02 IST`, 19 November): `status=ok pages=1 items=5`. Google Calendar showed one **Gate 5 scheduled Calendar test** event on **OrbitDesk test** (`08:08–08:38 IST`, 20 November). |

## Full Gate 5 completion checks (14–16 December 2026, Version 7)

### Deployment & provenance
- **Source commit:** `cfceea7` (`Code.gs` SHA-256 `222D5DE629EBCDDCDF367FB76C6A60E0A6193E5AEACF80BE65CCBC7365BD4B3C`, `Index.html` `D2DD3B6096C36D5C680C4E3AF5E18C174E863670FB485B15BCA40FCF0BF803B9`, `appsscript.json` `C3CCD9560D912709762E6BE6044D0C21ABC514F0647CF33C5A16A3DD272D8B6E`).
- **Owner-only workspace deployment (preserved):** `AKfycbwTteSvWYIGeJFoMEbxobmhxS_i6LuxqNEjL12C9aqXwZ6D3wMBrX9_BMPP2nhGZFjR` — updated to **Version 7**, Execute as **Me**, Who has access **Only myself**.
- **Secondary OAuth callback deployment (new):** `AKfycbxEuPY7BPVaJiRdEmiqAVxE_XWO9hwJdssIXovoAS2BXfT9otAr9xyxCUttyNx2oHVI` — **Version 7**, Execute as **Me**, Who has access **Anyone**; registered `.../exec/oauth/secondary` on Google Cloud OAuth web clients (preserving `/usercallback`) and configured `GOOGLE_SECONDARY_CALLBACK_URL` + private 64-hex `ORBITDESK_OAUTH_STATE_KEY` in Script Properties (never logged or committed).
- **Trigger:** single time-driven `scheduledSync` trigger (`Every 10 minutes`) targeting **Version 7**.

### Live verification evidence

| Check | Result | Live evidence |
| --- | --- | --- |
| Secondary callback negative checks | Pass | Missing `state` (`.../exec/oauth/secondary`) and duplicate/invalid `state` (`?state=bad&state=dup&code=x`) both returned generic failure text (`Connection could not be completed. Return to OrbitDesk and start a new connection request.`) without mutating grants. |
| Secondary direct account linking (`anubhav17082006@gmail.com`) | Pass | Linked at `00:16:04 IST` (15 Dec) via `/oauth/secondary` with `mail.read` only (using a single-account Incognito consent session to avoid Google's `script.google.com/accounts?authuser=1` multi-login redirect bug). Script Properties recorded 2 `connection:google:*` entries (`110308993223414888071` owner + `104243880081498725396` secondary) and 2 `oauth2.orbitdesk_manual_*` grants. |
| Secondary background `mail.read` grant | Pass | Authorized at `00:23:48 IST` (15 Dec) with `mail.read` only while automation was off. Script Properties recorded 2 `oauth2.orbitdesk_agent_*` grants (`c50afe61-...` owner + `79d1ed47-...` secondary), `0` leftover `pending:*` entries; owner Gmail/Calendar grants preserved. |
| Expired Testing-mode refresh token fail-closed | Pass | At `00:38:02 IST` (15 Dec, `status=ok pages=2 items=5`), owner's expired Nov 18 Testing-mode background grant failed closed (`failures: 2`, `"Google authorization expired (testing-mode refresh token or grant revoked); reconnect this account"`) without disrupting the secondary account (`failures: 0`, 5 items imported). Owner background grant (`mail.read`, `calendar.list`, `calendar.read`, `calendar.write`) was then refreshed at `00:43:22 IST`. |
| Multi-account fair rotation, checkpoints & budgets (21+ hours) | Pass | At `00:48:02 IST` (`status=ok pages=2 items=8`), both accounts rotated cleanly with `failures: 0`: secondary progressed `version 10 → 15` (pending IDs `12 → 7`, `lastSuccessAt` unset while initial pass partial) and owner graduated to `mode="history"` (`historyId "1982711"`). Over 21+ hours through `22:28:02 IST` (15 Dec), both accounts stayed at `failures: 0` in `history` mode (`181584` / `2055034`) across UTC day rollover: `sync_budgets` `2026-12-14` = `272` calls, `2026-12-15` = `353` calls (strictly under 500/day). |
| Fresh provider-side revocation fail-closed | Pass | After revoking OrbitDesk in `myaccount.google.com/connections` under `anubhav17082006@gmail.com` (~`23:57 IST`, 15 Dec), the next natural run at **`23:58:02 IST`** (`31.426 s`, `status=ok pages=2 items=0`) failed closed immediately for `google:104243880081498725396` (`failures: 1`, `nextAttemptAt` backoff set, `error: "Google authorization expired (testing-mode refresh token or grant revoked); reconnect this account"`, `lastSuccessAt`/`lastGmailSuccessAt` and `historyId "181593"` frozen at `18:18:06.680Z`), while owner `google:110308993223414888071` continued syncing cleanly (`failures: 0`, `lastGmailSuccessAt: 2026-12-15T18:28:06.529Z`, `historyId "2055179"`). |
| Safe operating state & Calendar check | Pass | Google Calendar inspected under `anubhav17826@gmail.com`: zero unintended OrbitDesk events outside **OrbitDesk test** (only the original 20 Nov test event exists). Automation turned off and saved (`settings/owner` row 229, `version: 10`, `updatedAt: 2026-12-15T18:36:10.666Z`: `automationEnabled: false`, `aiEnabled: false`, `aiConsent: false`, `remindersCalendar: null`; activity row 1066 `settings.save` `success`). |

## Operational note
- Google OAuth projects in **Testing** publishing status expire refresh tokens after 7 days; reconnect accounts when prompted or keep Testing-mode expiry in mind during the daily-use trial.
- No billing was activated, AI remains off, and Microsoft/WhatsApp remain excluded.
