// OrbitDesk OAuth 2.1 Google authorization, web login, secondary account link, and callback routes.

import { AppError, type Capability, type ConnectionView } from '../../shared/contracts.js';
import { scopesFor } from '../../accounts/oauth.js';
import { EdgeD1Store } from '../d1-store.js';
import { claimFirstOwnerIfUnclaimed } from '../bootstrap.js';
import { buildGoogleAuthUrl, exchangeGoogleCode, fetchGoogleIdentity } from '../google-async.js';
import type { EdgeEnv, GoogleGrantRecord } from '../types.js';
import {
 LINK_RATE_LIMIT_MAX,
 RATE_LIMIT_WINDOW_MS,
 checkRateLimit,
 computeS256Challenge,
 isValidCodeChallenge,
 isValidRedirectUri,
 normalizedBaseUrl,
 randomToken,
 sanitizeLoginHint,
 sessionCookie,
 sha256Hex,
 verifyFormCsrf
} from './crypto.js';
import { getClient } from './dcr.js';
import { MINIMAL_LOGIN_CAPABILITIES } from './pages.js';
import {
 ALL_LOGIN_CAPABILITIES,
 AUTH_CODE_TTL_MS,
 PENDING_GOOGLE_TTL_MS,
 SESSION_TTL_SECONDS,
 SUPPORTED_SCOPES,
 appendParams,
 capabilitiesFromForm,
 createEdgeSecretVault,
 effectiveMode,
 hasOnlySupportedScopes,
 isAllowedResource,
 maxBetaTenants,
 parseBodyParams,
 parseScopes,
 type OAuthHandlerOptions,
 type PendingGoogleRow,
 type TenantRow
} from './shared.js';
import { authenticateLinkRequest, createSessionToken } from './tokens.js';
import {
 renderAdminPolicyPage,
 renderConsentPage,
 renderLinkConfirmPage,
 renderSimplePage,
 renderWebLoginPage
} from './ui.js';

export async function handleAuthorizeGet(url: URL, env: EdgeEnv): Promise<Response> {
 const responseType = url.searchParams.get('response_type') ?? '';
 const clientId = url.searchParams.get('client_id') ?? '';
 const redirectUri = url.searchParams.get('redirect_uri') ?? '';
 const scopeRaw = url.searchParams.get('scope') ?? SUPPORTED_SCOPES.join(' ');
 const codeChallenge = url.searchParams.get('code_challenge') ?? '';
 const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? '';
 const state = url.searchParams.get('state') ?? '';
 const resource = url.searchParams.get('resource') ?? '';
 const loginHint = sanitizeLoginHint(url.searchParams.get('login_hint'));

 const client = await getClient(env, clientId);
 if (!client) return renderSimplePage('Invalid client', 'The requesting OAuth client is not registered.', 400);
 if (!client.redirectUris.includes(redirectUri) || !isValidRedirectUri(redirectUri)) {
  return renderSimplePage('Invalid redirect URI', 'The redirect URI does not match the registered client.', 400);
 }
 if (responseType !== 'code') {
  return Response.redirect(appendParams(redirectUri, { error: 'unsupported_response_type', state: state || undefined }), 302);
 }
 if (codeChallengeMethod !== 'S256' || !isValidCodeChallenge(codeChallenge)) {
  return Response.redirect(
   appendParams(redirectUri, {
    error: 'invalid_request',
    error_description: 'PKCE code_challenge with method S256 is required',
    state: state || undefined
   }),
   302
  );
 }
 if (scopeRaw && !hasOnlySupportedScopes(scopeRaw)) {
  return Response.redirect(appendParams(redirectUri, { error: 'invalid_scope', state: state || undefined }), 302);
 }
 if (resource && !isAllowedResource(resource, env)) {
  return Response.redirect(
   appendParams(redirectUri, {
    error: 'invalid_target',
    error_description: 'Requested resource audience is not valid for this server',
    state: state || undefined
   }),
   302
  );
 }

 return renderConsentPage({
  clientName: client.row.client_name,
  mode: effectiveMode(env),
  clientId,
  redirectUri,
  scope: parseScopes(scopeRaw).join(' '),
  codeChallenge,
  codeChallengeMethod,
  state,
  resource,
  baseUrl: normalizedBaseUrl(env),
  ...(loginHint ? { loginHint } : {})
 });
}

