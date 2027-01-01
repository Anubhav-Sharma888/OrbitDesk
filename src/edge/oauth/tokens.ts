// WorkEnvoy OAuth 2.1 token, session, revocation, logout, and provider access-token helpers.

import { AppError, type ConnectionView } from '../../shared/contracts.js';
import { EdgeD1Store } from '../d1-store.js';
import { refreshGoogleToken } from '../google-async.js';
import type { EdgeEnv, GoogleGrantRecord, TenantContext } from '../types.js';
import { refreshZohoTokenAsync } from '../zoho-async.js';
import { refreshMicrosoftTokenAsync } from '../microsoft-async.js';
import {
 RATE_LIMIT_WINDOW_MS,
 REVOKE_RATE_LIMIT_MAX,
 SESSION_COOKIE_NAME,
 TOKEN_RATE_LIMIT_MAX,
 checkRateLimit,
 clearSessionCookieHeader,
 computeS256Challenge,
 isSameOriginPost,
 isValidCodeVerifier,
 normalizedBaseUrl,
 parseCookieHeader,
 randomToken,
 requestClientKey,
 sha256Hex,
 timingSafeEqual
} from './crypto.js';
import {
 ACCESS_TOKEN_TTL_SECONDS,
 REFRESH_TOKEN_TTL_SECONDS,
 SESSION_TTL_SECONDS,
 SUPPORTED_SCOPES,
 createEdgeSecretVault,
 getFamilyResource,
 isAllowedResource,
 jsonResponse,
 normalizeResource,
 oauthError,
 parseBodyParams,
 parseScopes,
 saveFamilyResource,
 type AuthCodeRow,
 type OAuthHandlerOptions,
 type TenantRow,
 type TokenRow,
 type ZohoGrantRecord,
 type MicrosoftGrantRecord
} from './shared.js';

export async function revokeRequestAuth(
 request: Request,
 env: EdgeEnv,
 nowMs = Date.now()
): Promise<{ revoked: boolean; familiesRevoked: number }> {
 const tokens: string[] = [];
 const cookies = parseCookieHeader(request.headers.get('cookie'));
 const cookieToken = (cookies[SESSION_COOKIE_NAME] ?? '').trim();
 if (cookieToken) tokens.push(cookieToken);

 const authHeader = request.headers.get('authorization') ?? '';
 if (/^bearer\s+/i.test(authHeader)) {
  const bearerToken = authHeader.replace(/^bearer\s+/i, '').trim();
  if (bearerToken && !tokens.includes(bearerToken)) tokens.push(bearerToken);
 }

 let familiesRevoked = 0;
 const revokedFamilies = new Set<string>();
 for (const token of tokens) {
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
   'SELECT token_hash, family_id, tenant_id FROM oauth_tokens WHERE token_hash = ?'
  )
   .bind(tokenHash)
   .first<Pick<TokenRow, 'token_hash' | 'family_id' | 'tenant_id'>>();
  if (row) {
   const key = `${row.tenant_id}:${row.family_id}`;
   if (!revokedFamilies.has(key)) {
    revokedFamilies.add(key);
    await env.DB.prepare(
     'UPDATE oauth_tokens SET revoked_at = ? WHERE tenant_id = ? AND family_id = ? AND revoked_at IS NULL'
    )
     .bind(nowMs, row.tenant_id, row.family_id)
     .run();
    familiesRevoked++;
   }
  } else {
   await env.DB.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
    .bind(nowMs, tokenHash)
    .run();
  }
 }
 return { revoked: tokens.length > 0, familiesRevoked };
}

