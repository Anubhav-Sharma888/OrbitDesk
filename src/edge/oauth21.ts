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

import { AppError, type Capability, type ConnectionView } from '../shared/contracts.js';
import { scopesFor } from '../accounts/oauth.js';
import {
 EdgeD1Store,
 EdgeSecretVault,
 base64UrlEncode,
 randomToken,
 sha256Hex
} from './d1-store.js';
import {
 buildGoogleAuthUrl,
 exchangeGoogleCode,
 fetchGoogleIdentity,
 refreshGoogleToken
} from './google-async.js';
import {
 ZOHO_DEFAULT_OAUTH_SCOPES,
 ZOHO_DEFAULT_REGION,
 ZOHO_REGION_LIST,
 getZohoRegionConfig,
 isValidZohoRegion,
 type ZohoRegion
} from '../providers/zoho-mail.js';
import {
 buildZohoAuthorizeUrl,
 exchangeZohoCodeAsync,
 getZohoAccountsAsync,
 refreshZohoTokenAsync
} from './zoho-async.js';
import { MINIMAL_LOGIN_CAPABILITIES, renderAdminPolicyDiagnostic } from './oauth/pages.js';
import type { EdgeEnv, EdgeMode, GoogleGrantRecord, TenantContext } from './types.js';

export interface ZohoGrantRecord {
 connectionId: string;
 provider: 'zoho';
 region: ZohoRegion;
 accountId: string;
 email: string;
 displayName: string;
 accessToken: string;
 refreshToken?: string;
 expiresAt: number;
 scopes: string[];
 capabilities: Capability[];
 updatedAt: string;
}

export function createEdgeSecretVault(
 env: EdgeEnv,
 tenantId: string,
 clock?: { now(): number; iso(): string }
): EdgeSecretVault {
 const keyId = env.ORBITDESK_KEY_ID?.trim();
 return new EdgeSecretVault(
  env.DB,
  tenantId,
  env.ORBITDESK_MASTER_KEY,
  clock,
  keyId ? { keyId } : undefined
 );
}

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

export const SUPPORTED_SCOPES = ['orbitdesk:read', 'orbitdesk:write', 'orbitdesk:sync'] as const;
export type OrbitDeskScope = (typeof SUPPORTED_SCOPES)[number];

export const DEFAULT_MAX_BETA_TENANTS = 100;
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
export const PENDING_GOOGLE_TTL_MS = 10 * 60 * 1000;
export const ACCESS_TOKEN_TTL_SECONDS = 3600;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
export const SESSION_TTL_SECONDS = 30 * 24 * 3600;
export const SESSION_COOKIE_NAME = 'orbitdesk_session';
export const CSRF_COOKIE_NAME = 'orbitdesk_csrf';
const CSRF_TTL_SECONDS = 15 * 60;

const textEncoder = new TextEncoder();

export interface OAuthHandlerOptions {
 fetchImpl?: typeof fetch;
 now?: () => number;
}

interface OAuthClientRow {
 client_id: string;
 client_name: string;
 redirect_uris_json: string;
 grant_types_json: string;
 response_types_json: string;
 token_endpoint_auth_method: string;
 scope: string | null;
 created_at: string;
}

interface PendingGoogleRow {
 state_hash: string;
 mode: string;
 client_id: string | null;
 redirect_uri: string | null;
 scope: string | null;
 code_challenge: string | null;
 code_challenge_method: string | null;
 client_state: string | null;
 resource: string | null;
 pkce_verifier: string;
 tenant_id: string | null;
 connection_hint: string | null;
 capabilities_json: string | null;
 expires_at: number;
 created_at: string;
}

interface AuthCodeRow {
 code_hash: string;
 client_id: string;
 tenant_id: string;
 redirect_uri: string;
 scope: string;
 code_challenge: string;
 code_challenge_method: string;
 resource: string | null;
 expires_at: number;
 consumed_at: number | null;
 created_at: string;
}

interface TokenRow {
 token_hash: string;
 token_type: string;
 family_id: string;
 client_id: string;
 tenant_id: string;
 scope: string;
 expires_at: number;
 revoked_at: number | null;
 created_at: string;
}