export async function handleAuthorizePost(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
 const params = await parseBodyParams(request);
 if (!verifyFormCsrf(request, env, params.csrf_token)) {
  return renderSimplePage('Cross-site request blocked', 'Please submit authorization from OrbitDesk directly.', 403);
 }
 const clientId = params.client_id ?? '';
 const redirectUri = params.redirect_uri ?? '';
 const scopeRaw = params.scope ?? SUPPORTED_SCOPES.join(' ');
 const codeChallenge = params.code_challenge ?? '';
 const codeChallengeMethod = params.code_challenge_method ?? '';
 const state = params.state ?? '';
 const resource = params.resource ?? '';
 const loginHint = sanitizeLoginHint(params.login_hint);
 const decision = params.decision ?? 'approve';

 const client = await getClient(env, clientId);
 if (!client) return renderSimplePage('Invalid client', 'The requesting OAuth client is not registered.', 400);
 if (!client.redirectUris.includes(redirectUri) || !isValidRedirectUri(redirectUri)) {
  return renderSimplePage('Invalid redirect URI', 'The redirect URI does not match the registered client.', 400);
 }
 if (decision === 'deny') {
  return Response.redirect(appendParams(redirectUri, { error: 'access_denied', state: state || undefined }), 302);
 }
 if (codeChallengeMethod !== 'S256' || !isValidCodeChallenge(codeChallenge)) {
  return Response.redirect(
   appendParams(redirectUri, { error: 'invalid_request', error_description: 'PKCE S256 required', state: state || undefined }),
   302
  );
 }
 if (scopeRaw && !hasOnlySupportedScopes(scopeRaw)) {
  return Response.redirect(appendParams(redirectUri, { error: 'invalid_scope', state: state || undefined }), 302);
 }
 if (resource && !isAllowedResource(resource, env)) {
  return Response.redirect(
   appendParams(redirectUri, {
    error: 'invalid_target',
    error_description: 'Requested resource audience is not valid for this server',
    state: state || undefined
   }),
   302
  );
 }

 const capabilities = capabilitiesFromForm(params);
 if (capabilities.length === 0) {
  return renderConsentPage({
   clientName: client.row.client_name,
   mode: effectiveMode(env),
   clientId,
   redirectUri,
   scope: parseScopes(scopeRaw).join(' '),
   codeChallenge,
   codeChallengeMethod,
   state,
   resource,
   baseUrl: normalizedBaseUrl(env),
   ...(loginHint ? { loginHint } : {}),
   csrfToken: params.csrf_token || undefined,
   error: 'Select at least one Google Workspace app to continue.'
  });
 }

 const googleState = randomToken(32);
 const stateHash = await sha256Hex(googleState);
 const googleVerifier = randomToken(48);
 const googleChallenge = await computeS256Challenge(googleVerifier);
 const expiresAt = nowMs + PENDING_GOOGLE_TTL_MS;
 const createdAt = new Date(nowMs).toISOString();

 await env.DB.prepare(
  'INSERT INTO oauth_pending_google (state_hash, mode, client_id, redirect_uri, scope, code_challenge, code_challenge_method, client_state, resource, pkce_verifier, tenant_id, connection_hint, capabilities_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
 )
  .bind(
   stateHash,
   'mcp',
   clientId,
   redirectUri,
   parseScopes(scopeRaw).join(' '),
   codeChallenge,
   'S256',
   state || null,
   resource || null,
   googleVerifier,
   null,
   null,
   JSON.stringify(capabilities),
   expiresAt,
   createdAt
  )
  .run();

 const baseUrl = normalizedBaseUrl(env);
 const googleScopes = [...new Set(['openid', 'email', 'profile', ...scopesFor(capabilities)])];
 const googleUrl = buildGoogleAuthUrl({
  clientId: env.GOOGLE_CLIENT_ID,
  redirectUri: `${baseUrl}/oauth/google/callback`,
  state: googleState,
  codeChallenge: googleChallenge,
  scopes: googleScopes,
  ...(loginHint ? { loginHint } : {})
 });

 return Response.redirect(googleUrl, 302);
}

