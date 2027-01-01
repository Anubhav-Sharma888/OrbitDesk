// WorkEnvoy OAuth 2.1 Microsoft / Outlook & Microsoft 365 linking and callback routes.
// Supports both personal Outlook/Hotmail accounts and institutional M365 accounts
// (e.g. university Entra ID tenants that may require admin consent).

import { AppError, type Capability, type ConnectionView } from '../../shared/contracts.js';
import { EdgeD1Store } from '../d1-store.js';
import {
  MICROSOFT_CALENDAR_WRITE_SCOPE,
  MICROSOFT_DEFAULT_SCOPES,
  MICROSOFT_DEFAULT_TENANT,
  MICROSOFT_SEND_SCOPE,
  MICROSOFT_TENANT_OPTIONS,
  buildMicrosoftAuthorizeUrl,
  exchangeMicrosoftCodeAsync,
  getMicrosoftProfileAsync,
  normalizeMicrosoftTenant,
} from '../microsoft-async.js';
import type { EdgeEnv } from '../types.js';
import {
  LINK_RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  checkRateLimit,
  computeS256Challenge,
  csrfCookie,
  normalizedBaseUrl,
  randomToken,
  sha256Hex,
  verifyFormCsrf,
} from './crypto.js';
import {
  PENDING_GOOGLE_TTL_MS,
  createEdgeSecretVault,
  escapeHtml,
  htmlResponse,
  parseBodyParams,
  type MicrosoftGrantRecord,
  type OAuthHandlerOptions,
  type PendingGoogleRow,
  type TenantRow,
} from './shared.js';
import { authenticateLinkRequest } from './tokens.js';
import { HAVEN_BASE_CSS, HAVEN_FONTS_HTML, renderSimplePage } from './ui.js';

