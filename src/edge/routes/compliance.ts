import { AppError } from '../../shared/contracts.js';
import type { D1Database } from '../types.js';

const TENANT_ID_RE = /^[-A-Za-z0-9_:.]{1,128}$/;
const ANDROID_PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const SHA256_FINGERPRINT_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const DEFAULT_DELETE_BATCH_LIMIT = 500;
const MAX_DELETE_ITERATIONS = 50;

export const TENANT_DATA_TABLES = [
  'records',
  'tenant_secrets',
  'oauth_auth_codes',
  'oauth_tokens',
  'oauth_pending_google',
  'mcp_sessions',
  'tenants',
] as const;

export type TenantDataTable = (typeof TENANT_DATA_TABLES)[number];

export interface DeleteTenantDataResult {
  deletedRows: Record<TenantDataTable, number>;
  total: number;
}

export interface AssetLinkStatement {
  relation: ['delegate_permission/common.handle_all_urls'];
  target: {
    namespace: 'android_app';
    package_name: string;
    sha256_cert_fingerprints: string[];
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeDisplayBaseUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'this WorkEnvoy instance';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return 'this WorkEnvoy instance';
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return 'this WorkEnvoy instance';
  }
}

const HAVEN_LEGAL_FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500&family=JetBrains+Mono:wght@400;500&family=Plus+Jakarta+Sans:wght@500;600;700&display=swap" rel="stylesheet" />`;

const HAVEN_LEGAL_CSS = `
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
    --accent-soft: #E0F2EF;
    --accent-fg: #145952;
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
      --accent-soft: #193533;
      --accent-fg: #87D4CA;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: var(--font-body);
    background: var(--bg);
    color: var(--text);
    line-height: 1.6;
    padding: 32px 20px 56px;
    -webkit-font-smoothing: antialiased;
  }
  .container {
    max-width: 760px;
    margin: 0 auto;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 32px;
  }
  .eyebrow-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 16px;
  }
  .brand {
    font-family: var(--font-display);
    font-weight: 600;
    font-size: 14px;
    color: var(--text);
    text-decoration: none;
  }
  .badge {
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 500;
    color: var(--accent-fg);
    background: var(--accent-soft);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 3px 10px;
  }
  h1 {
    font-family: var(--font-display);
    font-size: 28px;
    font-weight: 600;
    line-height: 1.2;
    letter-spacing: -0.025em;
    margin: 0 0 8px;
  }
  .meta {
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--muted);
    margin: 0 0 24px;
  }
  h2 {
    font-family: var(--font-display);
    font-size: 17px;
    font-weight: 600;
    margin: 26px 0 8px;
    color: var(--text);
  }
  p, li {
    font-size: 14px;
    color: var(--muted);
    margin: 0 0 10px;
  }
  ul {
    margin: 0 0 12px;
    padding-left: 20px;
  }
  .callout {
    background: var(--surface-low);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
    margin: 18px 0;
  }
  .callout strong { color: var(--text); }
  code {
    font-family: var(--font-mono);
    font-size: 12px;
    background: var(--surface-low);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 1px 6px;
    color: var(--text);
    word-break: break-all;
  }
  a {
    color: var(--primary);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  a:hover { color: var(--primary-hover); }
  footer {
    margin-top: 32px;
    padding-top: 18px;
    border-top: 1px solid var(--border);
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
    font-size: 13px;
    color: var(--muted);
  }
  @media (max-width: 600px) {
    body { padding: 16px 12px 36px; }
    .container { padding: 20px; }
    h1 { font-size: 24px; }
  }
`;