export async function createLinkAuthUrl(
 env: EdgeEnv,
 tenantId: string,
 requestedCaps: Capability[],
 hint?: string,
 nowMs = Date.now()
): Promise<{ authUrl: string; pendingId: string }> {
 const allowedSet = new Set<Capability>(ALL_LOGIN_CAPABILITIES);
 const capabilities = [...new Set(requestedCaps.filter(c => allowedSet.has(c)))];
 if (capabilities.length === 0) {
  throw new AppError('INVALID_CAPABILITY', 'Select at least one Google Workspace permission.');
 }
 const googleState = randomToken(32);
 const stateHash = await sha256Hex(googleState);
 const googleVerifier = randomToken(48);
 const googleChallenge = await computeS256Challenge(googleVerifier);
 const expiresAt = nowMs + PENDING_GOOGLE_TTL_MS;
 const createdAt = new Date(nowMs).toISOString();
 const cleanHint = sanitizeLoginHint(hint) ?? null;

 await env.DB.prepare(
  'INSERT INTO oauth_pending_google (state_hash, mode, client_id, redirect_uri, scope, code_challenge, code_challenge_method, client_state, resource, pkce_verifier, tenant_id, connection_hint, capabilities_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
 )
  .bind(
   stateHash,
   'link',
   null,
   null,
   SUPPORTED_SCOPES.join(' '),
   null,
   null,
   null,
   null,
   googleVerifier,
   tenantId,
   cleanHint,
   JSON.stringify(capabilities),
   expiresAt,
   createdAt
  )
  .run();

 const baseUrl = normalizedBaseUrl(env);
 const googleScopes = [...new Set(['openid', 'email', 'profile', ...scopesFor(capabilities)])];
 const authUrl = buildGoogleAuthUrl({
  clientId: env.GOOGLE_CLIENT_ID,
  redirectUri: `${baseUrl}/oauth/google/callback`,
  state: googleState,
  codeChallenge: googleChallenge,
  scopes: googleScopes,
  loginHint: cleanHint ?? undefined
 });
 return { authUrl, pendingId: stateHash.slice(0, 16) };
}

export async function handleWebLoginGet(url: URL, env: EdgeEnv, nowMs: number): Promise<Response> {
 const loginHint = sanitizeLoginHint(url.searchParams.get('login_hint'));
 if (url.searchParams.get('direct') === '1') {
  return startWebLoginRedirect(env, [...MINIMAL_LOGIN_CAPABILITIES], nowMs, loginHint);
 }
 return renderWebLoginPage(normalizedBaseUrl(env), effectiveMode(env), undefined, undefined, loginHint);
}

export async function handleWebLoginPost(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
 const params = await parseBodyParams(request);
 if (!verifyFormCsrf(request, env, params.csrf_token)) {
  return renderSimplePage('Cross-site request blocked', 'Please start sign-in from OrbitDesk directly.', 403);
 }
 const loginHint = sanitizeLoginHint(params.login_hint);
 const caps = capabilitiesFromForm(params);
 if (caps.length === 0) {
  return renderWebLoginPage(
   normalizedBaseUrl(env),
   effectiveMode(env),
   'Select at least one Google Workspace app to continue.',
   params.csrf_token || undefined,
   loginHint
  );
 }
 return startWebLoginRedirect(env, caps, nowMs, loginHint);
}

async function startWebLoginRedirect(
 env: EdgeEnv,
 capabilities: Capability[],
 nowMs: number,
 loginHint?: string
): Promise<Response> {
 const googleState = randomToken(32);
 const stateHash = await sha256Hex(googleState);
 const googleVerifier = randomToken(48);
 const googleChallenge = await computeS256Challenge(googleVerifier);
 const expiresAt = nowMs + PENDING_GOOGLE_TTL_MS;
 const createdAt = new Date(nowMs).toISOString();

 await env.DB.prepare(
  'INSERT INTO oauth_pending_google (state_hash, mode, client_id, redirect_uri, scope, code_challenge, code_challenge_method, client_state, resource, pkce_verifier, tenant_id, connection_hint, capabilities_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
 )
  .bind(
   stateHash,
   'web',
   null,
   null,
   SUPPORTED_SCOPES.join(' '),
   null,
   null,
   null,
   null,
   googleVerifier,
   null,
   null,
   JSON.stringify(capabilities),
   expiresAt,
   createdAt
  )
  .run();

 const baseUrl = normalizedBaseUrl(env);
 const googleScopes = [...new Set(['openid', 'email', 'profile', ...scopesFor(capabilities)])];
 const googleUrl = buildGoogleAuthUrl({
  clientId: env.GOOGLE_CLIENT_ID,
  redirectUri: `${baseUrl}/oauth/google/callback`,
  state: googleState,
  codeChallenge: googleChallenge,
  scopes: googleScopes,
  ...(loginHint ? { loginHint } : {})
 });
 return Response.redirect(googleUrl, 302);
}

