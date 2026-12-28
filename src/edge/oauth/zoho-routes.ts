// OrbitDesk OAuth 2.1 Zoho Mail draft-only account linking and callback routes.

import { AppError, type ConnectionView } from '../../shared/contracts.js';
import {
 ZOHO_DEFAULT_OAUTH_SCOPES,
 ZOHO_DEFAULT_REGION,
 ZOHO_REGION_LIST,
 getZohoRegionConfig,
 isValidZohoRegion,
 type ZohoRegion
} from '../../providers/zoho-mail.js';
import { EdgeD1Store } from '../d1-store.js';
import type { EdgeEnv } from '../types.js';
import { buildZohoAuthorizeUrl, exchangeZohoCodeAsync, getZohoAccountsAsync } from '../zoho-async.js';
import {
 LINK_RATE_LIMIT_MAX,
 RATE_LIMIT_WINDOW_MS,
 checkRateLimit,
 csrfCookie,
 normalizedBaseUrl,
 randomToken,
 sha256Hex,
 verifyFormCsrf
} from './crypto.js';
import {
 PENDING_GOOGLE_TTL_MS,
 createEdgeSecretVault,
 escapeHtml,
 htmlResponse,
 parseBodyParams,
 type OAuthHandlerOptions,
 type PendingGoogleRow,
 type TenantRow,
 type ZohoGrantRecord
} from './shared.js';
import { authenticateLinkRequest } from './tokens.js';
import { HAVEN_BASE_CSS, HAVEN_FONTS_HTML, renderSimplePage } from './ui.js';

function parseZohoRegionParam(raw: string | null | undefined, fallback: ZohoRegion = ZOHO_DEFAULT_REGION): ZohoRegion {
 if (!raw) return fallback;
 const cleaned = raw.trim().toLowerCase().replace(/^accounts\./, '').replace(/^mail\./, '');
 if (cleaned === 'com' || cleaned === 'zoho.com' || cleaned === 'global') return 'us';
 if (cleaned === 'zoho.in') return 'in';
 if (cleaned === 'zoho.eu') return 'eu';
 if (cleaned === 'com.au' || cleaned === 'zoho.com.au') return 'au';
 if (cleaned === 'zoho.jp') return 'jp';
 if (cleaned === 'zoho.sa') return 'sa';
 if (cleaned === 'zohocloud.ca') return 'ca';
 return isValidZohoRegion(cleaned) ? cleaned : fallback;
}