interface TenantRow {
 tenant_id: string;
 email: string;
 name: string | null;
 created_at: string;
 updated_at: string;
 last_seen_at: string | null;
}

function normalizedBaseUrl(env: EdgeEnv): string {
 return env.ORBITDESK_BASE_URL.replace(/\/+$/, '');
}

function effectiveMode(env: EdgeEnv): EdgeMode {
 return env.ORBITDESK_MODE === 'beta_multi_tenant' ? 'beta_multi_tenant' : 'self_hosted';
}

function maxBetaTenants(env: EdgeEnv): number {
 const parsed = Number(env.MAX_BETA_TENANTS);
 if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 10000) return Math.floor(parsed);
 return DEFAULT_MAX_BETA_TENANTS;
}

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
 return new Response(JSON.stringify(body), {
  status,
  headers: {
   'Content-Type': 'application/json; charset=utf-8',
   'Cache-Control': 'no-store',
   Pragma: 'no-cache',
   'X-Content-Type-Options': 'nosniff',
   ...extraHeaders
  }
 });
}

function htmlResponse(html: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
 return new Response(html, {
  status,
  headers: {
   'Content-Type': 'text/html; charset=utf-8',
   'Cache-Control': 'no-store',
   'X-Content-Type-Options': 'nosniff',
   'X-Frame-Options': 'DENY',
   'Referrer-Policy': 'same-origin',
   'strict-transport-security': 'max-age=31536000; includeSubDomains',
   'permissions-policy': 'camera=(), microphone=(), geolocation=()',
   'content-security-policy':
    "default-src 'self'; connect-src 'self'; font-src https://fonts.gstatic.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; script-src 'self'; img-src 'self' data: https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://accounts.google.com https://accounts.zoho.com https://accounts.zoho.in https://accounts.zoho.eu https://accounts.zoho.com.au https://accounts.zoho.jp https://accounts.zoho.sa https://accounts.zohocloud.ca",
   ...extraHeaders
  }
 });
}

function escapeHtml(value: string): string {
 return value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');
}

function oauthError(error: string, description: string, status = 400): Response {
 return jsonResponse({ error, error_description: description }, status);
}

export const ANDROID_CLIENT_ID = 'orbitdesk-android';
export const ANDROID_REDIRECT_URI = 'orbitdesk://auth';

const ALL_LOGIN_CAPABILITIES: readonly Capability[] = [
 'mail.read',
 'mail.send',
 'calendar.list',
 'calendar.read',
 'calendar.write',
 'classroom.read',
 'tasks.read',
 'tasks.write',
 'drive.read',
 'docs.read',
 'docs.write',
 'sheets.read',
 'sheets.write',
 'contacts.read',
 'slides.read'
];

export function isSameOriginPost(request: Request, env: EdgeEnv): boolean {
 const secFetchSite = (request.headers.get('sec-fetch-site') ?? '').trim().toLowerCase();
 if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
  return false;
 }
 const origin = (request.headers.get('origin') ?? '').trim();
 if (!origin) {
  return !(request.headers.get('cookie') ?? '').trim();
 }
 if (origin.toLowerCase() === 'null') {
  return false;
 }
 try {
  const reqOrigin = new URL(origin).origin;
  const expectedOrigin = new URL(normalizedBaseUrl(env)).origin;
  if (reqOrigin === expectedOrigin) return true;
  return reqOrigin === new URL(request.url).origin;
 } catch {
  return false;
 }
}

function csrfCookie(token: string, baseUrl: string): string {
 const secure = baseUrl.startsWith('https://') ? '; Secure' : '';
 return `${CSRF_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/oauth; Max-Age=${CSRF_TTL_SECONDS}${secure}`;
}

