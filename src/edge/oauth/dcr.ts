// OrbitDesk OAuth 2.1 RFC 7591 Dynamic Client Registration and client lookup.

import type { EdgeEnv } from '../types.js';
import {
 RATE_LIMIT_WINDOW_MS,
 REGISTER_RATE_LIMIT_MAX,
 checkRateLimit,
 isValidRedirectUri,
 randomToken
} from './crypto.js';
import {
 ANDROID_CLIENT_ID,
 SUPPORTED_SCOPES,
 getAndroidAppLinkRedirectUri,
 hasOnlySupportedScopes,
 jsonResponse,
 oauthError,
 parseScopes,
 type OAuthClientRow
} from './shared.js';
import { ANDROID_REDIRECT_URI } from './crypto.js';

export async function handleRegister(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
 const clientIp =
  (request.headers.get('cf-connecting-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0] ?? '').trim() ||
  'unknown';
 const rateLimit = await checkRateLimit(
  env,
  `oauth:register:${clientIp.slice(0, 128)}`,
  REGISTER_RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  nowMs
 );
 if (!rateLimit.allowed) {
  return jsonResponse(
   { error: 'too_many_requests', error_description: 'Too many client registration requests. Please try again later.' },
   429,
   { 'Retry-After': String(rateLimit.retryAfterSeconds) }
  );
 }

 let body: Record<string, unknown>;
 try {
  const parsed = (await request.json()) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
   return oauthError('invalid_client_metadata', 'Request body must be a JSON object');
  }
  body = parsed as Record<string, unknown>;
 } catch {
  return oauthError('invalid_client_metadata', 'Invalid JSON body');
 }

 const clientName = typeof body.client_name === 'string' ? body.client_name.trim() : '';
 if (!clientName || clientName.length > 120) {
  return oauthError('invalid_client_metadata', 'client_name must be a non-empty string up to 120 characters');
 }
 if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0 || body.redirect_uris.length > 10) {
  return oauthError('invalid_redirect_uri', 'Provide 1 to 10 valid redirect_uris');
 }
 const redirectUris: string[] = [];
 for (const uri of body.redirect_uris) {
  if (typeof uri !== 'string' || !isValidRedirectUri(uri)) {
   return oauthError(
    'invalid_redirect_uri',
    'redirect_uris must use https:// or loopback http://127.0.0.1 / http://localhost with no fragments'
   );
  }
  redirectUris.push(uri);
 }

 const requestedScope = typeof body.scope === 'string' ? body.scope.trim() : SUPPORTED_SCOPES.join(' ');
 if (requestedScope && !hasOnlySupportedScopes(requestedScope)) {
  return oauthError('invalid_scope', 'Unsupported scope requested');
 }
 const finalScope = parseScopes(requestedScope).join(' ');

 const clientId = 'odc_' + randomToken(18);
 const grantTypes = ['authorization_code', 'refresh_token'];
 const responseTypes = ['code'];
 const createdAt = new Date(nowMs).toISOString();

 await env.DB.prepare(
  'INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, grant_types_json, response_types_json, token_endpoint_auth_method, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
 )
  .bind(
   clientId,
   clientName,
   JSON.stringify(redirectUris),
   JSON.stringify(grantTypes),
   JSON.stringify(responseTypes),
   'none',
   finalScope,
   createdAt
  )
  .run();

 return jsonResponse(
  {
   client_id: clientId,
   client_name: clientName,
   redirect_uris: redirectUris,
   grant_types: grantTypes,
   response_types: responseTypes,
   token_endpoint_auth_method: 'none',
   scope: finalScope,
   client_id_issued_at: Math.floor(nowMs / 1000)
  },
  201
 );
}

export async function getClient(env: EdgeEnv, clientId: string): Promise<{ row: OAuthClientRow; redirectUris: string[] } | null> {
 if (!clientId || clientId.length > 128) return null;
 if (clientId === ANDROID_CLIENT_ID) {
  const redirectUris = [ANDROID_REDIRECT_URI];
  const appLinkRedirectUri = getAndroidAppLinkRedirectUri(env);
  if (appLinkRedirectUri) redirectUris.push(appLinkRedirectUri);
  return {
   row: {
    client_id: ANDROID_CLIENT_ID,
    client_name: 'OrbitDesk Android',
    redirect_uris_json: JSON.stringify(redirectUris),
    grant_types_json: JSON.stringify(['authorization_code', 'refresh_token']),
    response_types_json: JSON.stringify(['code']),
    token_endpoint_auth_method: 'none',
    scope: SUPPORTED_SCOPES.join(' '),
    created_at: new Date(0).toISOString()
   },
   redirectUris
  };
 }
 const row = await env.DB.prepare(
  'SELECT client_id, client_name, redirect_uris_json, grant_types_json, response_types_json, token_endpoint_auth_method, scope, created_at FROM oauth_clients WHERE client_id = ?'
 )
  .bind(clientId)
  .first<OAuthClientRow>();
 if (!row) return null;
 try {
  const uris = JSON.parse(row.redirect_uris_json) as unknown;
  if (!Array.isArray(uris)) return null;
  return { row, redirectUris: uris.filter((u): u is string => typeof u === 'string') };
 } catch {
  return null;
 }
}
