export interface SetupStatusSnapshot {
  ready: boolean;
  version: string;
  mode: 'self_hosted' | 'beta_multi_tenant';
  baseUrl: string;
  baseUrlInferred: boolean;
  googleRedirectUri: string;
  zohoRedirectUri: string;
  microsoftRedirectUri?: string;
  checks: {
    d1: boolean;
    masterKey: 'secret' | 'bootstrapped' | 'missing';
    vapid: 'secret' | 'bootstrapped' | 'missing';
    googleOAuth: boolean;
    owner: 'env' | 'claimed' | 'unclaimed' | 'multi_tenant';
    aiKey: boolean;
  };
}

const SETUP_HTML_CSP = [
  "default-src 'self'",
  "connect-src 'self'",
  'font-src https://fonts.gstatic.com',
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "script-src 'self'",
  "img-src 'self' data: https:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

const SETUP_JSON_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

const HAVEN_SETUP_FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;500&family=Plus+Jakarta+Sans:wght@500;600;700&display=swap" rel="stylesheet" />`;

const HAVEN_SETUP_CSS = `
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
    --border: #DCE5E2;
    --primary: #1A6F67;
    --primary-hover: #145952;
    --primary-fg: #FFFFFF;
    --accent-soft: #E0F2EF;
    --accent-fg: #145952;
    --ok-bg: #E1F4EC;
    --ok-fg: #0F5E45;
    --ok-border: #B8E2D0;
    --warn-bg: #FEF3E2;
    --warn-fg: #8A4B08;
    --warn-border: #F5D5A3;
    --req-bg: #FDECEC;
    --req-fg: #9B2626;
    --req-border: #F5C2C2;
    --info-bg: #EBF2F8;
    --info-fg: #1D4E75;
    --info-border: #C5D9EB;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0F1616;
      --surface: #172121;
      --surface-low: #1D2929;
      --text: #E8F1EF;
      --muted: #9BB2AE;
      --border: #263534;
      --primary: #56BBAE;
      --primary-hover: #6FC8BC;
      --primary-fg: #0B1918;
      --accent-soft: #193533;
      --accent-fg: #87D4CA;
      --ok-bg: #13312A;
      --ok-fg: #7AE0BE;
      --ok-border: #214F43;
      --warn-bg: #332612;
      --warn-fg: #F5C26B;
      --warn-border: #553E1B;
      --req-bg: #361A1D;
      --req-fg: #F59A9E;
      --req-border: #5B292E;
      --info-bg: #162938;
      --info-fg: #8CC4F0;
      --info-border: #24435B;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: var(--font-body);
    background: var(--bg);
    color: var(--text);
    line-height: 1.6;
    padding: 32px 20px 64px;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    max-width: 920px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 28px;
  }
  .eyebrow-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 14px;
  }
  .brand-group {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .brand {
    font-family: var(--font-display);
    font-weight: 700;
    font-size: 15px;
    color: var(--text);
    text-decoration: none;
    letter-spacing: -0.01em;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 500;
    border-radius: 999px;
    padding: 3px 10px;
    border: 1px solid var(--border);
    background: var(--surface-low);
    color: var(--muted);
    white-space: nowrap;
  }
  .pill-ok {
    background: var(--ok-bg);
    color: var(--ok-fg);
    border-color: var(--ok-border);
  }
  .pill-warn {
    background: var(--warn-bg);
    color: var(--warn-fg);
    border-color: var(--warn-border);
  }
  .pill-req {
    background: var(--req-bg);
    color: var(--req-fg);
    border-color: var(--req-border);
  }
  .pill-accent {
    background: var(--accent-soft);
    color: var(--accent-fg);
    border-color: var(--border);
  }
  h1 {
    font-family: var(--font-display);
    font-size: 28px;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: -0.025em;
    margin: 0 0 8px;
  }
  h2 {
    font-family: var(--font-display);
    font-size: 18px;
    font-weight: 600;
    letter-spacing: -0.015em;
    margin: 0 0 6px;
    color: var(--text);
  }
  h3 {
    font-family: var(--font-display);
    font-size: 15px;
    font-weight: 600;
    margin: 0 0 6px;
    color: var(--text);
  }
  p {
    font-size: 14px;
    color: var(--muted);
    margin: 0 0 10px;
  }
  p:last-child { margin-bottom: 0; }
  .lead {
    font-size: 15px;
    max-width: 68ch;
    margin-bottom: 20px;
  }
  .cta-row {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    font-family: var(--font-display);
    font-size: 14px;
    font-weight: 600;
    padding: 10px 18px;
    border-radius: 10px;
    text-decoration: none;
    border: 1px solid transparent;
    transition: background-color 0.15s ease, border-color 0.15s ease;
  }
  .btn-primary {
    background: var(--primary);
    color: var(--primary-fg);
  }
  .btn-primary:hover {
    background: var(--primary-hover);
    color: var(--primary-fg);
  }
  .btn-secondary {
    background: var(--surface-low);
    color: var(--text);
    border-color: var(--border);
  }
  .btn-secondary:hover {
    border-color: var(--primary);
    color: var(--primary);
  }
  .section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 16px;
  }
  .checklist {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .check-item {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    padding: 14px 16px;
    border-radius: 12px;
    background: var(--surface-low);
    border: 1px solid var(--border);
  }
  .check-main {
    min-width: 0;
    flex: 1;
  }
  .check-title {
    font-family: var(--font-display);
    font-size: 14px;
    font-weight: 600;
    color: var(--text);
    margin: 0 0 4px;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .check-desc {
    font-size: 13px;
    color: var(--muted);
    margin: 0;
  }
  .steps {
    display: flex;
    flex-direction: column;
    gap: 16px;
    margin-top: 14px;
  }
  .step {
    padding: 18px;
    border-radius: 12px;
    border: 1px solid var(--border);
    background: var(--surface-low);
  }
  .step-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 8px;
  }
  .step-num {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent-fg);
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 600;
    margin-right: 8px;
    flex-shrink: 0;
  }
  .step-title {
    display: inline-flex;
    align-items: center;
    font-family: var(--font-display);
    font-size: 15px;
    font-weight: 600;
    color: var(--text);
  }
  .callout-highlight {
    background: var(--warn-bg);
    border: 1px solid var(--warn-border);
    color: var(--warn-fg);
    border-radius: 12px;
    padding: 14px 16px;
    margin: 12px 0 4px;
  }
  .callout-highlight p {
    color: var(--warn-fg);
    font-size: 13.5px;
  }
  .callout-highlight strong {
    color: var(--warn-fg);
  }
  .callout-calm {
    background: var(--info-bg);
    border: 1px solid var(--info-border);
    border-radius: 12px;
    padding: 14px 16px;
    margin-top: 14px;
  }
  .callout-calm p {
    color: var(--info-fg);
    font-size: 13.5px;
  }
  .code-block {
    font-family: var(--font-mono);
    font-size: 12.5px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
    margin: 8px 0 10px;
    color: var(--text);
    overflow-x: auto;
    user-select: all;
    word-break: break-all;
  }
  pre.code-block {
    white-space: pre-wrap;
    word-break: break-word;
    user-select: text;
  }
  code {
    font-family: var(--font-mono);
    font-size: 12px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 1px 6px;
    color: var(--text);
    word-break: break-all;
  }
  .api-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
    margin-top: 10px;
  }
  .api-box {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
  }
  .api-box ul {
    margin: 6px 0 0;
    padding-left: 18px;
    font-size: 13px;
    color: var(--muted);
  }
  .api-box li { margin-bottom: 3px; }
  .mode-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
    margin-top: 14px;
  }
  .mode-card {
    background: var(--surface-low);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .mode-card-active {
    border-color: var(--primary);
    box-shadow: 0 0 0 1px var(--primary);
  }
  .mode-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  a {
    color: var(--primary);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  a:hover { color: var(--primary-hover); }
  footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding: 4px 4px 0;
    font-size: 13px;
    color: var(--muted);
  }
  .footer-links {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
  }
  @media (max-width: 700px) {
    body { padding: 16px 12px 44px; }
    .card { padding: 20px; }
    h1 { font-size: 24px; }
    .check-item { flex-direction: column; gap: 8px; }
    .api-grid, .mode-grid { grid-template-columns: 1fr; }
  }
`;

export function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildSanitizedSnapshot(snapshot: SetupStatusSnapshot): SetupStatusSnapshot {
  return {
    ready: Boolean(snapshot.ready),
    version: String(snapshot.version ?? ''),
    mode: snapshot.mode === 'beta_multi_tenant' ? 'beta_multi_tenant' : 'self_hosted',
    baseUrl: String(snapshot.baseUrl ?? ''),
    baseUrlInferred: Boolean(snapshot.baseUrlInferred),
    googleRedirectUri: String(snapshot.googleRedirectUri ?? ''),
    zohoRedirectUri: String(snapshot.zohoRedirectUri ?? ''),
    ...(snapshot.microsoftRedirectUri ? { microsoftRedirectUri: String(snapshot.microsoftRedirectUri) } : {}),
    checks: {
      d1: Boolean(snapshot.checks.d1),
      masterKey: snapshot.checks.masterKey,
      vapid: snapshot.checks.vapid,
      googleOAuth: Boolean(snapshot.checks.googleOAuth),
      owner: snapshot.checks.owner,
      aiKey: Boolean(snapshot.checks.aiKey),
    },
  };
}

export function renderSetupStatusJson(snapshot: SetupStatusSnapshot): Response {
  const safePayload = buildSanitizedSnapshot(snapshot);
  return new Response(JSON.stringify(safePayload), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
      'content-security-policy': SETUP_JSON_CSP,
    },
  });
}