function renderZohoSetupGuidancePage(baseUrl: string, status = 200): Response {
 const callbackUrl = `${baseUrl}/oauth/zoho/callback`;
 const scopesText = ZOHO_DEFAULT_OAUTH_SCOPES.join(', ');
 const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Zoho Mail Setup — OrbitDesk</title>
${HAVEN_FONTS_HTML}
<style>${HAVEN_BASE_CSS}</style>
</head>
<body>
  <main class="card">
    <div class="eyebrow-row">
      <span class="brand-label">OrbitDesk</span>
      <span class="badge">Zoho Mail · Setup Required</span>
    </div>
    <h1>Configure Zoho Mail OAuth</h1>
    <p>Zoho Mail integration requires server OAuth credentials before linking a mailbox. OrbitDesk requests read and draft-only access and never sends email through Zoho.</p>
    <div class="summary-box">
      <div class="summary-title">Required Cloudflare Worker secrets</div>
      <ul class="summary-items">
        <li><strong>ZOHO_CLIENT_ID</strong><span class="summary-tag">OAuth Server-based App</span></li>
        <li><strong>ZOHO_CLIENT_SECRET</strong><span class="summary-tag">Encrypted Worker secret</span></li>
      </ul>
    </div>
    <div class="redirect-target">
      <span class="redirect-label">Authorized Redirect URI</span>
      <code class="redirect-host">${escapeHtml(callbackUrl)}</code>
    </div>
    <div class="redirect-target">
      <span class="redirect-label">Requested Least-Privilege Scopes (Draft-Only)</span>
      <code class="redirect-host">${escapeHtml(scopesText)}</code>
    </div>
    <div class="safety">Add these secrets via <code>wrangler secret put ZOHO_CLIENT_ID</code> and <code>wrangler secret put ZOHO_CLIENT_SECRET</code>, then return here to connect your mailbox.</div>
    <div class="actions">
      <a class="deny" href="/?view=accounts" style="flex:1;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;">Back to Accounts</a>
    </div>
  </main>
</body>
</html>`;
 return htmlResponse(html, status);
}

export async function handleZohoLinkGet(request: Request, url: URL, env: EdgeEnv, nowMs: number): Promise<Response> {
 const tenant = await authenticateLinkRequest(request, env, nowMs);
 if (!tenant) {
  return renderSimplePage('Sign in required', 'Sign in to OrbitDesk before connecting Zoho Mail.', 401);
 }
 const baseUrl = normalizedBaseUrl(env);
 if (!env.ZOHO_CLIENT_ID?.trim() || !env.ZOHO_CLIENT_SECRET?.trim()) {
  return renderZohoSetupGuidancePage(baseUrl, 200);
 }

 const selectedRegion = parseZohoRegionParam(url.searchParams.get('region'), 'in');
 const csrfToken = randomToken(24);
 const optionsHtml = ZOHO_REGION_LIST.map(region => {
  const cfg = getZohoRegionConfig(region);
  const selected = cfg.region === selectedRegion ? ' selected' : '';
  return `<option value="${escapeHtml(cfg.region)}"${selected}>${escapeHtml(cfg.label)} — ${escapeHtml(cfg.domain)}</option>`;
 }).join('');

 const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Connect Zoho Mail — OrbitDesk</title>
${HAVEN_FONTS_HTML}
<style>${HAVEN_BASE_CSS}</style>
</head>
<body>
  <main class="card">
    <div class="eyebrow-row">
      <span class="brand-label">OrbitDesk</span>
      <span class="badge">Zoho Mail · Draft-only</span>
    </div>
    <h1>Connect Zoho Mail</h1>
    <p>Confirm adding a Zoho Mail account to <strong>${escapeHtml(tenant.email)}</strong>. Choose your Zoho datacenter region to continue.</p>
    <form method="post" action="/oauth/zoho/link">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
      <div class="summary-box">
        <label class="summary-title" for="zoho-region-select" style="display:block;margin-bottom:8px;">Zoho datacenter region</label>
        <select id="zoho-region-select" name="region" style="width:100%;min-height:42px;padding:8px 12px;border-radius:10px;border:1px solid var(--border-strong);background:var(--surface);color:var(--text);font-family:var(--font-body);font-size:14px;">
          ${optionsHtml}
        </select>
      </div>
      <div class="summary-box">
        <div class="summary-title">Least-privilege permissions requested</div>
        <ul class="summary-items">
          <li><strong>Accounts (read)</strong><span class="summary-tag">ZohoMail.accounts.READ</span></li>
          <li><strong>Messages (read)</strong><span class="summary-tag">ZohoMail.messages.READ</span></li>
          <li><strong>Drafts (create only)</strong><span class="summary-tag">ZohoMail.messages.CREATE</span></li>
        </ul>
      </div>
      <div class="safety"><strong>Read + Draft-Only Boundary:</strong> OrbitDesk saves Zoho drafts with <code>mode: 'draft'</code> and never sends email automatically through Zoho.</div>
      <div class="actions">
        <a class="deny" href="/?view=accounts" style="text-decoration:none;display:inline-flex;align-items:center;justify-content:center;">Cancel</a>
        <button class="approve" type="submit">Continue to Zoho Mail</button>
      </div>
    </form>
  </main>
</body>
</html>`;
 return htmlResponse(html, 200, { 'Set-Cookie': csrfCookie(csrfToken, baseUrl) });
}