function renderMicrosoftSetupGuidancePage(baseUrl: string, status = 200): Response {
  const callbackUrl = `${baseUrl}/oauth/microsoft/callback`;
  const scopesText = [...MICROSOFT_DEFAULT_SCOPES, MICROSOFT_SEND_SCOPE].join(' ');
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Setup Microsoft / Outlook · WorkEnvoy</title>
  ${HAVEN_FONTS_HTML}
  <style>${HAVEN_BASE_CSS}</style>
</head>
<body>
  <main class="card">
    <div class="brand-row">
      <div class="mark">M</div>
      <span class="badge">Microsoft / Outlook · Graph OAuth 2.0</span>
    </div>
    <h1>Configure Microsoft Entra ID</h1>
    <p>To connect personal Outlook or university/work Microsoft 365 accounts, register a free App in <strong>Microsoft Entra ID (Azure)</strong> and save its credentials as Worker secrets.</p>
    <div class="redirect-target">
      <span class="redirect-label">Authorized Redirect URI (Web)</span>
      <code class="redirect-host">${escapeHtml(callbackUrl)}</code>
    </div>
    <div class="redirect-target">
      <span class="redirect-label">Supported Account Types</span>
      <code class="redirect-host">Accounts in any organizational directory and personal Microsoft accounts</code>
    </div>
    <div class="redirect-target">
      <span class="redirect-label">Requested Least-Privilege Graph Permissions</span>
      <code class="redirect-host">${escapeHtml(scopesText)}</code>
    </div>
    <div class="safety">Run <code>wrangler secret put MICROSOFT_CLIENT_ID</code> and <code>wrangler secret put MICROSOFT_CLIENT_SECRET</code>, then return here. For university M365 accounts (e.g. <code>@op.iitg.ac.in</code>), IT admin consent may be required on your first login.</div>
    <div class="actions">
      <a class="btn primary" href="/?view=accounts">Back to Accounts</a>
    </div>
  </main>
</body>
</html>`;
  return htmlResponse(html, status);
}

export async function handleMicrosoftLinkGet(
  request: Request,
  url: URL,
  env: EdgeEnv,
  nowMs: number
): Promise<Response> {
  const tenant = await authenticateLinkRequest(request, env, nowMs);
  if (!tenant) {
    return renderSimplePage('Sign in required', 'Sign in to WorkEnvoy before connecting Outlook.', 401);
  }
  const baseUrl = normalizedBaseUrl(env);
  if (!env.MICROSOFT_CLIENT_ID?.trim() || !env.MICROSOFT_CLIENT_SECRET?.trim()) {
    return renderMicrosoftSetupGuidancePage(baseUrl, 200);
  }

  const defaultTenant = normalizeMicrosoftTenant(env.MICROSOFT_TENANT_ID, MICROSOFT_DEFAULT_TENANT);
  const selectedTenant = normalizeMicrosoftTenant(url.searchParams.get('tenant'), defaultTenant);
  const emailHint = (url.searchParams.get('hint') ?? '').trim().slice(0, 200);
  const csrfToken = randomToken(24);
  const optionsHtml = MICROSOFT_TENANT_OPTIONS.map(opt => {
    const selected = opt.value === selectedTenant ? ' selected' : '';
    return `<option value="${escapeHtml(opt.value)}"${selected}>${escapeHtml(opt.label)}</option>`;
  }).join('');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Connect Outlook · WorkEnvoy</title>
  ${HAVEN_FONTS_HTML}
  <style>${HAVEN_BASE_CSS}</style>
</head>
<body>
  <main class="card">
    <div class="brand-row">
      <div class="mark">M</div>
      <span class="badge">Microsoft / Outlook · OAuth 2.0 + PKCE</span>
    </div>
    <h1>Connect Outlook / Microsoft 365</h1>
    <p>Link an Outlook or university/work Microsoft 365 mailbox to <strong>${escapeHtml(tenant.email)}</strong>. Emails are never sent without your explicit confirmation.</p>
    <form method="post" action="/oauth/microsoft/link">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
      <div class="summary-box">
        <label class="summary-title" for="ms-tenant-select" style="display:block;margin-bottom:8px;">Account type</label>
        <select id="ms-tenant-select" name="tenant" style="width:100%;min-height:42px;padding:8px 12px;border-radius:10px;border:1px solid var(--border-strong);background:var(--surface);color:var(--text);font-family:var(--font-body);font-size:14px;">
          ${optionsHtml}
        </select>
        <label class="summary-title" for="ms-hint-input" style="display:block;margin:12px 0 6px;">Email hint (optional)</label>
        <input id="ms-hint-input" type="email" name="hint" value="${escapeHtml(emailHint)}" placeholder="you@outlook.com or name@op.iitg.ac.in" style="width:100%;min-height:42px;padding:8px 12px;border-radius:10px;border:1px solid var(--border-strong);background:var(--surface);color:var(--text);font-family:var(--font-body);font-size:14px;" />
        <label style="display:flex;align-items:center;gap:8px;margin-top:12px;font-size:13px;">
          <input type="checkbox" name="allow_send" value="1" checked />
          Allow approved email replies (<code>Mail.Send</code> — always requires human confirmation)
        </label>
        <label style="display:flex;align-items:center;gap:8px;margin-top:8px;font-size:13px;">
          <input type="checkbox" name="allow_cal_write" value="1" />
          Allow calendar writes (<code>Calendars.ReadWrite</code> — optional)
        </label>
      </div>
      <div class="safety">Personal Outlook accounts connect immediately. University/work Microsoft 365 accounts may display "Need admin approval" if your institute restricts third-party apps.</div>
      <div class="actions">
        <button class="btn primary" type="submit">Continue to Microsoft</button>
        <a class="btn" href="/?view=accounts">Cancel</a>
      </div>
    </form>
  </main>
</body>
</html>`;
  return htmlResponse(html, 200, { 'Set-Cookie': csrfCookie(csrfToken, baseUrl) });
}

