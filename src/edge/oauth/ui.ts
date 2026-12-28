// OrbitDesk OAuth 2.1 Haven v3.0 HTML templates (consent, web login, account link, Android callback).

import type { Capability } from '../../shared/contracts.js';
import type { EdgeMode } from '../types.js';
import { ANDROID_REDIRECT_URI, csrfCookie, randomToken } from './crypto.js';
import { MINIMAL_LOGIN_CAPABILITIES, renderAdminPolicyDiagnostic } from './pages.js';
import { ANDROID_CLIENT_ID, escapeHtml, htmlResponse, parseScopes } from './shared.js';

export const HAVEN_FONTS_HTML = `<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500&family=JetBrains+Mono:wght@400;500&family=Plus+Jakarta+Sans:wght@500;600;700&display=swap" rel="stylesheet" />`;

export const GOOGLE_G_MARK_SVG = `<span class="google-g" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/><path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/></svg></span>`;

export const HAVEN_BASE_CSS = `
  :root {
    color-scheme: light dark;
    --font-display: "Plus Jakarta Sans", "DM Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --font-body: "DM Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Consolas, monospace;
    --bg: #F3F6F5;
    --surface: #FFFFFF;
    --surface-low: #E9EFED;
    --text: #142624;
    --muted: #4C6360;
    --subtle: #4C6360;
    --border: #DCE5E2;
    --border-strong: #C5D3CE;
    --primary: #1A6F67;
    --primary-hover: #145952;
    --on-primary: #FFFFFF;
    --accent-soft: #E0F2EF;
    --coral: #C64B55;
    --active-row: #E6F2F0;
    --success-bg: #E0F2EF;
    --success-fg: #145952;
    --success-line: rgba(26, 111, 103, 0.28);
    --error-bg: #FCECED;
    --error-fg: #99303A;
    --error-line: rgba(198, 75, 85, 0.30);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0F1616;
      --surface: #172121;
      --surface-low: #1D2929;
      --text: #E8F1EF;
      --muted: #9BB2AE;
      --subtle: #9BB2AE;
      --border: #263534;
      --border-strong: #354A48;
      --primary: #56BBAE;
      --primary-hover: #6FC8BC;
      --on-primary: #0F1616;
      --accent-soft: #193533;
      --coral: #C64B55;
      --active-row: #1C2F2E;
      --success-bg: #193533;
      --success-fg: #87D4CA;
      --success-line: rgba(86, 187, 174, 0.30);
      --error-bg: #2E191B;
      --error-fg: #F0939A;
      --error-line: rgba(240, 147, 154, 0.32);
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: var(--font-body);
    background: var(--bg);
    color: var(--text);
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    width: 100%;
    max-width: 520px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 28px;
  }
  .eyebrow-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 14px;
    flex-wrap: wrap;
  }
  .brand-label {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--text);
  }
  .badge {
    display: inline-block;
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 500;
    color: var(--muted);
    background: var(--surface-low);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 3px 10px;
  }
  h1 {
    margin: 0 0 8px;
    font-family: var(--font-display);
    font-weight: 600;
    font-size: 28px;
    line-height: 1.2;
    letter-spacing: -0.025em;
    color: var(--text);
  }
  p {
    margin: 0 0 18px;
    color: var(--muted);
    line-height: 1.55;
    font-size: 14px;
  }
  .redirect-target {
    display: flex;
    flex-direction: column;
    gap: 4px;
    background: var(--surface-low);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
    margin-bottom: 16px;
  }
  .redirect-label {
    font-family: var(--font-mono);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: .04em;
    color: var(--subtle);
  }
  .redirect-host {
    font-family: var(--font-mono);
    font-size: 13px;
    font-weight: 500;
    color: var(--text);
    word-break: break-all;
  }
  ul.scope-list {
    list-style: none;
    padding: 0;
    margin: 0 0 16px;
    display: grid;
    gap: 8px;
  }
  ul.scope-list li {
    display: flex;
    flex-direction: column;
    gap: 3px;
    background: var(--surface-low);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
    font-size: 13px;
    color: var(--muted);
  }
  .scope-pill {
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--text);
    font-weight: 500;
  }
  .summary-box {
    background: var(--surface-low);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px;
    margin: 0 0 14px;
  }
  .summary-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
    margin: 0 0 8px;
  }
  .summary-items {
    list-style: none;
    padding: 0;
    margin: 0;
    display: grid;
    gap: 6px;
    font-size: 13px;
    color: var(--muted);
  }
  .summary-items li {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }
  .summary-items strong { color: var(--text); font-weight: 500; }
  .summary-tag {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--subtle);
    white-space: nowrap;
  }
  details.perm-details {
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 12px 14px;
    margin: 0 0 16px;
    background: var(--surface);
  }
  details.perm-details summary {
    cursor: pointer;
    font-size: 13px;
    font-weight: 500;
    color: var(--text);
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  details.perm-details summary::-webkit-details-marker { display: none; }
  details.perm-details summary::after {
    content: "+";
    font-family: var(--font-mono);
    font-size: 14px;
    color: var(--muted);
  }
  details.perm-details[open] summary::after { content: "−"; }
  .perm-list {
    margin-top: 12px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
    display: grid;
    gap: 8px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(205px, 1fr));
    gap: 8px;
    margin-top: 12px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }
  fieldset {
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px;
    margin: 0 0 16px;
  }
  legend {
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
    padding: 0 6px;
  }
  .app-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface-low);
    font-size: 13px;
    color: var(--text);
    cursor: pointer;
  }
  .app-row input[type="checkbox"] {
    margin-top: 2px;
    accent-color: var(--primary);
    width: 15px;
    height: 15px;
    flex-shrink: 0;
  }
  .app-row strong { font-weight: 500; }
  .app-row small {
    display: block;
    color: var(--muted);
    font-size: 12px;
    margin-top: 2px;
  }
  .safety {
    background: var(--success-bg);
    border: 1px solid var(--success-line);
    border-radius: 10px;
    padding: 11px 13px;
    font-size: 13px;
    color: var(--success-fg);
    margin-bottom: 18px;
  }
  .err {
    background: var(--error-bg);
    border: 1px solid var(--error-line);
    border-radius: 10px;
    padding: 10px 12px;
    color: var(--error-fg);
    font-size: 13px;
    margin-bottom: 14px;
  }
  .actions {
    display: flex;
    gap: 10px;
  }
  button {
    min-height: 44px;
    border-radius: 10px;
    padding: 10px 16px;
    font-family: var(--font-body);
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
  }
  .approve {
    flex: 1;
    background: var(--primary);
    color: var(--on-primary);
    border: 1px solid var(--primary);
  }
  .approve:hover { background: var(--primary-hover); }
  .deny {
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border-strong);
    flex: 0 0 104px;
  }
  .deny:hover { background: var(--surface-low); }
  .full-cta { width: 100%; }
  .google-g {
    width: 22px;
    height: 22px;
    border-radius: 999px;
    background: #FFFFFF;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
`;

