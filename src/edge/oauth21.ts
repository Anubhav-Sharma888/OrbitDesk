// OrbitDesk OAuth 2.1 + PKCE Authorization Server (Cloudflare Workers + D1)
// Supports:
// - RFC 9728 Protected Resource Metadata (/.well-known/oauth-protected-resource)
// - RFC 8414 Authorization Server Metadata (/.well-known/oauth-authorization-server)
// - RFC 7591 Dynamic Client Registration (POST /oauth/register)
// - OAuth 2.1 Authorization Code Flow with mandatory S256 PKCE (/oauth/authorize, /oauth/google/callback, /oauth/token)
// - Refresh token rotation with family reuse revocation
// - RFC 7009 Token Revocation (POST /oauth/revoke)
// - Browser session cookies for the v3 Living Orbit web app (/oauth/login, /oauth/logout)
//
// Security invariants:
// - Only SHA-256 hashes of auth codes, access tokens, refresh tokens, session tokens, and Google OAuth states are stored in D1.
// - Google refresh/access tokens are encrypted per-tenant in EdgeSecretVault (AES-256-GCM + AAD).
// - Zero Node-only imports (pure Web Crypto + Fetch + URL).

import type { EdgeEnv } from './types.js';
import {
 ANDROID_REDIRECT_URI,
 CSRF_COOKIE_NAME,
 SESSION_COOKIE_NAME,
 clearSessionCookieHeader,
 computeS256Challenge,
 isSameOriginPost,
 isValidCodeChallenge,
 isValidCodeVerifier,
 isValidRedirectUri,
 normalizedBaseUrl,
 timingSafeEqual
} from './oauth/crypto.js';
import { handleRegister } from './oauth/dcr.js';
import {
 createLinkAuthUrl,
 handleAuthorizeGet,
 handleAuthorizePost,
 handleGoogleCallback,
 handleLinkGet,
 handleLinkPost,
 handleWebLoginGet,
 handleWebLoginPost
} from './oauth/google-routes.js';
import {
 ACCESS_TOKEN_TTL_SECONDS,
 ANDROID_APP_LINK_CALLBACK_PATH,
 ANDROID_CLIENT_ID,
 AUTH_CODE_TTL_MS,
 DEFAULT_MAX_BETA_TENANTS,
 PENDING_GOOGLE_TTL_MS,
 REFRESH_TOKEN_TTL_SECONDS,
 SESSION_TTL_SECONDS,
 SUPPORTED_SCOPES,
 createEdgeSecretVault,
 getAndroidAppLinkRedirectUri,
 jsonResponse,
 type OAuthHandlerOptions,
 type OrbitDeskScope,
 type ZohoGrantRecord,
 type MicrosoftGrantRecord
} from './oauth/shared.js';
import {
 authenticateBearerToken,
 authenticateMcpRequest,
 authenticateSessionCookie,
 createSessionToken,
 getGoogleAccessToken,
 getZohoAccessToken,
 getMicrosoftAccessToken,
 handleLogout,
 handleRevoke,
 handleToken,
 revokeRequestAuth,
 unauthorizedMcpResponse
} from './oauth/tokens.js';
import { handleAndroidAppLinkFallback } from './oauth/ui.js';
import { handleZohoCallback, handleZohoLinkGet, handleZohoLinkPost } from './oauth/zoho-routes.js';
import {
 handleMicrosoftCallback,
 handleMicrosoftLinkGet,
 handleMicrosoftLinkPost
} from './oauth/microsoft-routes.js';

export {
 ACCESS_TOKEN_TTL_SECONDS,
 ANDROID_APP_LINK_CALLBACK_PATH,
 ANDROID_CLIENT_ID,
 ANDROID_REDIRECT_URI,
 AUTH_CODE_TTL_MS,
 CSRF_COOKIE_NAME,
 DEFAULT_MAX_BETA_TENANTS,
 PENDING_GOOGLE_TTL_MS,
 REFRESH_TOKEN_TTL_SECONDS,
 SESSION_COOKIE_NAME,
 SESSION_TTL_SECONDS,
 SUPPORTED_SCOPES,
 authenticateBearerToken,
 authenticateMcpRequest,
 authenticateSessionCookie,
 clearSessionCookieHeader,
 computeS256Challenge,
 createEdgeSecretVault,
 createLinkAuthUrl,
 createSessionToken,
 getAndroidAppLinkRedirectUri,
 getGoogleAccessToken,
 getZohoAccessToken,
 getMicrosoftAccessToken,
 isSameOriginPost,
 isValidCodeChallenge,
 isValidCodeVerifier,
 isValidRedirectUri,
 revokeRequestAuth,
 timingSafeEqual,
 unauthorizedMcpResponse,
 type OAuthHandlerOptions,
 type OrbitDeskScope,
 type ZohoGrantRecord,
 type MicrosoftGrantRecord
};