export async function handleZohoLinkPost(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
 const tenant = await authenticateLinkRequest(request, env, nowMs);
 if (!tenant) {
  return renderSimplePage('Sign in required', 'Sign in to OrbitDesk before connecting Zoho Mail.', 401);
 }
 const params = await parseBodyParams(request);
 if (!verifyFormCsrf(request, env, params.csrf_token)) {
  return renderSimplePage('Cross-site request blocked', 'Please confirm Zoho Mail linking from OrbitDesk directly.', 403);
 }
 const rateLimit = await checkRateLimit(
  env,
  `oauth:zoho_link:${tenant.tenantId}`,
  LINK_RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  nowMs
 );
 if (!rateLimit.allowed) {
  return renderSimplePage(
   'Too many requests',
   'You have started too many Zoho Mail link attempts recently. Please try again later.',
   429,
   { 'Retry-After': String(rateLimit.retryAfterSeconds) }
  );
 }
 const baseUrl = normalizedBaseUrl(env);
 const clientId = env.ZOHO_CLIENT_ID?.trim();
 const clientSecret = env.ZOHO_CLIENT_SECRET?.trim();
 if (!clientId || !clientSecret) {
  return renderZohoSetupGuidancePage(baseUrl, 503);
 }

 const region = parseZohoRegionParam(params.region, ZOHO_DEFAULT_REGION);
 const zohoState = randomToken(32);
 const stateHash = await sha256Hex(zohoState);
 const expiresAt = nowMs + PENDING_GOOGLE_TTL_MS;
 const createdAt = new Date(nowMs).toISOString();

 await env.DB.prepare(
  'INSERT INTO oauth_pending_google (state_hash, mode, client_id, redirect_uri, scope, code_challenge, code_challenge_method, client_state, resource, pkce_verifier, tenant_id, connection_hint, capabilities_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
 )
  .bind(
   stateHash,
   'zoho_link',
   null,
   null,
   ZOHO_DEFAULT_OAUTH_SCOPES.join(' '),
   null,
   null,
   null,
   null,
   'zoho_oauth2',
   tenant.tenantId,
   region,
   JSON.stringify(['mail.read']),
   expiresAt,
   createdAt
  )
  .run();

 const authUrl = buildZohoAuthorizeUrl({
  region,
  clientId,
  redirectUri: `${baseUrl}/oauth/zoho/callback`,
  state: zohoState,
  scopes: [...ZOHO_DEFAULT_OAUTH_SCOPES]
 });
 return Response.redirect(authUrl, 302);
}