export function renderConsentPage(params: {
 clientName: string;
 mode: EdgeMode;
 clientId: string;
 redirectUri: string;
 scope: string;
 codeChallenge: string;
 codeChallengeMethod: string;
 state: string;
 resource: string;
 baseUrl: string;
 loginHint?: string;
 csrfToken?: string;
 error?: string;
}): Response {
 const csrfToken = params.csrfToken ?? randomToken(24);
 const isAndroid = params.clientId === ANDROID_CLIENT_ID;
 const redirectHost = (() => {
  if (isAndroid) return params.redirectUri;
  try {
   const parsed = new URL(params.redirectUri);
   return parsed.host || `${parsed.protocol}//${parsed.pathname.replace(/^\/+/, '')}`;
  } catch {
   return params.redirectUri;
  }
 })();
 const modeLabel =
  params.mode === 'beta_multi_tenant' ? 'Beta multi-tenant' : 'Self-hosted workspace';
 const scopeItems = parseScopes(params.scope)
  .map(s => {
   const desc =
    s === 'orbitdesk:read'
     ? 'Read tasks, sources, calendars, drafts, routes, and activity'
     : s === 'orbitdesk:write'
       ? 'Create/update tasks, schedule on writable calendars, and save reply drafts (never sends email)'
       : 'Sync connected Gmail, Classroom (read-only), and Calendar sources';
   return `<li><span class="scope-pill">${escapeHtml(s)}</span><span>${escapeHtml(desc)}</span></li>`;
  })
  .join('');

 const minimalCapsSet = new Set<Capability>(MINIMAL_LOGIN_CAPABILITIES);
 const isChecked = (cap: Capability) => (minimalCapsSet.has(cap) ? ' checked' : '');
 const capabilityCheckboxesHtml = `
        <label class="app-row">
          <input type="checkbox" name="cap_gmail_read" value="1"${isChecked('mail.read')} />
          <span><strong>Gmail (read-only)</strong><small>Import messages and deadlines for triage and draft context.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_gmail_send" value="1"${isChecked('mail.send')} />
          <span><strong>Gmail (allow approved replies later)</strong><small>Optional: enables sending ONLY after explicit human approval inside OrbitDesk UI.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_calendar_read" value="1"${isChecked('calendar.read')} />
          <span><strong>Google Calendar (read-only)</strong><small>List calendars and read events.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_calendar_write" value="1"${isChecked('calendar.write')} />
          <span><strong>Google Calendar (writable calendars only)</strong><small>Optional: create/update events strictly on writable calendars.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_classroom_read" value="1"${isChecked('classroom.read')} />
          <span><strong>Google Classroom (strictly read-only)</strong><small>Import active courses and coursework. OrbitDesk never submits coursework.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_tasks_read" value="1"${isChecked('tasks.read')} />
          <span><strong>Google Tasks (read)</strong><small>List your Google Task lists and tasks.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_tasks_write" value="1"${isChecked('tasks.write')} />
          <span><strong>Google Tasks (read &amp; write)</strong><small>Create and complete tasks in Google Tasks.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_drive_read" value="1"${isChecked('drive.read')} />
          <span><strong>Google Drive (strictly read-only, opt-in)</strong><small>Search file metadata only. Never modifies or deletes files.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_docs_read" value="1"${isChecked('docs.read')} />
          <span><strong>Google Docs (read)</strong><small>Read text from Docs you specify.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_docs_write" value="1"${isChecked('docs.write')} />
          <span><strong>Google Docs (read &amp; create)</strong><small>Create new Google Docs with optional initial text.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_sheets_read" value="1"${isChecked('sheets.read')} />
          <span><strong>Google Sheets (read)</strong><small>Read bounded cell ranges from Sheets you specify.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_sheets_write" value="1"${isChecked('sheets.write')} />
          <span><strong>Google Sheets (read &amp; append)</strong><small>Append rows to Sheets (never OrbitDesk’s internal storage Sheet).</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_contacts_read" value="1"${isChecked('contacts.read')} />
          <span><strong>Google Contacts (strictly read-only)</strong><small>Look up contact names and email addresses.</small></span>
        </label>
        <label class="app-row">
          <input type="checkbox" name="cap_slides_read" value="1"${isChecked('slides.read')} />
          <span><strong>Google Slides (strictly read-only)</strong><small>Extract slide text, tables, and speaker notes.</small></span>
        </label>`;

 const pageTitle = isAndroid
  ? 'Sign in to OrbitDesk Android — OrbitDesk'
  : `Authorize ${escapeHtml(params.clientName)} — OrbitDesk`;
 const headingText = isAndroid
  ? 'Sign in to OrbitDesk Android'
  : `Authorize ${escapeHtml(params.clientName)}`;
 const subtitleHtml = isAndroid
  ? params.mode === 'self_hosted'
    ? '<p>Sign in with your workspace owner account first; link additional Gmail/Work/Edu accounts anytime inside <strong>Accounts</strong>. Connected using OAuth 2.1 + PKCE.</p>'
    : '<p>Connect your Google account to the OrbitDesk Android app using OAuth 2.1 + PKCE. You can add more accounts or adjust permissions anytime in <strong>Accounts</strong>.</p>'
  : params.mode === 'self_hosted'
    ? '<p>This MCP client is requesting scoped OAuth 2.1 + PKCE access to your OrbitDesk workspace. Sign in with your workspace owner account first; link additional Gmail/Work/Edu accounts anytime inside <strong>Accounts</strong>.</p>'
    : '<p>This MCP client is requesting scoped OAuth 2.1 + PKCE access to your OrbitDesk workspace.</p>';
 const redirectLabel = isAndroid ? 'Returns to mobile app' : 'Authorization code will be sent to';
 const permissionsSection = isAndroid
  ? `<div class="summary-box">
        <div class="summary-title">Default workspace permissions</div>
        <ul class="summary-items">
          <li><strong>Gmail</strong><span class="summary-tag">Read-only · drafts only</span></li>
          <li><strong>Google Calendar</strong><span class="summary-tag">Read-only by default</span></li>
          <li><strong>Google Classroom</strong><span class="summary-tag">Strictly read-only</span></li>
        </ul>
      </div>
      <details class="perm-details">
        <summary>Customize individual Google Workspace permissions</summary>
        <div class="perm-list">${capabilityCheckboxesHtml}
        </div>
      </details>`
  : `<fieldset>
        <legend>Selective Google Workspace access</legend>
        <div class="perm-list" style="margin-top:0;padding-top:0;border-top:0;">${capabilityCheckboxesHtml}
        </div>
      </fieldset>`;
 const safetyHtml = isAndroid
  ? '<strong>Human-approval boundary:</strong> OrbitDesk can create reply drafts, but <strong>never</strong> sends email directly. Sending always requires explicit confirmation inside OrbitDesk.'
  : '<strong>Human-approval boundary:</strong> MCP clients can create reply drafts, but <strong>never</strong> send email directly. Sending always requires explicit confirmation in OrbitDesk.';
 const denyLabel = isAndroid ? 'Cancel' : 'Deny';
 const approveLabel = isAndroid ? 'Continue with Google' : 'Approve &amp; continue with Google';

 const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${pageTitle}</title>
${HAVEN_FONTS_HTML}
<style>${HAVEN_BASE_CSS}</style>
</head>
<body>
  <main class="card">
    <div class="eyebrow-row">
      <span class="brand-label">OrbitDesk</span>
      <span class="badge">${escapeHtml(modeLabel)}</span>
    </div>
    <h1>${headingText}</h1>
    ${subtitleHtml}
    <div class="redirect-target">
      <span class="redirect-label">${escapeHtml(redirectLabel)}</span>
      <code class="redirect-host">${escapeHtml(redirectHost)}</code>
    </div>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ''}
    ${isAndroid ? '' : `<ul class="scope-list">${scopeItems}</ul>`}
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />${
       params.loginHint ? `\n      <input type="hidden" name="login_hint" value="${escapeHtml(params.loginHint)}" />` : ''
      }
      ${permissionsSection}
      <div class="safety">${safetyHtml}</div>
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">${denyLabel}</button>
        <button class="approve" type="submit" name="decision" value="approve">${GOOGLE_G_MARK_SVG}<span>${approveLabel}</span></button>
      </div>
    </form>
  </main>