async function loadTenantFromTokenHash(
 env: EdgeEnv,
 tokenHash: string,
 allowedTypes: string[],
 nowMs: number,
 expectedResource?: string
): Promise<TenantContext | null> {
 const row = await env.DB.prepare(
  'SELECT token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at FROM oauth_tokens WHERE token_hash = ?'
 )
  .bind(tokenHash)
  .first<TokenRow>();
 if (!row) return null;
 if (!allowedTypes.includes(row.token_type)) return null;
 if (row.revoked_at !== null) return null;
 if (row.expires_at <= nowMs) return null;

 // RFC 8707 resource audience binding check (when token carries a bound resource).
 if (allowedTypes.includes('access')) {
  const boundResource = await getFamilyResource(env, row.family_id);
  if (boundResource) {
   const target = expectedResource ? normalizeResource(expectedResource) : null;
   if (target) {
    if (boundResource !== target) return null;
   } else if (!isAllowedResource(boundResource, env)) {
    return null;
   }
  }
 }

 const tenant = await env.DB.prepare(
  'SELECT tenant_id, email, name, created_at, updated_at, last_seen_at FROM tenants WHERE tenant_id = ?'
 )
  .bind(row.tenant_id)
  .first<TenantRow>();
 if (!tenant) return null;

 return {
  tenantId: tenant.tenant_id,
  email: tenant.email,
  ...(tenant.name ? { name: tenant.name } : {}),
  scopes: parseScopes(row.scope, false),
  ...(row.client_id && row.client_id !== '__session__' ? { clientId: row.client_id } : {})
 };
}

export async function authenticateBearerToken(
 token: string,
 env: EdgeEnv,
 nowMs = Date.now(),
 expectedResource?: string
): Promise<TenantContext | null> {
 if (!token || token.length < 16 || token.length > 512) return null;
 const tokenHash = await sha256Hex(token);
 return loadTenantFromTokenHash(env, tokenHash, ['access'], nowMs, expectedResource);
}

export async function authenticateSessionCookie(
 request: Request,
 env: EdgeEnv,
 nowMs = Date.now()
): Promise<TenantContext | null> {
 const cookies = parseCookieHeader(request.headers.get('cookie'));
 const token = cookies[SESSION_COOKIE_NAME];
 if (!token || token.length < 16 || token.length > 512) return null;
 const tokenHash = await sha256Hex(token);
 return loadTenantFromTokenHash(env, tokenHash, ['session'], nowMs);
}

export async function authenticateLinkRequest(request: Request, env: EdgeEnv, nowMs: number): Promise<TenantContext | null> {
 const cookieTenant = await authenticateSessionCookie(request, env, nowMs);
 if (cookieTenant) return cookieTenant;
 const auth = request.headers.get('authorization') ?? '';
 if (auth.toLowerCase().startsWith('bearer ')) {
  return authenticateBearerToken(auth.slice(7).trim(), env, nowMs);
 }
 return null;
}

export async function createSessionToken(
 env: EdgeEnv,
 tenantId: string,
 scopes: string[] = [...SUPPORTED_SCOPES],
 nowMs = Date.now()
): Promise<{ token: string; expiresAt: number }> {
 const token = 'ods_' + randomToken(32);
 const tokenHash = await sha256Hex(token);
 const familyId = 'sess_' + randomToken(16);
 const expiresAt = nowMs + SESSION_TTL_SECONDS * 1000;
 const iso = new Date(nowMs).toISOString();
 await env.DB.prepare(
  'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
 )
  .bind(tokenHash, 'session', familyId, '__session__', tenantId, scopes.join(' '), expiresAt, null, iso)
  .run();
 return { token, expiresAt };
}

export function unauthorizedMcpResponse(env: EdgeEnv, error?: string, description?: string): Response {
 const baseUrl = normalizedBaseUrl(env);
 const metadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
 const parts = [
  'Bearer realm="WorkEnvoy"',
  `resource_metadata="${metadataUrl}"`,
  `scope="${SUPPORTED_SCOPES.join(' ')}"`
 ];
 if (error) parts.push(`error="${error}"`);
 if (description) parts.push(`error_description="${description.replace(/"/g, '')}"`);
 return jsonResponse(
  { error: error ?? 'unauthorized', error_description: description ?? 'Valid Bearer access token required' },
  401,
  { 'WWW-Authenticate': parts.join(', ') }
 );
}

export async function authenticateMcpRequest(
 request: Request,
 env: EdgeEnv,
 nowMs = Date.now()
): Promise<{ ok: true; tenant: TenantContext } | { ok: false; response: Response }> {
 const auth = request.headers.get('authorization') ?? '';
 if (!auth.toLowerCase().startsWith('bearer ')) {
  return { ok: false, response: unauthorizedMcpResponse(env) };
 }
 const token = auth.slice(7).trim();
 const expectedResource = `${normalizedBaseUrl(env)}/mcp`;
 const tenant = await authenticateBearerToken(token, env, nowMs, expectedResource);
 if (!tenant) {
  return {
   ok: false,
   response: unauthorizedMcpResponse(env, 'invalid_token', 'Access token is invalid, expired, or revoked')
  };
 }
 return { ok: true, tenant };
}