export async function handleMicrosoftLinkPost(
  request: Request,
  env: EdgeEnv,
  nowMs: number
): Promise<Response> {
  const tenant = await authenticateLinkRequest(request, env, nowMs);
  if (!tenant) {
    return renderSimplePage('Sign in required', 'Sign in to WorkEnvoy before connecting Outlook.', 401);
  }
  const params = await parseBodyParams(request);
  if (!verifyFormCsrf(request, env, params.csrf_token)) {
    return renderSimplePage(
      'Cross-site request blocked',
      'Please confirm Outlook linking from WorkEnvoy directly.',
      403
    );
  }
  const rateLimit = await checkRateLimit(
    env,
    `oauth:microsoft_link:${tenant.tenantId}`,
    LINK_RATE_LIMIT_MAX,
    RATE_LIMIT_WINDOW_MS,
    nowMs
  );
  if (!rateLimit.allowed) {
    return renderSimplePage(
      'Too many requests',
      'You have started too many Microsoft connection attempts recently. Please try again later.',
      429,
      { 'Retry-After': String(rateLimit.retryAfterSeconds) }
    );
  }
  const baseUrl = normalizedBaseUrl(env);
  const clientId = env.MICROSOFT_CLIENT_ID?.trim();
  const clientSecret = env.MICROSOFT_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return renderMicrosoftSetupGuidancePage(baseUrl, 503);
  }

  const defaultTenant = normalizeMicrosoftTenant(env.MICROSOFT_TENANT_ID, MICROSOFT_DEFAULT_TENANT);
  const tenantAuthority = normalizeMicrosoftTenant(params.tenant, defaultTenant);
  const allowSend = params.allow_send === '1';
  const allowCalWrite = params.allow_cal_write === '1';
  const scopes = [
    ...MICROSOFT_DEFAULT_SCOPES,
    ...(allowSend ? [MICROSOFT_SEND_SCOPE] : []),
    ...(allowCalWrite ? [MICROSOFT_CALENDAR_WRITE_SCOPE] : []),
  ];
  const capabilities: Capability[] = [
    'mail.read',
    ...(allowSend ? (['mail.send'] as Capability[]) : []),
    'calendar.list',
    'calendar.read',
    ...(allowCalWrite ? (['calendar.write'] as Capability[]) : []),
  ];

  const state = randomToken(32);
  const stateHash = await sha256Hex(state);
  const pkceVerifier = randomToken(32);
  const codeChallenge = await computeS256Challenge(pkceVerifier);
  const expiresAt = nowMs + PENDING_GOOGLE_TTL_MS;
  const createdAt = new Date(nowMs).toISOString();

  await env.DB.prepare(
    'INSERT INTO oauth_pending_google (state_hash, mode, client_id, redirect_uri, scope, code_challenge, code_challenge_method, client_state, resource, pkce_verifier, tenant_id, connection_hint, capabilities_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      stateHash,
      'microsoft_link',
      null,
      null,
      scopes.join(' '),
      null,
      null,
      null,
      null,
      pkceVerifier,
      tenant.tenantId,
      tenantAuthority,
      JSON.stringify(capabilities),
      expiresAt,
      createdAt
    )
    .run();

  const authUrl = buildMicrosoftAuthorizeUrl({
    tenant: tenantAuthority,
    clientId,
    redirectUri: `${baseUrl}/oauth/microsoft/callback`,
    state,
    codeChallenge,
    scopes,
    loginHint: params.hint,
  });
  return new Response(null, { status: 302, headers: { Location: authUrl } });
}