function renderMasterKeyRow(state: SetupStatusSnapshot['checks']['masterKey']): {
  badgeClass: string;
  badgeText: string;
  description: string;
} {
  if (state === 'secret') {
    return {
      badgeClass: 'pill pill-ok',
      badgeText: 'Cloudflare Secret',
      description: 'AES-256-GCM vault key is provisioned as an encrypted Cloudflare Worker secret.',
    };
  }
  if (state === 'bootstrapped') {
    return {
      badgeClass: 'pill pill-accent',
      badgeText: 'Auto-bootstrapped',
      description:
        'A unique encryption master key was automatically generated on first boot. For optional defense-in-depth separation from D1, you can set your own via <code>wrangler secret put ORBITDESK_MASTER_KEY</code>.',
    };
  }
  return {
    badgeClass: 'pill pill-req',
    badgeText: 'Missing',
    description:
      'Set <code>ORBITDESK_MASTER_KEY</code> via <code>wrangler secret put ORBITDESK_MASTER_KEY</code> or verify D1 bootstrap permissions.',
  };
}

function renderVapidRow(state: SetupStatusSnapshot['checks']['vapid']): {
  badgeClass: string;
  badgeText: string;
  description: string;
} {
  if (state === 'secret') {
    return {
      badgeClass: 'pill pill-ok',
      badgeText: 'Cloudflare Secret',
      description:
        'Web Push VAPID keypair is configured as a Cloudflare Secret — ready for Desktop &amp; Mobile Chrome and iOS 16.4+ PWAs.',
    };
  }
  if (state === 'bootstrapped') {
    return {
      badgeClass: 'pill pill-accent',
      badgeText: 'Auto-bootstrapped',
      description:
        'Web Push VAPID keypair was auto-bootstrapped — ready for Desktop &amp; Mobile Chrome and iOS 16.4+ PWAs out of the box.',
    };
  }
  return {
    badgeClass: 'pill pill-warn',
    badgeText: 'Missing',
    description:
      'Web Push notifications will activate once VAPID keys are bootstrapped or supplied as Cloudflare secrets.',
  };
}