async function mintTokenPair(
 env: EdgeEnv,
 params: { tenantId: string; clientId: string; scope: string; familyId?: string; resource?: string | null },
 nowMs: number
): Promise<{ access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string }> {
 const familyId = params.familyId ?? 'fam_' + randomToken(16);
 const accessToken = 'odat_' + randomToken(32);
 const refreshToken = 'odrt_' + randomToken(32);
 const [accessHash, refreshHash] = await Promise.all([sha256Hex(accessToken), sha256Hex(refreshToken)]);
 const iso = new Date(nowMs).toISOString();

 await env.DB.batch([
  env.DB.prepare(
   'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(
   accessHash,
   'access',
   familyId,
   params.clientId,
   params.tenantId,
   params.scope,
   nowMs + ACCESS_TOKEN_TTL_SECONDS * 1000,
   null,
   iso
  ),
  env.DB.prepare(
   'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(
   refreshHash,
   'refresh',
   familyId,
   params.clientId,
   params.tenantId,
   params.scope,
   nowMs + REFRESH_TOKEN_TTL_SECONDS * 1000,
   null,
   iso
  )
 ]);

 if (params.resource) {
  await saveFamilyResource(env, familyId, params.resource, nowMs);
 }

 return {
  access_token: accessToken,
  token_type: 'Bearer',
  expires_in: ACCESS_TOKEN_TTL_SECONDS,
  refresh_token: refreshToken,
  scope: params.scope
 };
}