export async function handleMicrosoftCallback(
  url: URL,
  env: EdgeEnv,
  options: OAuthHandlerOptions,
  nowMs: number
): Promise<Response> {
  const state = url.searchParams.get('state') ?? '';
  const code = url.searchParams.get('code') ?? '';
  const upstreamError = url.searchParams.get('error');
  const upstreamDesc = url.searchParams.get('error_description') ?? '';
  if (!state) {
    return renderSimplePage('Connection cancelled', 'Missing Microsoft OAuth state token. Please start a new connection.', 400);
  }
  const stateHash = await sha256Hex(state);
  const pending = await env.DB.prepare(
    'SELECT state_hash, mode, tenant_id, connection_hint, pkce_verifier, capabilities_json, scope, expires_at FROM oauth_pending_google WHERE state_hash = ?'
  )
    .bind(stateHash)
    .first<Pick<PendingGoogleRow, 'state_hash' | 'mode' | 'tenant_id' | 'connection_hint' | 'pkce_verifier' | 'capabilities_json' | 'scope' | 'expires_at'>>();
  if (!pending || pending.mode !== 'microsoft_link' || !pending.tenant_id) {
    return renderSimplePage('Invalid or expired state', 'This Microsoft connection request was already used or does not exist.', 400);
  }
  const deleted = await env.DB.prepare('DELETE FROM oauth_pending_google WHERE state_hash = ?').bind(stateHash).run();
  if ((deleted.meta?.changes ?? 0) === 0) {
    return renderSimplePage('Invalid or expired state', 'This Microsoft connection request was already used or does not exist.', 400);
  }
  if (pending.expires_at <= nowMs) {
    return renderSimplePage('Connection expired', 'Please start a new Microsoft / Outlook connection request.', 400);
  }
  if (upstreamError) {
    const needsAdmin = /consent_required|AADSTS65001|admin/i.test(`${upstreamError} ${upstreamDesc}`);
    return renderSimplePage(
      needsAdmin ? 'Institute admin approval required' : 'Access not granted',
      needsAdmin
        ? 'Your university/work Microsoft 365 tenant requires IT administrator approval before third-party apps can access mail. Share your WorkEnvoy repo and SECURITY.md with your IT admin to request consent.'
        : 'Microsoft authorization was cancelled. No account was changed.',
      403
    );
  }
  if (!code) {
    return renderSimplePage('Missing code', 'Microsoft did not return an authorization code.', 400);
  }

  const clientId = env.MICROSOFT_CLIENT_ID?.trim();
  const clientSecret = env.MICROSOFT_CLIENT_SECRET?.trim();
  const baseUrl = normalizedBaseUrl(env);
  if (!clientId || !clientSecret) {
    return renderMicrosoftSetupGuidancePage(baseUrl, 503);
  }

  const tenantAuthority = normalizeMicrosoftTenant(pending.connection_hint, MICROSOFT_DEFAULT_TENANT);
  let tokens;
  let profile;
  try {
    tokens = await exchangeMicrosoftCodeAsync({
      tenant: tenantAuthority,
      clientId,
      clientSecret,
      code,
      codeVerifier: pending.pkce_verifier,
      redirectUri: `${baseUrl}/oauth/microsoft/callback`,
      fetchImpl: options.fetchImpl,
    });
    profile = await getMicrosoftProfileAsync({
      accessToken: tokens.accessToken,
      fetchImpl: options.fetchImpl,
    });
  } catch (err) {
    const codeLabel = err instanceof AppError ? err.code : 'MICROSOFT_EXCHANGE_ERROR';
    console.warn(`oauth microsoft callback failed code=${codeLabel}`);
    return renderSimplePage(
      'Outlook connection failed',
      `Could not verify your Microsoft / Outlook account (${codeLabel}). Please try again.`,
      502
    );
  }

  const ownerTenant = await env.DB.prepare('SELECT tenant_id, email FROM tenants WHERE tenant_id = ?')
    .bind(pending.tenant_id)
    .first<Pick<TenantRow, 'tenant_id' | 'email'>>();
  if (!ownerTenant) {
    return renderSimplePage('Tenant not found', 'Your WorkEnvoy session expired before linking finished. Please sign in and retry.', 400);
  }

  let requestedCaps: Capability[] = ['mail.read', 'calendar.list', 'calendar.read'];
  if (pending.capabilities_json) {
    try {
      const parsed = JSON.parse(pending.capabilities_json) as unknown;
      if (Array.isArray(parsed)) {
        requestedCaps = parsed.filter((c): c is Capability => typeof c === 'string');
      }
    } catch {
      // Keep default safe capabilities
    }
  }
  const grantedScopes = tokens.scopes.length
    ? tokens.scopes
    : (pending.scope ? pending.scope.split(/\s+/).filter(Boolean) : [...MICROSOFT_DEFAULT_SCOPES]);
  const scopeSet = new Set(grantedScopes.map(s => s.toLowerCase()));
  const finalCaps: Capability[] = requestedCaps.filter(cap => {
    if (cap === 'mail.send') return scopeSet.has('mail.send');
    if (cap === 'calendar.write') return scopeSet.has('calendars.readwrite');
    if (cap === 'mail.read') return scopeSet.has('mail.read') || scopeSet.has('mail.readwrite');
    if (cap === 'calendar.list' || cap === 'calendar.read') {
      return scopeSet.has('calendars.read') || scopeSet.has('calendars.readwrite');
    }
    return false;
  });
  if (!finalCaps.includes('mail.read')) finalCaps.unshift('mail.read');

  const iso = new Date(nowMs).toISOString();
  const tenantId = ownerTenant.tenant_id;
  const connectionId = 'm_' + (await sha256Hex(`microsoft:${profile.id}`)).slice(0, 16);
  const vault = createEdgeSecretVault(env, tenantId, { now: () => nowMs, iso: () => iso });
  const priorGrant = await vault.getJson<MicrosoftGrantRecord>(`grant:${connectionId}`);

  const grantRecord: MicrosoftGrantRecord = {
    connectionId,
    provider: 'microsoft',
    tenantAuthority,
    microsoftUserId: profile.id,
    email: profile.email,
    displayName: profile.displayName,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken ?? priorGrant?.refreshToken,
    expiresAt: nowMs + tokens.expiresIn * 1000,
    scopes: grantedScopes,
    capabilities: finalCaps,
    updatedAt: iso,
  };
  await vault.setJson(`grant:${connectionId}`, grantRecord);

  const store = await EdgeD1Store.load(env.DB, tenantId, { now: () => nowMs, iso: () => iso });
  const existingConn = store.get<ConnectionView>('edge_connections', connectionId);
  const connectionView: ConnectionView = {
    id: connectionId,
    email: profile.email,
    label: `${profile.displayName} (Outlook / Microsoft 365)`,
    provider: 'microsoft',
    status: 'active',
    capabilities: finalCaps,
    paused: false,
    backgroundReady: Boolean(grantRecord.refreshToken),
    backgroundCapabilities: grantRecord.refreshToken ? finalCaps : [],
    ...(existingConn?.data.lastSync ? { lastSync: existingConn.data.lastSync } : {}),
  };
  store.put('edge_connections', connectionId, connectionView, existingConn?.version ?? null);
  await store.flush();

  return new Response(null, {
    status: 302,
    headers: { Location: '/?view=accounts&linked=1&provider=microsoft' },
  });
}