export async function handleLinkGet(request: Request, url: URL, env: EdgeEnv, nowMs: number): Promise<Response> {
 const tenant = await authenticateLinkRequest(request, env, nowMs);
 if (!tenant) {
  return renderSimplePage('Sign in required', 'Sign in to OrbitDesk before linking another Google account.', 401);
 }
 const allowedSet = new Set<Capability>(ALL_LOGIN_CAPABILITIES);
 const rawCaps = (url.searchParams.get('caps') ?? '').trim();
 const requestedCaps = rawCaps
  ? [...new Set(rawCaps.split(',').map(c => c.trim()).filter((c): c is Capability => allowedSet.has(c as Capability)))]
  : [...ALL_LOGIN_CAPABILITIES];
 if (requestedCaps.length === 0) {
  return renderSimplePage('Invalid permissions', 'Select at least one valid Google Workspace permission.', 400);
 }
 const hint = sanitizeLoginHint(url.searchParams.get('hint'));
 return renderLinkConfirmPage({
  baseUrl: normalizedBaseUrl(env),
  tenantEmail: tenant.email,
  requestedCaps,
  ...(hint ? { hint } : {})
 });
}

export async function handleLinkPost(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
 const tenant = await authenticateLinkRequest(request, env, nowMs);
 if (!tenant) {
  return renderSimplePage('Sign in required', 'Sign in to OrbitDesk before linking another Google account.', 401);
 }
 const params = await parseBodyParams(request);
 if (!verifyFormCsrf(request, env, params.csrf_token)) {
  return renderSimplePage('Cross-site request blocked', 'Please confirm account linking from OrbitDesk directly.', 403);
 }
 const rateLimit = await checkRateLimit(
  env,
  `oauth:link:${tenant.tenantId}`,
  LINK_RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  nowMs
 );
 if (!rateLimit.allowed) {
  return renderSimplePage(
   'Too many requests',
   'You have started too many account link attempts recently. Please try again later.',
   429,
   { 'Retry-After': String(rateLimit.retryAfterSeconds) }
  );
 }
 const rawCaps = (params.caps ?? '').trim();
 const requestedCaps = rawCaps
  ? (rawCaps.split(',').map(c => c.trim()).filter(Boolean) as Capability[])
  : [...ALL_LOGIN_CAPABILITIES];
 const hint = sanitizeLoginHint(params.hint);
 try {
  const { authUrl } = await createLinkAuthUrl(env, tenant.tenantId, requestedCaps, hint, nowMs);
  return Response.redirect(authUrl, 302);
 } catch (err) {
  if (err instanceof AppError) {
   return renderSimplePage('Invalid permissions', err.message, 400);
  }
  throw err;
 }
}