export async function handleToken(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
 const params = await parseBodyParams(request);
 const grantType = params.grant_type ?? '';
 const clientId = params.client_id ?? '';
 const rateLimit = await checkRateLimit(
  env,
  `oauth:token:${requestClientKey(request, clientId || 'anon')}`,
  TOKEN_RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  nowMs
 );
 if (!rateLimit.allowed) {
  return jsonResponse(
   { error: 'rate_limit_exceeded', error_description: 'Too many token requests; please try again later.' },
   429,
   { 'Retry-After': String(rateLimit.retryAfterSeconds) }
  );
 }

 if (grantType === 'authorization_code') {
  const code = params.code ?? '';
  const redirectUri = params.redirect_uri ?? '';
  const codeVerifier = params.code_verifier ?? '';
  if (!code || !clientId || !redirectUri) {
   return oauthError('invalid_request', 'code, client_id, and redirect_uri are required');
  }
  if (!isValidCodeVerifier(codeVerifier)) {
   return oauthError('invalid_grant', 'A valid PKCE code_verifier is required');
  }

  const codeHash = await sha256Hex(code);
  const row = await env.DB.prepare(
   'SELECT code_hash, client_id, tenant_id, redirect_uri, scope, code_challenge, code_challenge_method, resource, expires_at, consumed_at, created_at FROM oauth_auth_codes WHERE code_hash = ?'
  )
   .bind(codeHash)
   .first<AuthCodeRow>();
  if (!row) return oauthError('invalid_grant', 'Authorization code is invalid');
  if (row.consumed_at !== null) {
   return oauthError('invalid_grant', 'Authorization code has already been used');
  }
  if (row.expires_at <= nowMs) {
   return oauthError('invalid_grant', 'Authorization code has expired');
  }
  if (row.client_id !== clientId || row.redirect_uri !== redirectUri) {
   return oauthError('invalid_grant', 'Client or redirect_uri mismatch');
  }
  if (row.code_challenge_method !== 'S256') {
   return oauthError('invalid_grant', 'Unsupported code_challenge_method');
  }

  const reqResource = normalizeResource(params.resource);
  const codeResource = normalizeResource(row.resource);
  if (codeResource && !isAllowedResource(codeResource, env)) {
   return oauthError('invalid_target', 'Authorization code resource audience is invalid');
  }
  if (params.resource && (!reqResource || !isAllowedResource(reqResource, env))) {
   return oauthError('invalid_target', 'Requested resource audience is invalid');
  }
  if (reqResource && codeResource && reqResource !== codeResource) {
   return oauthError('invalid_grant', 'Token request resource does not match authorization code resource');
  }
  const boundResource = codeResource ?? reqResource ?? null;

  const computed = await computeS256Challenge(codeVerifier);
  if (!timingSafeEqual(computed, row.code_challenge)) {
   return oauthError('invalid_grant', 'PKCE code_verifier verification failed');
  }

  // Mark code consumed atomically before minting tokens.
  const update = await env.DB.prepare(
   'UPDATE oauth_auth_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL'
  )
   .bind(nowMs, codeHash)
   .run();
  if ((update.meta?.changes ?? 0) === 0) {
   return oauthError('invalid_grant', 'Authorization code has already been used');
  }

  const pair = await mintTokenPair(
   env,
   { tenantId: row.tenant_id, clientId: row.client_id, scope: row.scope, resource: boundResource },
   nowMs
  );
  return jsonResponse(pair, 200);
 }

 if (grantType === 'refresh_token') {
  const refreshToken = params.refresh_token ?? '';
  if (!refreshToken || !clientId) {
   return oauthError('invalid_request', 'refresh_token and client_id are required');
  }
  const tokenHash = await sha256Hex(refreshToken);
  const row = await env.DB.prepare(
   'SELECT token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at FROM oauth_tokens WHERE token_hash = ?'
  )
   .bind(tokenHash)
   .first<TokenRow>();
  if (!row || row.token_type !== 'refresh' || row.client_id !== clientId) {
   return oauthError('invalid_grant', 'Refresh token is invalid');
  }
  if (row.revoked_at !== null) {
   // OAuth 2.1 refresh token reuse detected: revoke the entire family.
   await env.DB.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE tenant_id = ? AND family_id = ?')
    .bind(nowMs, row.tenant_id, row.family_id)
    .run();
   return oauthError('invalid_grant', 'Refresh token was revoked or reused');
  }
  if (row.expires_at <= nowMs) {
   return oauthError('invalid_grant', 'Refresh token has expired');
  }

  const boundResource = await getFamilyResource(env, row.family_id);
  const reqResource = normalizeResource(params.resource);
  if (params.resource && (!reqResource || !isAllowedResource(reqResource, env))) {
   return oauthError('invalid_target', 'Requested resource audience is invalid');
  }
  if (reqResource && boundResource && reqResource !== boundResource) {
   return oauthError('invalid_grant', 'Requested resource does not match token audience');
  }

  const revoke = await env.DB.prepare(
   'UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL'
  )
   .bind(nowMs, tokenHash)
   .run();
  if ((revoke.meta?.changes ?? 0) === 0) {
   await env.DB.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE tenant_id = ? AND family_id = ?')
    .bind(nowMs, row.tenant_id, row.family_id)
    .run();
   return oauthError('invalid_grant', 'Refresh token was already rotated');
  }

  const pair = await mintTokenPair(
   env,
   {
    tenantId: row.tenant_id,
    clientId: row.client_id,
    scope: row.scope,
    familyId: row.family_id,
    resource: boundResource ?? reqResource ?? null
   },
   nowMs
  );
  return jsonResponse(pair, 200);
 }

 return oauthError('unsupported_grant_type', 'Supported grant types: authorization_code, refresh_token');
}

export async function handleRevoke(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
 const rateLimit = await checkRateLimit(
  env,
  `oauth:revoke:${requestClientKey(request)}`,
  REVOKE_RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  nowMs
 );
 if (!rateLimit.allowed) {
  return jsonResponse(
   { error: 'rate_limit_exceeded', error_description: 'Too many revocation requests; please try again later.' },
   429,
   { 'Retry-After': String(rateLimit.retryAfterSeconds) }
  );
 }
 const params = await parseBodyParams(request);
 const token = params.token ?? '';
 if (token) {
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
   'SELECT token_hash, token_type, family_id, tenant_id FROM oauth_tokens WHERE token_hash = ?'
  )
   .bind(tokenHash)
   .first<Pick<TokenRow, 'token_hash' | 'token_type' | 'family_id' | 'tenant_id'>>();
  if (row) {
   if (row.token_type === 'refresh') {
    await env.DB.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE tenant_id = ? AND family_id = ?')
     .bind(nowMs, row.tenant_id, row.family_id)
     .run();
   } else {
    await env.DB.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ?')
     .bind(nowMs, tokenHash)
     .run();
   }
  }
 }
 // Per RFC 7009, always respond 200 regardless of whether the token existed.
 return jsonResponse({}, 200);
}