function renderOwnerRow(
  owner: SetupStatusSnapshot['checks']['owner'],
  mode: SetupStatusSnapshot['mode']
): {
  badgeClass: string;
  badgeText: string;
  description: string;
} {
  if (owner === 'multi_tenant' || mode === 'beta_multi_tenant') {
    return {
      badgeClass: 'pill pill-accent',
      badgeText: 'Shared Beta (Multi-tenant)',
      description:
        'Up to 100 signed-in users get isolated D1 storage. Set <code>OWNER_EMAIL</code> to keep any server-level <code>GEMINI_API_KEY</code> private to you while other users bring their own free BYOK key.',
    };
  }
  if (owner === 'env') {
    return {
      badgeClass: 'pill pill-ok',
      badgeText: 'Locked via OWNER_EMAIL',
      description: 'Instance access is locked to your configured <code>OWNER_EMAIL</code> environment variable.',
    };
  }
  if (owner === 'claimed') {
    return {
      badgeClass: 'pill pill-ok',
      badgeText: 'Owner Claimed',
      description: 'Ownership has been claimed on first sign-in and locked in D1 for this personal deployment.',
    };
  }
  return {
    badgeClass: 'pill pill-accent',
    badgeText: 'First Sign-In Claims',
    description:
      'No <code>OWNER_EMAIL</code> required — the first person to sign in with Google automatically claims ownership forever.',
  };
}