export async function handleGoogleCallback(
 url: URL,
 env: EdgeEnv,
 options: OAuthHandlerOptions,
 nowMs: number
): Promise<Response> {
 const state = url.searchParams.get('state') ?? '';
 const code = url.searchParams.get('code') ?? '';
 const upstreamError = url.searchParams.get('error');
 if (!state) {
  return renderSimplePage('Connection cancelled', 'Missing OAuth state token. Please start a new authorization.', 400);
 }
 const stateHash = await sha256Hex(state);
 const pending = await env.DB.prepare(
  'SELECT state_hash, mode, client_id, redirect_uri, scope, code_challenge, code_challenge_method, client_state, resource, pkce_verifier, tenant_id, connection_hint, capabilities_json, expires_at, created_at FROM oauth_pending_google WHERE state_hash = ?'
 )
  .bind(stateHash)
  .first<PendingGoogleRow>();
 if (!pending) {
  return renderSimplePage('Invalid or expired state', 'This sign-in request was already used or does not exist.', 400);
 }
 // Enforce single-use before any outbound call.
 const deleted = await env.DB.prepare('DELETE FROM oauth_pending_google WHERE state_hash = ?').bind(stateHash).run();
 if ((deleted.meta?.changes ?? 0) === 0) {
  return renderSimplePage('Invalid or expired state', 'This sign-in request was already used or does not exist.', 400);
 }
 if (pending.expires_at <= nowMs) {
  return renderSimplePage('Sign-in expired', 'Please start a new authorization request.', 400);
 }
 if (upstreamError) {
  const errorSubtype = url.searchParams.get('error_subtype') ?? '';
  if (upstreamError === 'admin_policy_enforced' || errorSubtype === 'admin_policy_enforced') {
   const domainHint =
    url.searchParams.get('hd') ??
    url.searchParams.get('domain') ??
    url.searchParams.get('login_hint') ??
    pending.connection_hint ??
    undefined;
   return renderAdminPolicyPage(domainHint);
  }
  if (pending.mode === 'mcp' && pending.redirect_uri && isValidRedirectUri(pending.redirect_uri)) {
   return Response.redirect(
    appendParams(pending.redirect_uri, { error: 'access_denied', state: pending.client_state ?? undefined }),
    302
   );
  }
  return renderSimplePage('Access not granted', 'Google authorization was cancelled. No account was changed.', 403);
 }
 if (!code) {
  return renderSimplePage('Missing code', 'Google did not return an authorization code.', 400);
 }

 const baseUrl = normalizedBaseUrl(env);
 let tokens;
 let identity;
 try {
  tokens = await exchangeGoogleCode({
   clientId: env.GOOGLE_CLIENT_ID,
   clientSecret: env.GOOGLE_CLIENT_SECRET,
   code,
   codeVerifier: pending.pkce_verifier,
   redirectUri: `${baseUrl}/oauth/google/callback`,
   fetchImpl: options.fetchImpl
  });
  identity = await fetchGoogleIdentity(tokens.accessToken, options.fetchImpl);
 } catch (err) {
  const codeLabel = err instanceof AppError ? err.code : 'GOOGLE_EXCHANGE_ERROR';
  console.warn(`oauth google callback failed code=${codeLabel} mode=${pending.mode}`);
  return renderSimplePage('Google sign-in failed', `Could not verify your Google account (${codeLabel}). Please try again.`, 502);
 }

 const email = identity.email.trim().toLowerCase();
 if (!email || !identity.emailVerified) {
  return renderSimplePage('Unverified email', 'A verified Google email address is required.', 403);
 }

 const mode = effectiveMode(env);
 const iso = new Date(nowMs).toISOString();
 let tenantId: string;

 if (pending.mode === 'link' && pending.tenant_id) {
  // Secondary/work/edu Google account linking attaches cleanly to the existing authenticated tenant.
  const ownerTenant = await env.DB.prepare(
   'SELECT tenant_id, email, name, created_at, updated_at, last_seen_at FROM tenants WHERE tenant_id = ?'
  )
   .bind(pending.tenant_id)
   .first<TenantRow>();
  if (!ownerTenant) {
   return renderSimplePage('Tenant not found', 'Your OrbitDesk session expired before linking finished. Please sign in and retry.', 400);
  }
  tenantId = ownerTenant.tenant_id;
  await env.DB.prepare('UPDATE tenants SET updated_at = ?, last_seen_at = ? WHERE tenant_id = ?')
   .bind(iso, iso, tenantId)
   .run();
 } else {
  if (mode === 'self_hosted') {
   let configuredOwner = env.OWNER_EMAIL?.trim().toLowerCase() ?? '';
   const isUnsetOrTemplateOwner =
    !configuredOwner || /^replace_with_/i.test(configuredOwner) || /^00000000-/i.test(configuredOwner);
   if (isUnsetOrTemplateOwner && pending.mode === 'web') {
    const claimResult = await claimFirstOwnerIfUnclaimed(env.DB, env, email);
    configuredOwner = claimResult.ownerEmail;
   }
   if (!configuredOwner) {
    return renderSimplePage(
     'Owner configuration required',
     'Set OWNER_EMAIL on this self-hosted OrbitDesk instance before signing in.',
     403
    );
   }
   if (email !== configuredOwner) {
    return renderSimplePage(
     'Owner access required',
     'This self-hosted OrbitDesk instance is locked to its configured owner account.',
     403
    );
   }
  }

  const existingTenant = await env.DB.prepare(
   'SELECT tenant_id, email, name, created_at, updated_at, last_seen_at FROM tenants WHERE email = ?'
  )
   .bind(email)
   .first<TenantRow>();

  if (existingTenant) {
   tenantId = existingTenant.tenant_id;
   await env.DB.prepare('UPDATE tenants SET updated_at = ?, last_seen_at = ? WHERE tenant_id = ?')
    .bind(iso, iso, tenantId)
    .run();
  } else {
   tenantId = 't_' + (await sha256Hex('google:' + identity.sub)).slice(0, 24);
   if (mode === 'beta_multi_tenant') {
    const cap = maxBetaTenants(env);
    const insertRes = await env.DB.prepare(
     'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM tenants) < ?'
    )
     .bind(tenantId, email, identity.name ?? null, iso, iso, iso, cap)
     .run();
    if ((insertRes.meta?.changes ?? 0) === 0) {
     const raceTenant = await env.DB.prepare(
      'SELECT tenant_id, email, name, created_at, updated_at, last_seen_at FROM tenants WHERE email = ?'
     )
      .bind(email)
      .first<TenantRow>();
     if (raceTenant) {
      tenantId = raceTenant.tenant_id;
      await env.DB.prepare('UPDATE tenants SET updated_at = ?, last_seen_at = ? WHERE tenant_id = ?')
       .bind(iso, iso, tenantId)
       .run();
     } else {
      return renderSimplePage(
       'Beta capacity reached',
       `This hosted OrbitDesk beta is currently capped at ${cap} tenants. You can self-host OrbitDesk free on Cloudflare Workers.`,
       403
      );
     }
    }
   } else {
    await env.DB.prepare(
     'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
     .bind(tenantId, email, identity.name ?? null, iso, iso, iso)
     .run();
   }
  }
 }

 const capabilities: Capability[] = (() => {
  try {
   const parsed = JSON.parse(pending.capabilities_json ?? '[]') as unknown;
   return Array.isArray(parsed) ? (parsed.filter(x => typeof x === 'string') as Capability[]) : [];
  } catch {
   return [];
  }
 })();

 const connectionId = 'g_' + (await sha256Hex(identity.sub)).slice(0, 16);
 const vault = createEdgeSecretVault(env, tenantId);
 const priorGrant = await vault.getJson<GoogleGrantRecord>(`grant:${connectionId}`);
 const grantRecord: GoogleGrantRecord = {
  connectionId,
  email,
  sub: identity.sub,
  accessToken: tokens.accessToken,
  refreshToken: tokens.refreshToken ?? priorGrant?.refreshToken,
  expiresAt: nowMs + tokens.expiresIn * 1000,
  scopes: tokens.scopes.length ? tokens.scopes : scopesFor(capabilities),
  capabilities,
  updatedAt: iso
 };
 await vault.setJson(`grant:${connectionId}`, grantRecord);

 // Store non-secret connection view inside tenant's D1 record store (zero tokens!).
 const store = await EdgeD1Store.load(env.DB, tenantId, { now: () => nowMs, iso: () => iso });
 const existingConn = store.get<ConnectionView>('edge_connections', connectionId);
 const connectionView: ConnectionView = {
  id: connectionId,
  email,
  label: identity.name ? `${identity.name} (${email})` : email,
  status: 'active',
  capabilities,
  paused: false,
  backgroundReady: Boolean(grantRecord.refreshToken),
  backgroundCapabilities: grantRecord.refreshToken ? capabilities : [],
  ...(existingConn?.data.lastSync ? { lastSync: existingConn.data.lastSync } : {})
 };
 store.put('edge_connections', connectionId, connectionView, existingConn?.version ?? null);
 await store.flush();

 if (pending.mode === 'mcp') {
  if (
   !pending.client_id ||
   !pending.redirect_uri ||
   !pending.code_challenge ||
   pending.code_challenge_method !== 'S256'
  ) {
   return renderSimplePage('Authorization error', 'Incomplete pending OAuth request.', 400);
  }
  const authCode = 'odac_' + randomToken(32);
  const codeHash = await sha256Hex(authCode);
  await env.DB.prepare(
   'INSERT INTO oauth_auth_codes (code_hash, client_id, tenant_id, redirect_uri, scope, code_challenge, code_challenge_method, resource, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
   .bind(
    codeHash,
    pending.client_id,
    tenantId,
    pending.redirect_uri,
    pending.scope ?? SUPPORTED_SCOPES.join(' '),
    pending.code_challenge,
    'S256',
    pending.resource,
    nowMs + AUTH_CODE_TTL_MS,
    null,
    iso
   )
   .run();

  return Response.redirect(
   appendParams(pending.redirect_uri, {
    code: authCode,
    state: pending.client_state ?? undefined
   }),
   302
  );
 }

 if (pending.mode === 'link') {
  return new Response(null, {
   status: 302,
   headers: { Location: '/?view=accounts&linked=1' }
  });
 }

 // Web UI login mode: mint HttpOnly session cookie (only SHA-256 hash in D1).
 const session = await createSessionToken(env, tenantId, [...SUPPORTED_SCOPES], nowMs);
 return new Response(null, {
  status: 302,
  headers: {
   Location: '/',
   'Set-Cookie': sessionCookie(session.token, SESSION_TTL_SECONDS, baseUrl)
  }
 });
}