function verifyFormCsrf(request: Request, env: EdgeEnv, formToken: string | undefined): boolean {
 const cookies = parseCookieHeader(request.headers.get('cookie'));
 const cookieToken = (cookies[CSRF_COOKIE_NAME] ?? '').trim();
 const submitted = (formToken ?? '').trim();
 const origin = (request.headers.get('origin') ?? '').trim().toLowerCase();
 const hasValidDoubleSubmit =
  cookieToken.length >= 16 &&
  submitted.length >= 16 &&
  timingSafeEqual(cookieToken, submitted);

 // Reject explicit third-party origins unconditionally even if a token was forwarded,
 // and never bypass the double-submit CSRF check solely because Origin matches.
 if (origin && origin !== 'null') {
  try {
   const reqOrigin = new URL(origin).origin;
   const expectedOrigin = new URL(normalizedBaseUrl(env)).origin;
   const requestOrigin = new URL(request.url).origin;
   if (reqOrigin !== expectedOrigin && reqOrigin !== requestOrigin) return false;
   return hasValidDoubleSubmit;
  } catch {
   return false;
  }
 }

 // For `Origin: null` (Android Chrome Custom Tabs / strict privacy browsers) or
 // cookie-authenticated requests, require matching double-submit CSRF cookie+field.
 if (hasValidDoubleSubmit) return true;
 if (origin === 'null') return false;
 if ((request.headers.get('cookie') ?? '').trim()) return false;
 return isSameOriginPost(request, env);
}

export function isValidRedirectUri(raw: string): boolean {
 if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\s\r\n\0]/.test(raw)) return false;
 if (raw === ANDROID_REDIRECT_URI) return true;
 if (raw.includes('#')) return false;
 let url: URL;
 try {
  url = new URL(raw);
 } catch {
  return false;
 }
 if (url.hash) return false;
 if (url.protocol === 'https:') return Boolean(url.hostname);
 if (url.protocol === 'http:') {
  const host = url.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
 }
 return false;
}

export function isValidCodeChallenge(value: string): boolean {
 return typeof value === 'string' && /^[A-Za-z0-9\-_]{43,128}$/.test(value);
}

export function isValidCodeVerifier(value: string): boolean {
 return typeof value === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(value);
}

export async function computeS256Challenge(verifier: string): Promise<string> {
 const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(verifier));
 return base64UrlEncode(new Uint8Array(digest));
}

export function timingSafeEqual(a: string, b: string): boolean {
 const aBytes = textEncoder.encode(a);
 const bBytes = textEncoder.encode(b);
 const maxLen = Math.max(aBytes.length, bBytes.length);
 let diff = aBytes.length ^ bBytes.length;
 for (let i = 0; i < maxLen; i++) {
  diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
 }
 return diff === 0;
}

function parseScopes(raw: string | null | undefined, fallbackAll = true): OrbitDeskScope[] {
 const allowed = new Set<string>(SUPPORTED_SCOPES);
 if (!raw || !raw.trim()) return fallbackAll ? [...SUPPORTED_SCOPES] : [];
 const tokens = raw
  .trim()
  .split(/\s+/)
  .filter(t => allowed.has(t)) as OrbitDeskScope[];
 const unique = [...new Set(tokens)];
 return unique.length > 0 ? unique : fallbackAll ? [...SUPPORTED_SCOPES] : [];
}

function hasOnlySupportedScopes(raw: string): boolean {
 const allowed = new Set<string>(SUPPORTED_SCOPES);
 return raw
  .trim()
  .split(/\s+/)
  .filter(Boolean)
  .every(t => allowed.has(t));
}

function appendParams(baseUri: string, params: Record<string, string | undefined>): string {
 const url = new URL(baseUri);
 for (const [key, value] of Object.entries(params)) {
  if (value !== undefined) url.searchParams.set(key, value);
 }
 return url.toString();
}

function parseCookieHeader(header: string | null): Record<string, string> {
 const out: Record<string, string> = {};
 if (!header) return out;
 for (const part of header.split(';')) {
  const idx = part.indexOf('=');
  if (idx < 0) continue;
  const key = part.slice(0, idx).trim();
  const value = part.slice(idx + 1).trim();
  if (key) out[key] = value;
 }
 return out;
}