</body>
</html>`;
 return htmlResponse(html, 200, { 'Set-Cookie': csrfCookie(csrfToken, params.baseUrl) });
}

export function renderSimplePage(
 title: string,
 message: string,
 status = 200,
 extraHeaders: Record<string, string> = {}
): Response {
 const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)} — OrbitDesk</title>
${HAVEN_FONTS_HTML}
<style>${HAVEN_BASE_CSS}</style>
</head>
<body>
  <main class="card" style="max-width:460px">
    <div class="eyebrow-row"><span class="brand-label">OrbitDesk</span></div>
    <h1>${escapeHtml(title)}</h1>
    <p style="margin-bottom:0">${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
 return htmlResponse(html, status, extraHeaders);
}

export function renderWebLoginPage(
 baseUrl: string,
 mode: EdgeMode,
 error?: string,
 existingCsrf?: string,
 loginHint?: string
): Response {
 const csrfToken = existingCsrf ?? randomToken(24);
 const introHtml =
  mode === 'self_hosted'
   ? '<p>Sign in with your workspace owner account first; link additional Gmail/Work/Edu accounts anytime inside <strong>Accounts</strong>.</p>'
   : '<p>Connect your Google Workspace account to open your unified inbox, calendar, and Classroom workspace. You can link additional accounts anytime in <strong>Accounts</strong>.</p>';
 const minimalCapsSet = new Set<Capability>(MINIMAL_LOGIN_CAPABILITIES);
 const isChecked = (cap: Capability) => (minimalCapsSet.has(cap) ? ' checked' : '');
 const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Sign in — OrbitDesk</title>
${HAVEN_FONTS_HTML}
<style>${HAVEN_BASE_CSS}</style>
</head>
<body>
  <main class="card">
    <div class="eyebrow-row">
      <span class="brand-label">OrbitDesk</span>
      <span class="badge">OAuth 2.1 + PKCE</span>
    </div>
    <h1>Sign in to OrbitDesk</h1>
    ${introHtml}
    ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
    <form method="post" action="/oauth/login">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />${
       loginHint ? `\n      <input type="hidden" name="login_hint" value="${escapeHtml(loginHint)}" />` : ''
      }
      <details class="perm-details" open>
        <summary>Google Workspace apps (minimal defaults; toggle optional scopes)</summary>
        <div class="grid">
          <label class="app-row"><input type="checkbox" name="cap_gmail_read" value="1"${isChecked('mail.read')} /><span><strong>Gmail (read)</strong><small>Sync messages &amp; deadlines</small></span></label>
          <label class="app-row"><input type="checkbox" name="cap_gmail_send" value="1"${isChecked('mail.send')} /><span><strong>Gmail (send*)</strong><small>Optional: human-approved replies only</small></span></label>
          <label class="app-row"><input type="checkbox" name="cap_calendar_read" value="1"${isChecked('calendar.read')} /><span><strong>Calendar (RO)</strong><small>List calendars &amp; read events</small></span></label>
          <label class="app-row"><input type="checkbox" name="cap_calendar_write" value="1"${isChecked('calendar.write')} /><span><strong>Calendar (R/W)</strong><small>Optional: writable calendars only</small></span></label>
          <label class="app-row"><input type="checkbox" name="cap_classroom_read" value="1"${isChecked('classroom.read')} /><span><strong>Classroom (RO)</strong><small>Strictly read-only</small></span></label>
          <label class="app-row"><input type="checkbox" name="cap_tasks_write" value="1"${isChecked('tasks.write')} /><span><strong>Tasks (R/W)</strong><small>Optional: Google Tasks sync</small></span></label>
          <label class="app-row"><input type="checkbox" name="cap_drive_read" value="1"${isChecked('drive.read')} /><span><strong>Drive (RO)</strong><small>Optional: metadata search only</small></span></label>
          <label class="app-row"><input type="checkbox" name="cap_docs_write" value="1"${isChecked('docs.write')} /><span><strong>Docs (R/W)</strong><small>Optional: read &amp; create Docs</small></span></label>
          <label class="app-row"><input type="checkbox" name="cap_sheets_write" value="1"${isChecked('sheets.write')} /><span><strong>Sheets (R/W)</strong><small>Optional: internal storage protected</small></span></label>
          <label class="app-row"><input type="checkbox" name="cap_contacts_read" value="1"${isChecked('contacts.read')} /><span><strong>Contacts (RO)</strong><small>Optional: read-only People lookup</small></span></label>
          <label class="app-row"><input type="checkbox" name="cap_slides_read" value="1"${isChecked('slides.read')} /><span><strong>Slides (RO)</strong><small>Optional: read-only deck text</small></span></label>
        </div>
      </details>
      <div class="safety">Classroom, Drive, Contacts, and Slides are strictly read-only. Email sending always requires explicit human approval inside OrbitDesk.</div>
      <button class="approve full-cta" type="submit">${GOOGLE_G_MARK_SVG}<span>Continue with Google</span></button>
    </form>
  </main>
</body>
</html>`;
 return htmlResponse(html, 200, { 'Set-Cookie': csrfCookie(csrfToken, baseUrl) });
}