export async function handleZohoCallback(
 url: URL,
 env: EdgeEnv,
 options: OAuthHandlerOptions,
 nowMs: number
): Promise<Response> {
 const state = url.searchParams.get('state') ?? '';
 const code = url.searchParams.get('code') ?? '';
 const upstreamError = url.searchParams.get('error');
 if (!state) {
  return renderSimplePage('Connection cancelled', 'Missing Zoho OAuth state token. Please start a new connection.', 400);
 }
 const stateHash = await sha256Hex(state);
 const pending = await env.DB.prepare(
  'SELECT state_hash, mode, tenant_id, connection_hint, expires_at FROM oauth_pending_google WHERE state_hash = ?'
 )
  .bind(stateHash)
  .first<Pick<PendingGoogleRow, 'state_hash' | 'mode' | 'tenant_id' | 'connection_hint' | 'expires_at'>>();
 if (!pending || pending.mode !== 'zoho_link' || !pending.tenant_id) {
  return renderSimplePage('Invalid or expired state', 'This Zoho connection request was already used or does not exist.', 400);
 }
 const deleted = await env.DB.prepare('DELETE FROM oauth_pending_google WHERE state_hash = ?').bind(stateHash).run();
 if ((deleted.meta?.changes ?? 0) === 0) {
  return renderSimplePage('Invalid or expired state', 'This Zoho connection request was already used or does not exist.', 400);
 }
 if (pending.expires_at <= nowMs) {
  return renderSimplePage('Connection expired', 'Please start a new Zoho Mail connection request.', 400);
 }
 if (upstreamError) {
  return renderSimplePage('Access not granted', 'Zoho Mail authorization was cancelled. No account was changed.', 403);
 }
 if (!code) {
  return renderSimplePage('Missing code', 'Zoho did not return an authorization code.', 400);
 }

 const clientId = env.ZOHO_CLIENT_ID?.trim();
 const clientSecret = env.ZOHO_CLIENT_SECRET?.trim();
 const baseUrl = normalizedBaseUrl(env);
 if (!clientId || !clientSecret) {
  return renderZohoSetupGuidancePage(baseUrl, 503);
 }

 // Use ONLY the region persisted server-side during POST /oauth/zoho/link (never trust query accounts-server).
 const region = parseZohoRegionParam(pending.connection_hint, ZOHO_DEFAULT_REGION);
 let tokens;
 let accounts;
 try {
  tokens = await exchangeZohoCodeAsync({
   region,
   clientId,
   clientSecret,
   code,
   redirectUri: `${baseUrl}/oauth/zoho/callback`,
   fetchImpl: options.fetchImpl
  });
  accounts = await getZohoAccountsAsync({
   region,
   accessToken: tokens.accessToken,
   fetchImpl: options.fetchImpl
  });
 } catch (err) {
  const codeLabel = err instanceof AppError ? err.code : 'ZOHO_EXCHANGE_ERROR';
  console.warn(`oauth zoho callback failed code=${codeLabel} region=${region}`);
  return renderSimplePage('Zoho Mail connection failed', `Could not verify your Zoho Mail account (${codeLabel}). Please try again.`, 502);
 }

 const account = accounts.find(a => a.enabled) ?? accounts[0];
 if (!account) {
  return renderSimplePage('No Zoho mailbox found', 'Zoho returned no active mail accounts for this login.', 502);
 }

 const ownerTenant = await env.DB.prepare(
  'SELECT tenant_id, email FROM tenants WHERE tenant_id = ?'
 )
  .bind(pending.tenant_id)
  .first<Pick<TenantRow, 'tenant_id' | 'email'>>();
 if (!ownerTenant) {
  return renderSimplePage('Tenant not found', 'Your OrbitDesk session expired before linking finished. Please sign in and retry.', 400);
 }

 const iso = new Date(nowMs).toISOString();
 const tenantId = ownerTenant.tenant_id;
 const connectionId = 'z_' + (await sha256Hex(`zoho:${region}:${account.accountId}`)).slice(0, 16);
 const vault = createEdgeSecretVault(env, tenantId, { now: () => nowMs, iso: () => iso });
 const priorGrant = await vault.getJson<ZohoGrantRecord>(`grant:${connectionId}`);
 const email = account.primaryEmailAddress.trim().toLowerCase();
 const regionCfg = getZohoRegionConfig(region);
 const grantRecord: ZohoGrantRecord = {
  connectionId,
  provider: 'zoho',
  region,
  accountId: account.accountId,
  email,
  displayName: account.displayName || email,
  accessToken: tokens.accessToken,
  refreshToken: tokens.refreshToken ?? priorGrant?.refreshToken,
  expiresAt: nowMs + tokens.expiresIn * 1000,
  scopes: tokens.scopes.length ? tokens.scopes : [...ZOHO_DEFAULT_OAUTH_SCOPES],
  capabilities: ['mail.read'],
  updatedAt: iso
 };
 await vault.setJson(`grant:${connectionId}`, grantRecord);

 const store = await EdgeD1Store.load(env.DB, tenantId, { now: () => nowMs, iso: () => iso });
 const existingConn = store.get<ConnectionView>('edge_connections', connectionId);
 const connectionView: ConnectionView = {
  id: connectionId,
  email,
  label: `${account.displayName || email} (${regionCfg.domain} · Draft-only)`,
  provider: 'zoho',
  status: 'active',
  capabilities: ['mail.read'],
  paused: false,
  backgroundReady: Boolean(grantRecord.refreshToken),
  backgroundCapabilities: grantRecord.refreshToken ? ['mail.read'] : [],
  ...(existingConn?.data.lastSync ? { lastSync: existingConn.data.lastSync } : {})
 };
 store.put('edge_connections', connectionId, connectionView, existingConn?.version ?? null);
 await store.flush();

 return new Response(null, {
  status: 302,
  headers: { Location: '/?view=accounts&linked=1&provider=zoho' }
 });
}