export async function handleLogout(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
 if (!isSameOriginPost(request, env)) {
  return jsonResponse({ error: 'csrf_blocked', error_description: 'Cross-site logout rejected' }, 403);
 }
 await revokeRequestAuth(request, env, nowMs);
 const clearCookie = clearSessionCookieHeader(env);
 const accept = (request.headers.get('accept') ?? '').toLowerCase();
 const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
 const wantsJson = accept.includes('application/json') || contentType.includes('application/json');
 if (wantsJson) {
  return jsonResponse({ ok: true }, 200, { 'Set-Cookie': clearCookie });
 }
 return new Response(null, {
  status: 302,
  headers: {
   Location: '/',
   'Set-Cookie': clearCookie,
   'Cache-Control': 'no-store',
   Pragma: 'no-cache',
   'X-Content-Type-Options': 'nosniff'
  }
 });
}

// Helper for server-side edge routes (sync, calendar write, explicit human-approved send)
// to obtain a valid Google access token for a tenant's encrypted grant.
// NEVER return the result of this helper to MCP clients or LLM contexts!
export async function getGoogleAccessToken(
 env: EdgeEnv,
 tenantId: string,
 connectionId: string,
 options: OAuthHandlerOptions = {}
): Promise<{ accessToken: string; grant: GoogleGrantRecord }> {
 const nowMs = (options.now ?? Date.now)();
 const vault = createEdgeSecretVault(env, tenantId);
 const grant = await vault.getJson<GoogleGrantRecord>(`grant:${connectionId}`);
 if (!grant) {
  throw new AppError('NO_CONNECTION', 'Google connection not found for this tenant');
 }
 if (grant.expiresAt > nowMs + 60_000) {
  return { accessToken: grant.accessToken, grant };
 }
 if (!grant.refreshToken) {
  throw new AppError('REAUTH_REQUIRED', 'Google access token expired; reconnect your account');
 }
 let refreshed;
 try {
  refreshed = await refreshGoogleToken({
   clientId: env.GOOGLE_CLIENT_ID,
   clientSecret: env.GOOGLE_CLIENT_SECRET,
   refreshToken: grant.refreshToken,
   fetchImpl: options.fetchImpl
  });
 } catch (err) {
  if (err instanceof AppError && err.code === 'REAUTH_REQUIRED') {
   try {
    const store = await EdgeD1Store.load(env.DB, tenantId, { now: () => nowMs, iso: () => new Date(nowMs).toISOString() });
    const row = store.get<ConnectionView>('edge_connections', connectionId);
    if (row) {
     store.put('edge_connections', connectionId, { ...row.data, status: 'reconnect', error: err.message }, row.version);
     await store.flush();
    }
   } catch {/* best-effort status persistence */}
  }
  throw err;
 }
 const updated: GoogleGrantRecord = {
  ...grant,
  accessToken: refreshed.accessToken,
  expiresAt: nowMs + refreshed.expiresIn * 1000,
  scopes: refreshed.scopes?.length ? refreshed.scopes : grant.scopes,
  updatedAt: new Date(nowMs).toISOString()
 };
 await vault.setJson(`grant:${connectionId}`, updated);
 return { accessToken: updated.accessToken, grant: updated };
}