export function renderPrivacyPolicyHtml(baseUrl: string): string {
  const safeBase = escapeHtml(normalizeDisplayBaseUrl(baseUrl));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Privacy Policy — WorkEnvoy</title>
${HAVEN_LEGAL_FONTS}
<style>${HAVEN_LEGAL_CSS}</style>
</head>
<body>
  <main class="container">
    <div class="eyebrow-row">
      <a class="brand" href="/">WorkEnvoy</a>
      <span class="badge">Privacy Policy</span>
    </div>
    <h1>Privacy Policy</h1>
    <p class="meta">Effective date: December 2026 · Instance: <code>${safeBase}</code></p>

    <div class="callout">
      <p><strong>Plain-language summary:</strong> WorkEnvoy is a self-hosted, tenant-isolated workspace assistant. Your email, calendar, Classroom, and Zoho data are stored solely in your configured database for your account, never sold, and never used for advertising.</p>
    </div>

    <h2>1. Self-Hosted Storage &amp; Tenant Isolation</h2>
    <p>All workspace records (tasks, drafts, conversation history, settings, routines, and optional Web Push device registrations) are scoped by your unique <code>tenant_id</code> inside the configured Cloudflare D1 / SQLite database on <code>${safeBase}</code>. OAuth authorization codes, access tokens, refresh tokens, session cookies, and OAuth state values are stored strictly as SHA-256 hashes—never in plaintext.</p>

    <h2>2. Encrypted AES-256-GCM BYOK Vault</h2>
    <p>Provider OAuth tokens and Bring-Your-Own-Key (BYOK) AI API keys are encrypted at rest in <code>tenant_secrets</code> using per-tenant AES-256-GCM encryption with Additional Authenticated Data (AAD) binding each ciphertext to its tenant and key identifier. Your AI keys are only decrypted in memory for requests you initiate or scheduled routines you enable, and are redacted from logs, compacted context, and error responses.</p>

    <h2>3. Google API Limited Use &amp; Read-Only Guarantees</h2>
    <p>WorkEnvoy&rsquo;s use and transfer of information received from Google APIs adheres to the <strong>Google API Services User Data Policy</strong>, including the Limited Use requirements:</p>
    <ul>
      <li><strong>Google Classroom:</strong> Strictly read-only. WorkEnvoy never submits, modifies, or deletes coursework or grades.</li>
      <li><strong>Google Drive, Contacts &amp; Slides:</strong> Strictly read-only metadata/text lookup when enabled by you.</li>
      <li><strong>Gmail:</strong> Reads messages/attachments you request to sync or inspect. Outbound replies are created as drafts and are only sent after your explicit human confirmation with canonical recipient, subject, and body-hash verification.</li>
      <li><strong>Google Calendar:</strong> Writes occur only on calendars explicitly marked <code>writable=true</code> and only after approval (or explicit routine opt-in).</li>
      <li><strong>No AI Training or Ads:</strong> Google user data is never sold, shared with advertisers, or used to train generalized foundation models.</li>
    </ul>

    <h2>4. Zoho Mail Draft-Only Access</h2>
    <p>When you optionally connect a Zoho Mail account, WorkEnvoy accesses only the data-center region you selected and stores its encrypted tokens in your tenant vault. Zoho Mail integration is strictly read and draft-only (<code>mode: 'draft'</code>): WorkEnvoy cannot autonomously send email through Zoho Mail.</p>

    <h2>5. AI Providers &amp; Prompt-Injection Defenses</h2>
    <p>If you enable AI features with explicit consent, only the context required for your prompt is sent to your chosen BYOK AI provider under your own API key and billing tier. External email, attachment, Classroom, and calendar text is isolated as untrusted data and cannot authorize outbound sends or write actions without human approval.</p>

    <h2>6. Retention &amp; Data Deletion</h2>
    <p>You may disconnect any linked Google or Zoho account at any time inside <strong>Accounts</strong> (which revokes provider tokens where supported and deletes stored grants). Full tenant deletion removes all rows associated with your account across <code>records</code>, <code>tenant_secrets</code>, <code>oauth_auth_codes</code>, <code>oauth_tokens</code>, <code>oauth_pending_google</code>, <code>mcp_sessions</code>, and <code>tenants</code>. Expired OAuth codes, revoked tokens, pending OAuth states, and stale MCP sessions are pruned automatically.</p>

    <h2>7. Contact</h2>
    <p>For privacy requests, self-hosted data exports, or full tenant deletion on <code>${safeBase}</code>, contact the operator of this WorkEnvoy deployment or use the account controls inside Settings.</p>

    <footer>
      <a href="/">Back to WorkEnvoy</a>
      <a href="/terms">Terms of Service</a>
    </footer>
  </main>
</body>
</html>`;
}

export function renderTermsOfServiceHtml(baseUrl: string): string {
  const safeBase = escapeHtml(normalizeDisplayBaseUrl(baseUrl));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Terms of Service — WorkEnvoy</title>
${HAVEN_LEGAL_FONTS}
<style>${HAVEN_LEGAL_CSS}</style>
</head>
<body>
  <main class="container">
    <div class="eyebrow-row">
      <a class="brand" href="/">WorkEnvoy</a>
      <span class="badge">Terms of Service</span>
    </div>
    <h1>Terms of Service</h1>
    <p class="meta">Effective date: December 2026 · Instance: <code>${safeBase}</code></p>

    <div class="callout">
      <p><strong>Key principle:</strong> You remain in control of every outbound email, calendar change, and Workspace write. WorkEnvoy drafts and proposes; you review and confirm.</p>
    </div>

    <h2>1. Acceptance &amp; Service Description</h2>
    <p>By signing in to or operating WorkEnvoy on <code>${safeBase}</code>, you agree to these Terms of Service. WorkEnvoy provides a personal workspace assistant connecting authorized Google Workspace accounts, optional Zoho Mail (draft-only), encrypted BYOK AI models, and OAuth 2.1 Remote MCP tools.</p>

    <h2>2. Accounts, Authorization &amp; Security</h2>
    <ul>
      <li>You are responsible for maintaining control over your Google/Zoho credentials, connected MCP clients, and browser/mobile sessions.</li>
      <li>You may only connect accounts you are authorized to access and must comply with your organization&rsquo;s or school&rsquo;s Workspace policies.</li>
      <li>You agree not to attempt to bypass tenant isolation, rate limits, CSRF protections, or confirmation gates.</li>
    </ul>

    <h2>3. Human-in-the-Loop &amp; Read-Only Limits</h2>
    <p>WorkEnvoy enforces strict operational guardrails: Google Classroom, Drive, Contacts, and Slides are read-only; Zoho Mail is read and draft-only; Gmail sending and interactive external writes require explicit human confirmation. You are responsible for reviewing drafted messages, extracted deadlines, and proposed calendar events before confirming execution.</p>

    <h2>4. BYOK AI Usage &amp; Billing</h2>
    <p>When using Bring-Your-Own-Key (BYOK) AI providers, all API usage, quotas, and charges are governed by your direct agreement with each provider. WorkEnvoy provides optional local spend-cap controls on a best-effort basis; provider billing consoles remain the authoritative record of cost.</p>

    <h2>5. Acceptable Use</h2>
    <p>You may not use WorkEnvoy for unlawful activity, spam, automated harassment, credential harvesting, or unauthorized access to third-party systems or data.</p>

    <h2>6. Disclaimers &amp; Limitation of Liability</h2>
    <p>WorkEnvoy is provided &ldquo;as is&rdquo; without warranties of uninterrupted availability, completeness, or fitness for a particular purpose. AI-generated summaries, deadlines, and drafts may contain errors and must be independently verified. To the maximum extent permitted by law, the deployment operator is not liable for indirect, incidental, or consequential damages arising from use of the service.</p>

    <h2>7. Termination &amp; Data Deletion</h2>
    <p>You may stop using WorkEnvoy and revoke access at any time via <strong>Accounts</strong>, your Google/Zoho security settings, or by requesting full deletion of your tenant record and associated encrypted data.</p>

    <footer>
      <a href="/">Back to WorkEnvoy</a>
      <a href="/privacy">Privacy Policy</a>
    </footer>
  </main>
</body>
</html>`;
}