export async function handleOAuthRequest(
 request: Request,
 env: EdgeEnv,
 options: OAuthHandlerOptions = {}
): Promise<Response | null> {
 const url = new URL(request.url);
 const path = url.pathname.replace(/\/+$/, '') || '/';
 const method = request.method.toUpperCase();
 const nowMs = (options.now ?? Date.now)();
 const baseUrl = normalizedBaseUrl(env);

 if (path === '/.well-known/oauth-protected-resource' && method === 'GET') {
  return jsonResponse({
   resource: `${baseUrl}/mcp`,
   authorization_servers: [baseUrl],
   scopes_supported: [...SUPPORTED_SCOPES],
   bearer_methods_supported: ['header'],
   resource_name: 'OrbitDesk Remote MCP'
  });
 }

 if (path === '/.well-known/oauth-authorization-server' && method === 'GET') {
  return jsonResponse({
   issuer: baseUrl,
   authorization_endpoint: `${baseUrl}/oauth/authorize`,
   token_endpoint: `${baseUrl}/oauth/token`,
   registration_endpoint: `${baseUrl}/oauth/register`,
   revocation_endpoint: `${baseUrl}/oauth/revoke`,
   scopes_supported: [...SUPPORTED_SCOPES],
   response_types_supported: ['code'],
   grant_types_supported: ['authorization_code', 'refresh_token'],
   code_challenge_methods_supported: ['S256'],
   token_endpoint_auth_methods_supported: ['none']
  });
 }

 if (path === '/oauth/register' && method === 'POST') return handleRegister(request, env, nowMs);
 if (path === '/oauth/authorize' && method === 'GET') return handleAuthorizeGet(url, env);
 if (path === '/oauth/authorize' && method === 'POST') return handleAuthorizePost(request, env, nowMs);
 if (path === '/oauth/login' && method === 'GET') return handleWebLoginGet(url, env, nowMs);
 if (path === '/oauth/login' && method === 'POST') return handleWebLoginPost(request, env, nowMs);
 if (path === ANDROID_APP_LINK_CALLBACK_PATH && method === 'GET') {
  return handleAndroidAppLinkFallback(url);
 }
 if (path === '/oauth/zoho/link' && method === 'GET') return handleZohoLinkGet(request, url, env, nowMs);
 if (path === '/oauth/zoho/link' && method === 'POST') return handleZohoLinkPost(request, env, nowMs);
 if (path === '/oauth/zoho/callback' && method === 'GET') return handleZohoCallback(url, env, options, nowMs);
 if (path === '/oauth/microsoft/link' && method === 'GET') return handleMicrosoftLinkGet(request, url, env, nowMs);
 if (path === '/oauth/microsoft/link' && method === 'POST') return handleMicrosoftLinkPost(request, env, nowMs);
 if (path === '/oauth/microsoft/callback' && method === 'GET') return handleMicrosoftCallback(url, env, options, nowMs);
 if (path === '/oauth/link' && method === 'GET') return handleLinkGet(request, url, env, nowMs);
 if (path === '/oauth/link' && method === 'POST') return handleLinkPost(request, env, nowMs);
 if (path === '/oauth/logout' && method === 'POST') return handleLogout(request, env, nowMs);
 if (path === '/oauth/google/callback' && method === 'GET') {
  return handleGoogleCallback(url, env, options, nowMs);
 }
 if (path === '/oauth/token' && method === 'POST') return handleToken(request, env, nowMs);
 if (path === '/oauth/revoke' && method === 'POST') return handleRevoke(request, env, nowMs);

 return null;
}