function sessionCookie(token: string, maxAgeSeconds: number, baseUrl: string): string {
 const secure = baseUrl.startsWith('https://') ? '; Secure' : '';
 return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
}

export function clearSessionCookieHeader(env: EdgeEnv): string {
 return sessionCookie('', 0, normalizedBaseUrl(env));
}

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

async function parseBodyParams(request: Request): Promise<Record<string, string>> {
 const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
 const text = await request.text();
 if (!text.trim()) return {};
 if (contentType.includes('application/json')) {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
   if (typeof v === 'string') out[k] = v;
   else if (Array.isArray(v)) out[k] = v.filter(x => typeof x === 'string').join(' ');
  }
  return out;
 }
 const params = new URLSearchParams(text);
 const out: Record<string, string> = {};
 for (const [k, v] of params.entries()) out[k] = v;
 return out;
}

const OAUTH_SYSTEM_TENANT = '__oauth_system__';
const TOKEN_RESOURCE_KIND = 'token_resource';

function normalizeResource(raw: string | null | undefined): string | null {
 if (typeof raw !== 'string') return null;
 const trimmed = raw.trim();
 if (!trimmed || trimmed.length > 2048 || /[\s\r\n\0]/.test(trimmed)) return null;
 try {
  const url = new URL(trimmed);
  if (url.hash) return null;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return trimmed.replace(/\/+$/, '');
 } catch {
  return null;
 }
}

function isAllowedResource(rawResource: string, env: EdgeEnv): boolean {
 const normalized = normalizeResource(rawResource);
 if (!normalized) return false;
 const baseUrl = normalizedBaseUrl(env);
 return normalized === baseUrl || normalized === `${baseUrl}/mcp`;
}

async function saveFamilyResource(
 env: EdgeEnv,
 familyId: string,
 resource: string | null | undefined,
 nowMs: number
): Promise<void> {
 const normalized = normalizeResource(resource);
 if (!normalized) return;
 await env.DB.prepare(
  'INSERT OR REPLACE INTO records (tenant_id, kind, id, version, updated_at, data_json) VALUES (?, ?, ?, ?, ?, ?)'
 )
  .bind(
   OAUTH_SYSTEM_TENANT,
   TOKEN_RESOURCE_KIND,
   familyId,
   1,
   new Date(nowMs).toISOString(),
   JSON.stringify({ resource: normalized })
  )
  .run();
}