export function buildAssetLinksJson(
  packageName: string,
  sha256Fingerprints: string[]
): AssetLinkStatement[] {
  const pkg = String(packageName ?? '').trim();
  if (!ANDROID_PACKAGE_RE.test(pkg)) {
    throw new AppError('INVALID_INPUT', 'Android packageName must be a valid reverse-DNS identifier');
  }
  if (!Array.isArray(sha256Fingerprints)) {
    throw new AppError('INVALID_INPUT', 'sha256Fingerprints must be an array');
  }

  const normalized = new Set<string>();
  for (const raw of sha256Fingerprints) {
    if (typeof raw !== 'string') {
      throw new AppError('INVALID_INPUT', 'Each SHA-256 fingerprint must be a string');
    }
    const clean = raw.trim().toUpperCase();
    if (!clean) continue;
    if (!SHA256_FINGERPRINT_RE.test(clean)) {
      throw new AppError(
        'INVALID_INPUT',
        'Each SHA-256 fingerprint must be 32 colon-separated hex byte pairs'
      );
    }
    normalized.add(clean);
  }

  if (normalized.size === 0) {
    return [];
  }

  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: pkg,
        sha256_cert_fingerprints: [...normalized],
      },
    },
  ];
}

export function buildOfflineSafeServiceWorker(cacheVersion = 'orbitdesk-shell-v5'): string {
  const safeVersion =
    typeof cacheVersion === 'string' && /^[-A-Za-z0-9._]{1,80}$/.test(cacheVersion.trim())
      ? cacheVersion.trim()
      : 'orbitdesk-shell-v5';
  const precacheList = ['/', '/boot.js', '/icon.svg', '/manifest.webmanifest'];
  return [
    `const CACHE=${JSON.stringify(safeVersion)};`,
    `const SHELL_PATHS=new Set(${JSON.stringify(precacheList)});`,
    `const PRECACHE_URLS=${JSON.stringify(precacheList)};`,
    'function isBypassPath(p){return p.startsWith("/api/")||p==="/api"||p.startsWith("/oauth/")||p==="/oauth"||p==="/mcp"||p.startsWith("/mcp/");}',
    'function safeTargetUrl(raw){if(typeof raw==="string"&&raw.startsWith("/")&&!raw.startsWith("//"))return raw;return "/";}',
    'self.addEventListener("install",e=>{',
    '  e.waitUntil(caches.open(CACHE).then(c=>Promise.all(PRECACHE_URLS.map(u=>fetch(u,{credentials:"same-origin"}).then(r=>{if(r&&r.ok)return c.put(u,r.clone());}).catch(()=>undefined)))).then(()=>self.skipWaiting()));',
    '});',
    'self.addEventListener("activate",e=>{',
    '  e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));',
    '});',
    'self.addEventListener("fetch",e=>{',
    '  const req=e.request;',
    '  if(!req||req.method!=="GET")return;',
    '  let u;',
    '  try{u=new URL(req.url);}catch{return;}',
    '  if(u.origin!==self.location.origin)return;',
    '  if(isBypassPath(u.pathname))return;',
    '  const isNav=req.mode==="navigate";',
    '  if(!isNav&&!SHELL_PATHS.has(u.pathname))return;',
    '  e.respondWith(fetch(req).then(r=>{',
    '    const cc=(r.headers.get("cache-control")||"").toLowerCase();',
    '    if(r.ok&&SHELL_PATHS.has(u.pathname)&&(!cc.includes("no-store")||u.pathname==="/")){',
    '      const copy=r.clone();',
    '      caches.open(CACHE).then(cs=>cs.put(isNav?"/":u.pathname,copy)).catch(()=>{});',
    '    }',
    '    return r;',
    '  }).catch(()=>caches.match(isNav?"/":u.pathname).then(hit=>{',
    '    if(hit)return hit;',
    '    if(isNav)return new Response("WorkEnvoy is offline. Reconnect to load your workspace.",{status:503,headers:{"content-type":"text/plain; charset=utf-8"}});',
    '    return new Response("",{status:503,statusText:"Offline"});',
    '  })));',
    '});',
    'self.addEventListener("push",e=>{',
    '  let data={title:"WorkEnvoy",body:"You have a new workspace update.",url:"/",tag:"orbitdesk-alert"};',
    '  try{if(e.data){const parsed=e.data.json();if(parsed&&typeof parsed==="object"){if(typeof parsed.title==="string"&&parsed.title.trim())data.title=parsed.title.trim().slice(0,120);if(typeof parsed.body==="string")data.body=parsed.body.trim().slice(0,400);data.url=safeTargetUrl(parsed.url);if(typeof parsed.tag==="string"&&parsed.tag.trim())data.tag=parsed.tag.trim().slice(0,80);}}}catch{try{if(e.data){const txt=e.data.text();if(txt)data.body=String(txt).slice(0,400);}}catch{}}',
    '  if(self.registration&&typeof self.registration.showNotification==="function"){',
    '    e.waitUntil(self.registration.showNotification(data.title,{body:data.body,icon:"/icon.svg",badge:"/icon.svg",tag:data.tag,data:{url:data.url}}));',
    '  }',
    '});',
    'self.addEventListener("notificationclick",e=>{',
    '  if(e.notification&&typeof e.notification.close==="function")e.notification.close();',
    '  const targetPath=safeTargetUrl(e.notification&&e.notification.data&&e.notification.data.url);',
    '  const targetUrl=new URL(targetPath,self.location.origin).href;',
    '  e.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(list=>{',
    '    for(const client of list){if(client&&typeof client.focus==="function"){if(typeof client.navigate==="function"&&client.url!==targetUrl)client.navigate(targetUrl).catch(()=>{});return client.focus();}}',
    '    if(typeof self.clients.openWindow==="function")return self.clients.openWindow(targetUrl);',
    '    return undefined;',
    '  }));',
    '});',
  ].join('\n');
}