export function renderGuidedSetupHtml(snapshot: SetupStatusSnapshot): Response {
  const safe = buildSanitizedSnapshot(snapshot);
  const safeVersion = escapeHtml(safe.version);
  const safeBaseUrl = escapeHtml(safe.baseUrl);
  const safeGoogleRedirect = escapeHtml(safe.googleRedirectUri);
  const safeZohoRedirect = escapeHtml(safe.zohoRedirectUri);
  const safeMicrosoftRedirect = escapeHtml(safe.microsoftRedirectUri || '/oauth/microsoft/callback');

  const isBeta = safe.mode === 'beta_multi_tenant';
  const modeLabel = isBeta ? 'Shared Beta (beta_multi_tenant)' : 'Personal Self-Hosted (self_hosted)';

  const masterKeyInfo = renderMasterKeyRow(safe.checks.masterKey);
  const vapidInfo = renderVapidRow(safe.checks.vapid);
  const ownerInfo = renderOwnerRow(safe.checks.owner, safe.mode);

  const primaryCtaHtml = safe.ready
    ? `<a class="btn btn-primary" href="/">Open WorkEnvoy &rarr;</a>
       <a class="btn btn-secondary" href="/setup">Re-check Setup Status</a>`
    : `<a class="btn btn-primary" href="/setup">Re-check Setup Status</a>
       <a class="btn btn-secondary" href="/?demo=1">Preview Demo Workspace</a>`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>First-Run Guided Setup &mdash; WorkEnvoy</title>
${HAVEN_SETUP_FONTS}
<style>${HAVEN_SETUP_CSS}</style>
</head>
<body>
  <main class="shell">
    <section class="card">
      <div class="eyebrow-row">
        <div class="brand-group">
          <a class="brand" href="/">WorkEnvoy</a>
          <span class="pill">v${safeVersion}</span>
          <span class="pill pill-accent">${escapeHtml(modeLabel)}</span>
        </div>
        <span class="${safe.ready ? 'pill pill-ok' : 'pill pill-warn'}">${safe.ready ? 'Ready to Launch' : 'Setup Needed'}</span>
      </div>
      <h1>First-Run Guided Setup</h1>
      <p class="lead">
        ${
          safe.ready
            ? 'Your Cloudflare Worker deployment is configured and ready. Open WorkEnvoy to sign in with Google and start using your unified workspace.'
            : 'Your Cloudflare Worker and D1 database are online. Finish the 5-minute Google OAuth step below to unlock live Gmail, Calendar, Classroom, and Workspace sync.'
        }
      </p>
      <div class="cta-row">
        ${primaryCtaHtml}
      </div>
    </section>

    <section class="card" aria-labelledby="status-heading">
      <div class="section-head">
        <h2 id="status-heading">Live Status Checklist</h2>
        <span class="pill">Read-only &middot; Zero secrets exposed</span>
      </div>
      <ul class="checklist">
        <li class="check-item">
          <div class="check-main">
            <div class="check-title">
              Worker URL
              ${
                safe.baseUrlInferred
                  ? '<span class="pill pill-accent">Auto-detected</span>'
                  : '<span class="pill pill-ok">Configured</span>'
              }
            </div>
            <p class="check-desc"><code>${safeBaseUrl}</code></p>
          </div>
          <span class="pill pill-ok">Online</span>
        </li>

        <li class="check-item">
          <div class="check-main">
            <div class="check-title">Cloudflare D1 Database &amp; Schema</div>
            <p class="check-desc">
              ${
                safe.checks.d1
                  ? 'D1 binding is reachable and required workspace tables are initialized.'
                  : 'D1 binding could not be verified. Check your <code>DB</code> binding in Cloudflare Workers &amp; Pages &rarr; Settings &rarr; Bindings.'
              }
            </p>
          </div>
          <span class="${safe.checks.d1 ? 'pill pill-ok' : 'pill pill-req'}">${safe.checks.d1 ? 'Ready' : 'Check binding'}</span>
        </li>

        <li class="check-item">
          <div class="check-main">
            <div class="check-title">Encryption Master Key</div>
            <p class="check-desc">${masterKeyInfo.description}</p>
          </div>
          <span class="${masterKeyInfo.badgeClass}">${masterKeyInfo.badgeText}</span>
        </li>

        <li class="check-item">
          <div class="check-main">
            <div class="check-title">Web Push VAPID Keys</div>
            <p class="check-desc">${vapidInfo.description}</p>
          </div>
          <span class="${vapidInfo.badgeClass}">${vapidInfo.badgeText}</span>
        </li>

        <li class="check-item">
          <div class="check-main">
            <div class="check-title">Google OAuth Client</div>
            <p class="check-desc">
              ${
                safe.checks.googleOAuth
                  ? '<code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> are configured.'
                  : 'Add <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> using the checklist below.'
              }
            </p>
          </div>
          <span class="${safe.checks.googleOAuth ? 'pill pill-ok' : 'pill pill-req'}">${
            safe.checks.googleOAuth ? 'Configured &#10003;' : 'Required &mdash; 5 min setup'
          }</span>
        </li>

        <li class="check-item">
          <div class="check-main">
            <div class="check-title">Access &amp; Ownership</div>
            <p class="check-desc">${ownerInfo.description}</p>
          </div>
          <span class="${ownerInfo.badgeClass}">${ownerInfo.badgeText}</span>
        </li>

        <li class="check-item">
          <div class="check-main">
            <div class="check-title">AI Provider Key</div>
            <p class="check-desc">
              ${
                safe.checks.aiKey
                  ? 'Server-side AI key is configured. Individual users can also bring their own key in Settings &rarr; AI &amp; Keys.'
                  : 'Optional &mdash; or add later in Settings &rarr; AI &amp; Keys (Gemini, OpenAI, Anthropic, or OpenRouter).'
              }
            </p>
          </div>
          <span class="${safe.checks.aiKey ? 'pill pill-ok' : 'pill'}">${
            safe.checks.aiKey ? 'Configured &#10003;' : 'Optional &mdash; add later'
          }</span>
        </li>
      </ul>
    </section>

    <section class="card" aria-labelledby="google-heading">
      <div class="section-head">
        <h2 id="google-heading">Step-by-Step Google Cloud Console Checklist</h2>
        <span class="pill">Exact copy-paste values</span>
      </div>
      <p>Create a free Google Cloud project and configure OAuth credentials once. WorkEnvoy runs on your own credentials so you stay in full control.</p>

      <div class="steps">
        <div class="step">
          <div class="step-head">
            <span class="step-title"><span class="step-num">1</span>Enable Google Workspace APIs</span>
            <a href="https://console.cloud.google.com/apis/library" target="_blank" rel="noopener noreferrer">Open APIs Library &nearr;</a>
          </div>
          <p>In Google Cloud Console &rarr; <strong>APIs &amp; Services &rarr; Library</strong>, enable the 3 core APIs (and any optional Workspace apps you want):</p>
          <div class="api-grid">
            <div class="api-box">
              <h3>Core 3 APIs (Required)</h3>
              <ul>
                <li>Gmail API</li>
                <li>Google Calendar API</li>
                <li>Google Classroom API</li>
              </ul>
            </div>
            <div class="api-box">
              <h3>Optional 6 APIs (Workspace Suite)</h3>
              <ul>
                <li>Google Docs API &amp; Google Sheets API</li>
                <li>Google Slides API &amp; Google Drive API</li>
                <li>Google Tasks API &amp; People API (Contacts)</li>
              </ul>
            </div>
          </div>
        </div>

        <div class="step">
          <div class="step-head">
            <span class="step-title"><span class="step-num">2</span>Configure OAuth Consent Screen &amp; Audience</span>
            <a href="https://console.cloud.google.com/auth/audience" target="_blank" rel="noopener noreferrer">Open OAuth Audience &nearr;</a>
          </div>
          <p>Choose <strong>External</strong> user type, enter an app name (e.g. <code>WorkEnvoy</code>) and your email.</p>
          <div class="callout-highlight">
            <p><strong>Eliminate Google&rsquo;s 7-day weekly re-login for &#8377;0:</strong> Click <strong>&ldquo;Publish App&rdquo;</strong> (leaving it <em>In production, unverified</em>). You do <strong>not</strong> need Google verification for personal or small-group use. On your first login, simply click <strong>Advanced &rarr; Go to WorkEnvoy (unsafe)</strong> once, and Google will issue long-lived refresh tokens without expiring every 7 days (supports up to a <strong>100-user cap</strong>).</p>
          </div>
        </div>

        <div class="step">
          <div class="step-head">
            <span class="step-title"><span class="step-num">3</span>Create OAuth 2.0 Web Client &amp; Copy Redirect URI</span>
            <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener noreferrer">Open Credentials &nearr;</a>
          </div>
          <p>Click <strong>Create Credentials &rarr; OAuth client ID &rarr; Web application</strong> and paste these exact values:</p>
          <p><strong>Authorized JavaScript origin:</strong></p>
          <div class="code-block">${safeBaseUrl}</div>
          <p><strong>Authorized Redirect URI:</strong></p>
          <div class="code-block">${safeGoogleRedirect}</div>
          <p class="check-desc">Optional Zoho Mail Redirect URI (if you later connect Zoho Mail): <code>${safeZohoRedirect}</code></p>
          <p class="check-desc">Optional Microsoft / Outlook Redirect URI (if you later connect Outlook or M365): <code>${safeMicrosoftRedirect}</code></p>
        </div>

        <div class="step">
          <div class="step-head">
            <span class="step-title"><span class="step-num">4</span>Save Secrets to Cloudflare</span>
            <span class="pill">Dashboard or CLI</span>
          </div>
          <p><strong>Option 1 &mdash; Cloudflare Dashboard:</strong> Open <em>Workers &amp; Pages &rarr; orbitdesk-edge &rarr; Settings &rarr; Variables and Secrets</em> and add <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> as encrypted secrets.</p>
          <p><strong>Option 2 &mdash; Wrangler CLI:</strong></p>
          <pre class="code-block">wrangler secret put GOOGLE_CLIENT_ID
wrangler secret put GOOGLE_CLIENT_SECRET</pre>
          <div class="callout-calm">
            <p><strong>Defense-in-depth note:</strong> WorkEnvoy auto-bootstraps a unique AES-256-GCM master key in D1 on first run so 1-click deploys work immediately. Optionally run <code>wrangler secret put ORBITDESK_MASTER_KEY</code> anytime to move the master key into Cloudflare&rsquo;s encrypted secret store.</p>
          </div>
        </div>
      </div>
    </section>

    <section class="card" aria-labelledby="mode-heading">
      <div class="section-head">
        <h2 id="mode-heading">Deployment Mode Guide</h2>
        <span class="pill">Option B vs Option A</span>
      </div>
      <p>WorkEnvoy supports both private single-owner deployments and small shared beta servers on the same Worker codebase.</p>

      <div class="mode-grid">
        <div class="mode-card${!isBeta ? ' mode-card-active' : ''}">
          <div class="mode-head">
            <h3>Option B &mdash; Personal Self-Hosted</h3>
            <span class="pill${!isBeta ? ' pill-ok' : ''}">${!isBeta ? 'Active' : 'Default'}</span>
          </div>
          <p><code>ORBITDESK_MODE = "self_hosted"</code> (default)</p>
          <p>The first person to sign in automatically claims ownership and locks the instance to that Google email forever. Zero extra configuration required.</p>
        </div>

        <div class="mode-card${isBeta ? ' mode-card-active' : ''}">
          <div class="mode-head">
            <h3>Option A &mdash; Shared Beta Server</h3>
            <span class="pill${isBeta ? ' pill-ok' : ''}">${isBeta ? 'Active' : 'Up to 100 users'}</span>
          </div>
          <p><code>ORBITDESK_MODE = "beta_multi_tenant"</code></p>
          <p>Set <code>ORBITDESK_MODE = "beta_multi_tenant"</code> (and keep <code>OWNER_EMAIL</code> set to your email) to let up to 100 friends/users sign in with isolated D1 storage while protecting your <code>GEMINI_API_KEY</code> (other users bring their own free BYOK key).</p>
        </div>
      </div>
    </section>

    <footer>
      <span>WorkEnvoy Edge &middot; Zero-JS Strict-CSP Setup Page</span>
      <nav class="footer-links" aria-label="Setup footer links">
        <a href="/">Home</a>
        <a href="/api/setup/status">Status JSON</a>
        <a href="/privacy">Privacy Policy</a>
        <a href="/terms">Terms of Service</a>
      </nav>
    </footer>
  </main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'content-security-policy': SETUP_HTML_CSP,
    },
  });
}