async function getFamilyResource(env: EdgeEnv, familyId: string): Promise<string | null> {
 const row = await env.DB.prepare(
  'SELECT data_json FROM records WHERE tenant_id = ? AND kind = ? AND id = ?'
 )
  .bind(OAUTH_SYSTEM_TENANT, TOKEN_RESOURCE_KIND, familyId)
  .first<{ data_json: string }>();
 if (!row?.data_json) return null;
 try {
  const parsed = JSON.parse(row.data_json) as { resource?: unknown };
  return typeof parsed.resource === 'string' && parsed.resource.trim()
   ? normalizeResource(parsed.resource)
   : null;
 } catch {
  return null;
 }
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
  'Bearer realm="OrbitDesk"',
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

const HAVEN_FONTS_HTML = `<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500&family=JetBrains+Mono:wght@400;500&family=Plus+Jakarta+Sans:wght@500;600;700&display=swap" rel="stylesheet" />`;

const GOOGLE_G_MARK_SVG = `<span class="google-g" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/><path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/></svg></span>`;

const HAVEN_BASE_CSS = `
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

function sanitizeLoginHint(raw: string | null | undefined): string | undefined {
 const trimmed = (raw ?? '').trim();
 if (!trimmed || trimmed.length > 200) return undefined;
 return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : undefined;
}

function renderConsentPage(params: {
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

function renderSimplePage(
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

const REGISTER_RATE_LIMIT_MAX = 20;
const LINK_RATE_LIMIT_MAX = 30;
const TOKEN_RATE_LIMIT_MAX = 60;
const REVOKE_RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

function requestClientKey(request: Request, fallback = 'anon'): string {
 const raw =
  request.headers.get('cf-connecting-ip') ??
  request.headers.get('x-forwarded-for')?.split(',')[0] ??
  fallback;
 const clean = raw.trim().replace(/[^-A-Za-z0-9_.:]/g, '').slice(0, 64);
 return clean || 'anon';
}

interface RateLimitRow {
 bucket_key: string;
 window_start: number;
 count: number;
}

async function checkRateLimit(
 env: EdgeEnv,
 bucketKey: string,
 maxRequests: number,
 windowMs: number,
 nowMs: number
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
 const windowStart = Math.floor(nowMs / windowMs) * windowMs;
 const iso = new Date(nowMs).toISOString();
 const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000));

 const existing = await env.DB.prepare(
  'SELECT bucket_key, window_start, count FROM rate_limits WHERE bucket_key = ?'
 )
  .bind(bucketKey)
  .first<RateLimitRow>();

 if (!existing) {
  const inserted = await env.DB.prepare(
   'INSERT OR IGNORE INTO rate_limits (bucket_key, window_start, count, updated_at) VALUES (?, ?, ?, ?)'
  )
   .bind(bucketKey, windowStart, 1, iso)
   .run();
  if ((inserted.meta?.changes ?? 0) > 0) {
   return { allowed: true, retryAfterSeconds };
  }
 }

 if (existing && existing.window_start < windowStart) {
  const reset = await env.DB.prepare(
   'UPDATE rate_limits SET window_start = ?, count = 1, updated_at = ? WHERE bucket_key = ? AND window_start < ?'
  )
   .bind(windowStart, iso, bucketKey, windowStart)
   .run();
  if ((reset.meta?.changes ?? 0) > 0) {
   return { allowed: true, retryAfterSeconds };
  }
 }

 const incremented = await env.DB.prepare(
  'UPDATE rate_limits SET count = count + 1, updated_at = ? WHERE bucket_key = ? AND window_start = ? AND count < ?'
 )
  .bind(iso, bucketKey, windowStart, maxRequests)
  .run();

 return {
  allowed: (incremented.meta?.changes ?? 0) > 0,
  retryAfterSeconds
 };
}

function capabilitiesFromForm(params: Record<string, string>): Capability[] {
 const caps: Capability[] = [];
 if (params.cap_gmail_read === '1') caps.push('mail.read');
 if (params.cap_gmail_send === '1') {
  if (!caps.includes('mail.read')) caps.push('mail.read');
  caps.push('mail.send');
 }
 if (params.cap_calendar_write === '1') {
  caps.push('calendar.list', 'calendar.read', 'calendar.write');
 } else if (params.cap_calendar_read === '1') {
  caps.push('calendar.list', 'calendar.read');
 } else if (params.cap_calendar_list === '1') {
  caps.push('calendar.list');
 }
 if (params.cap_classroom_read === '1') caps.push('classroom.read');
 if (params.cap_tasks_write === '1') caps.push('tasks.read', 'tasks.write');
 else if (params.cap_tasks_read === '1') caps.push('tasks.read');
 if (params.cap_drive_read === '1') caps.push('drive.read');
 if (params.cap_docs_write === '1') caps.push('docs.read', 'docs.write');
 else if (params.cap_docs_read === '1') caps.push('docs.read');
 if (params.cap_sheets_write === '1') caps.push('sheets.read', 'sheets.write');
 else if (params.cap_sheets_read === '1') caps.push('sheets.read');
 if (params.cap_contacts_read === '1') caps.push('contacts.read');
 if (params.cap_slides_read === '1') caps.push('slides.read');
 return caps;
}

async function handleRegister(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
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

async function getClient(env: EdgeEnv, clientId: string): Promise<{ row: OAuthClientRow; redirectUris: string[] } | null> {
 if (!clientId || clientId.length > 128) return null;
 if (clientId === ANDROID_CLIENT_ID) {
  return {
   row: {
    client_id: ANDROID_CLIENT_ID,
    client_name: 'OrbitDesk Android',
    redirect_uris_json: JSON.stringify([ANDROID_REDIRECT_URI]),
    grant_types_json: JSON.stringify(['authorization_code', 'refresh_token']),
    response_types_json: JSON.stringify(['code']),
    token_endpoint_auth_method: 'none',
    scope: SUPPORTED_SCOPES.join(' '),
    created_at: new Date(0).toISOString()
   },
   redirectUris: [ANDROID_REDIRECT_URI]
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

async function handleAuthorizeGet(url: URL, env: EdgeEnv): Promise<Response> {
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

async function handleAuthorizePost(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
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

function renderWebLoginPage(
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

async function handleWebLoginGet(url: URL, env: EdgeEnv, nowMs: number): Promise<Response> {
 const loginHint = sanitizeLoginHint(url.searchParams.get('login_hint'));
 if (url.searchParams.get('direct') === '1') {
  return startWebLoginRedirect(env, [...MINIMAL_LOGIN_CAPABILITIES], nowMs, loginHint);
 }
 return renderWebLoginPage(normalizedBaseUrl(env), effectiveMode(env), undefined, undefined, loginHint);
}

async function handleWebLoginPost(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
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

async function authenticateLinkRequest(request: Request, env: EdgeEnv, nowMs: number): Promise<TenantContext | null> {
 const cookieTenant = await authenticateSessionCookie(request, env, nowMs);
 if (cookieTenant) return cookieTenant;
 const auth = request.headers.get('authorization') ?? '';
 if (auth.toLowerCase().startsWith('bearer ')) {
  return authenticateBearerToken(auth.slice(7).trim(), env, nowMs);
 }
 return null;
}

async function handleLinkGet(request: Request, url: URL, env: EdgeEnv, nowMs: number): Promise<Response> {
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
 const csrfToken = randomToken(24);
 const baseUrl = normalizedBaseUrl(env);
 const capSummary = requestedCaps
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
    <p>Confirm adding a Google account to <strong>${escapeHtml(tenant.email)}</strong>. Gmail remains draft-only and Classroom stays strictly read-only.</p>
    ${hint ? `<div class="redirect-target"><span class="redirect-label">Suggested account</span><code class="redirect-host">${escapeHtml(hint)}</code></div>` : ''}
    <div class="summary-box">
      <div class="summary-title">Requested permissions</div>
      <ul class="summary-items" style="flex-wrap:wrap;display:flex;gap:6px 10px;">${capSummary}</ul>
    </div>
    <form method="post" action="/oauth/link">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
      <input type="hidden" name="caps" value="${escapeHtml(requestedCaps.join(','))}" />${
       hint ? `\n      <input type="hidden" name="hint" value="${escapeHtml(hint)}" />` : ''
      }
      <div class="actions">
        <a class="deny" href="/?view=accounts" style="text-decoration:none;display:inline-flex;align-items:center;justify-content:center;">Cancel</a>
        <button class="approve" type="submit">${GOOGLE_G_MARK_SVG}<span>Continue with Google</span></button>
      </div>
    </form>
  </main>
</body>
</html>`;
 return htmlResponse(html, 200, { 'Set-Cookie': csrfCookie(csrfToken, baseUrl) });
}

async function handleLinkPost(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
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

async function handleGoogleCallback(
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
   const configuredOwner = env.OWNER_EMAIL?.trim().toLowerCase() ?? '';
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

async function handleToken(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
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

async function handleRevoke(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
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

async function handleLogout(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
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

async function handleZohoLinkGet(request: Request, url: URL, env: EdgeEnv, nowMs: number): Promise<Response> {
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

async function handleZohoLinkPost(request: Request, env: EdgeEnv, nowMs: number): Promise<Response> {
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

async function handleZohoCallback(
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

if (path === '/oauth/zoho/link' && method === 'GET') return handleZohoLinkGet(request, url, env, nowMs);
 if (path === '/oauth/zoho/link' && method === 'POST') return handleZohoLinkPost(request, env, nowMs);
 if (path === '/oauth/zoho/callback' && method === 'GET') return handleZohoCallback(url, env, options, nowMs);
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