function readChanges(result: { meta?: { changes?: number } } | undefined): number {
  const changes = result?.meta?.changes;
  return typeof changes === 'number' && Number.isFinite(changes) && changes > 0
    ? Math.floor(changes)
    : 0;
}

/**
 * Deletes all tenant-owned rows across all 7 D1 tenant tables using bounded, batched
 * SQL statements. Safe for both small and large tenants.
 */
export async function deleteTenantData(
  db: D1Database,
  tenantId: string
): Promise<DeleteTenantDataResult> {
  if (typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) {
    throw new AppError('INVALID_TENANT', 'Invalid tenant identifier');
  }

  const deletedRows: Record<TenantDataTable, number> = {
    records: 0,
    tenant_secrets: 0,
    oauth_auth_codes: 0,
    oauth_tokens: 0,
    oauth_pending_google: 0,
    mcp_sessions: 0,
    tenants: 0,
  };

  const pendingTables = new Set<TenantDataTable>([
    'records',
    'tenant_secrets',
    'oauth_auth_codes',
    'oauth_tokens',
    'oauth_pending_google',
    'mcp_sessions',
  ]);

  for (let i = 0; i < MAX_DELETE_ITERATIONS && pendingTables.size > 0; i++) {
    const batchTables = [...pendingTables];
    const statements = batchTables.map(table =>
      db
        .prepare(
          `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE tenant_id = ? LIMIT ?)`
        )
        .bind(tenantId, DEFAULT_DELETE_BATCH_LIMIT)
    );
    const results = await db.batch(statements);
    for (let idx = 0; idx < batchTables.length; idx++) {
      const table = batchTables[idx];
      const count = readChanges(results[idx]);
      deletedRows[table] += count;
      if (count < DEFAULT_DELETE_BATCH_LIMIT) {
        pendingTables.delete(table);
      }
    }
  }

  // Delete the tenant row itself last so foreign references (logical) are already gone.
  const tenantRes = await db.batch([
    db.prepare('DELETE FROM tenants WHERE tenant_id = ?').bind(tenantId),
  ]);
  deletedRows.tenants = readChanges(tenantRes[0]);

  const total = TENANT_DATA_TABLES.reduce((sum, table) => sum + deletedRows[table], 0);
  return { deletedRows, total };
}