export function renderLinkConfirmPage(params: {
 baseUrl: string;
 tenantEmail: string;
 requestedCaps: Capability[];
 hint?: string;
}): Response {
 const csrfToken = randomToken(24);
 const capSummary = params.requestedCaps
  .map(cap => `<li><code>${escapeHtml(cap)}</code></li>`)
  .join('');

 const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Link Google account — OrbitDesk</title>
${HAVEN_FONTS_HTML}
<style>${HAVEN_BASE_CSS}</style>
</head>
<body>
  <main class="card">
    <div class="eyebrow-row">
      <span class="brand-label">OrbitDesk</span>
      <span class="badge">Account Link</span>
    </div>
    <h1>Link another Google account</h1>
    <p>Confirm adding a Google account to <strong>${escapeHtml(params.tenantEmail)}</strong>. Gmail remains draft-only and Classroom stays strictly read-only.</p>
    ${params.hint ? `<div class="redirect-target"><span class="redirect-label">Suggested account</span><code class="redirect-host">${escapeHtml(params.hint)}</code></div>` : ''}
    <div class="summary-box">
      <div class="summary-title">Requested permissions</div>
      <ul class="summary-items" style="flex-wrap:wrap;display:flex;gap:6px 10px;">${capSummary}</ul>
    </div>
    <form method="post" action="/oauth/link">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
      <input type="hidden" name="caps" value="${escapeHtml(params.requestedCaps.join(','))}" />${
       params.hint ? `\n      <input type="hidden" name="hint" value="${escapeHtml(params.hint)}" />` : ''
      }
      <div class="actions">
        <a class="deny" href="/?view=accounts" style="text-decoration:none;display:inline-flex;align-items:center;justify-content:center;">Cancel</a>
        <button class="approve" type="submit">${GOOGLE_G_MARK_SVG}<span>Continue with Google</span></button>
      </div>
    </form>
  </main>
</body>
</html>`;
 return htmlResponse(html, 200, { 'Set-Cookie': csrfCookie(csrfToken, params.baseUrl) });
}

export function renderAdminPolicyPage(domainHint?: string): Response {
 const diagnostic = renderAdminPolicyDiagnostic(domainHint);
 const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Workspace Admin Approval Required — OrbitDesk</title>
${HAVEN_FONTS_HTML}
<style>${HAVEN_BASE_CSS}</style>
</head>
<body>
  <main class="card" style="max-width:560px">
    <div class="eyebrow-row">
      <span class="brand-label">OrbitDesk</span>
      <span class="badge">admin_policy_enforced</span>
    </div>
    <h1>Access blocked by Workspace policy</h1>
    ${diagnostic.htmlSnippet}
    <div class="actions" style="margin-top:16px;">
      <a class="deny" href="/oauth/login" style="text-decoration:none;display:inline-flex;align-items:center;justify-content:center;">Try another account</a>
    </div>
  </main>
</body>
</html>`;
 return htmlResponse(html, 403);
}