// Helper for server-side edge routes to obtain a valid Zoho Mail access token
// for a tenant's encrypted draft-only grant. NEVER return to MCP clients or LLMs!
export async function getZohoAccessToken(
 env: EdgeEnv,
 tenantId: string,
 connectionId: string,
 options: OAuthHandlerOptions = {}
): Promise<{ accessToken: string; grant: ZohoGrantRecord }> {
 const nowMs = (options.now ?? Date.now)();
 const vault = createEdgeSecretVault(env, tenantId);
 const grant = await vault.getJson<ZohoGrantRecord>(`grant:${connectionId}`);
 if (!grant || grant.provider !== 'zoho') {
  throw new AppError('NO_CONNECTION', 'Zoho Mail connection not found for this tenant');
 }
 if (grant.expiresAt > nowMs + 60_000) {
  return { accessToken: grant.accessToken, grant };
 }
 if (!grant.refreshToken) {
  throw new AppError('REAUTH_REQUIRED', 'Zoho Mail access token expired; reconnect your account');
 }
 const clientId = env.ZOHO_CLIENT_ID?.trim();
 const clientSecret = env.ZOHO_CLIENT_SECRET?.trim();
 if (!clientId || !clientSecret) {
  throw new AppError('SETUP_REQUIRED', 'Zoho Mail OAuth credentials are not configured on this server.');
 }
 let refreshed;
 try {
  refreshed = await refreshZohoTokenAsync({
   region: grant.region,
   clientId,
   clientSecret,
   refreshToken: grant.refreshToken,
   fetchImpl: options.fetchImpl
  });
 } catch (err) {
  if (err instanceof AppError && err.code === 'REAUTH_REQUIRED') {
   try {
    const store = await EdgeD1Store.load(env.DB, tenantId, { now: () => nowMs, iso: () => new Date(nowMs).toISOString() });
    const row = store.get<ConnectionView>('edge_connections', connectionId);
    if (row) {
     store.put('edge_connections', connectionId, { ...row.data, status: 'reconnect', error: err.message }, row.version);
     await store.flush();
    }
   } catch {/* best-effort status persistence */}
  }
  throw err;
 }
 const updated: ZohoGrantRecord = {
  ...grant,
  accessToken: refreshed.accessToken,
  expiresAt: nowMs + refreshed.expiresIn * 1000,
  scopes: refreshed.scopes?.length ? refreshed.scopes : grant.scopes,
  updatedAt: new Date(nowMs).toISOString()
 };
 await vault.setJson(`grant:${connectionId}`, updated);
 return { accessToken: updated.accessToken, grant: updated };
}

// Helper for server-side edge routes to obtain a valid Microsoft Graph access token
// for a tenant's encrypted Outlook / Microsoft 365 grant. NEVER return to MCP clients or LLMs!
export async function getMicrosoftAccessToken(
 env: EdgeEnv,
 tenantId: string,
 connectionId: string,
 options: OAuthHandlerOptions = {}
): Promise<{ accessToken: string; grant: MicrosoftGrantRecord }> {
 const nowMs = (options.now ?? Date.now)();
 const vault = createEdgeSecretVault(env, tenantId);
 const grant = await vault.getJson<MicrosoftGrantRecord>(`grant:${connectionId}`);
 if (!grant || grant.provider !== 'microsoft') {
  throw new AppError('NO_CONNECTION', 'Microsoft / Outlook connection not found for this tenant');
 }
 if (grant.expiresAt > nowMs + 60_000) {
  return { accessToken: grant.accessToken, grant };
 }
 if (!grant.refreshToken) {
  throw new AppError('REAUTH_REQUIRED', 'Outlook access token expired; reconnect your account');
 }
 const clientId = env.MICROSOFT_CLIENT_ID?.trim();
 const clientSecret = env.MICROSOFT_CLIENT_SECRET?.trim();
 if (!clientId || !clientSecret) {
  throw new AppError('SETUP_REQUIRED', 'Microsoft OAuth credentials are not configured on this server.');
 }
 let refreshed;
 try {
  refreshed = await refreshMicrosoftTokenAsync({
   tenant: grant.tenantAuthority,
   clientId,
   clientSecret,
   refreshToken: grant.refreshToken,
   scopes: grant.scopes,
   fetchImpl: options.fetchImpl
  });
 } catch (err) {
  if (err instanceof AppError && err.code === 'REAUTH_REQUIRED') {
   try {
    const store = await EdgeD1Store.load(env.DB, tenantId, { now: () => nowMs, iso: () => new Date(nowMs).toISOString() });
    const row = store.get<ConnectionView>('edge_connections', connectionId);
    if (row) {
     store.put('edge_connections', connectionId, { ...row.data, status: 'reconnect', error: err.message }, row.version);
     await store.flush();
    }
   } catch {/* best-effort status persistence */}
  }
  throw err;
 }
 const updated: MicrosoftGrantRecord = {
  ...grant,
  accessToken: refreshed.accessToken,
  refreshToken: refreshed.refreshToken ?? grant.refreshToken,
  expiresAt: nowMs + refreshed.expiresIn * 1000,
  scopes: refreshed.scopes?.length ? refreshed.scopes : grant.scopes,
  updatedAt: new Date(nowMs).toISOString()
 };
 await vault.setJson(`grant:${connectionId}`, updated);
 return { accessToken: updated.accessToken, grant: updated };
}