export function handleAndroidAppLinkFallback(url: URL): Response {
 const params = new URLSearchParams();
 for (const key of ['code', 'state', 'error', 'error_description']) {
  const val = url.searchParams.get(key);
  if (val !== null && val.length > 0 && val.length <= 2048) {
   params.set(key, val);
  }
 }
 const query = params.toString();
 const deepLink = query ? `${ANDROID_REDIRECT_URI}?${query}` : ANDROID_REDIRECT_URI;
 const hasCode = params.has('code');
 const heading = hasCode ? 'Return to OrbitDesk Android' : 'OrbitDesk Android Sign-In';
 const bodyText = hasCode
  ? 'Your sign-in succeeded. Tap below to finish opening OrbitDesk if Android did not switch back automatically.'
  : 'Open this link from the OrbitDesk Android app to complete sign-in.';
 const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>${escapeHtml(heading)} — OrbitDesk</title>
${HAVEN_FONTS_HTML}
<style>${HAVEN_BASE_CSS}</style>
</head>
<body>
  <main class="card">
    <div class="eyebrow-row"><span class="brand-label">OrbitDesk</span><span class="badge">Android App Link</span></div>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(bodyText)}</p>
    <div class="actions">
      <a class="allow" href="${escapeHtml(deepLink)}" style="text-decoration:none;display:inline-flex;align-items:center;justify-content:center;">Open in OrbitDesk App</a>
    </div>
  </main>
</body>
</html>`;
 return htmlResponse(html, 200, {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer'
 });
}
