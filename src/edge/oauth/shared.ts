// WorkEnvoy OAuth 2.1 shared constants, DB row types, response builders, and parameter helpers.
// Zero Node-only imports (pure Web Crypto + Fetch + URL).

import type { Capability } from '../../shared/contracts.js';
import type { ZohoRegion } from '../../providers/zoho-mail.js';
import { EdgeSecretVault } from '../d1-store.js';
import type { EdgeEnv, EdgeMode } from '../types.js';
import { normalizedBaseUrl } from './crypto.js';

export const ANDROID_APP_LINK_CALLBACK_PATH = '/oauth/android-callback';
export const ANDROID_CLIENT_ID = 'workenvoy-android';

export const SUPPORTED_SCOPES = ['workenvoy:read', 'workenvoy:write', 'workenvoy:sync'] as const;
export type WorkEnvoyScope = (typeof SUPPORTED_SCOPES)[number];

export const DEFAULT_MAX_BETA_TENANTS = 100;
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
export const PENDING_GOOGLE_TTL_MS = 10 * 60 * 1000;
export const ACCESS_TOKEN_TTL_SECONDS = 3600;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
export const SESSION_TTL_SECONDS = 30 * 24 * 3600;

export const OAUTH_SYSTEM_TENANT = '__oauth_system__';
export const TOKEN_RESOURCE_KIND = 'token_resource';

export const ALL_LOGIN_CAPABILITIES: readonly Capability[] = [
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

export interface MicrosoftGrantRecord {
 connectionId: string;
 provider: 'microsoft';
 tenantAuthority: string;
 microsoftUserId: string;
 email: string;
 displayName: string;
 accessToken: string;
 refreshToken?: string;
 expiresAt: number;
 scopes: string[];
 capabilities: Capability[];
 updatedAt: string;
}

export interface OAuthHandlerOptions {
 fetchImpl?: typeof fetch;
 now?: () => number;
}

export interface OAuthClientRow {
 client_id: string;
 client_name: string;
 redirect_uris_json: string;
 grant_types_json: string;
 response_types_json: string;
 token_endpoint_auth_method: string;
 scope: string | null;
 created_at: string;
}

export interface PendingGoogleRow {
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

export interface AuthCodeRow {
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

export interface TokenRow {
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

export interface TenantRow {
 tenant_id: string;
 email: string;
 name: string | null;
 created_at: string;
 updated_at: string;
 last_seen_at: string | null;
}

export function getAndroidAppLinkRedirectUri(env: Partial<EdgeEnv>): string | null {
 const rawCerts = typeof env.ANDROID_APP_CERT_SHA256 === 'string' ? env.ANDROID_APP_CERT_SHA256.trim() : '';
 if (!rawCerts) return null;
 const rawBase = typeof env.WORKENVOY_BASE_URL === 'string' ? env.WORKENVOY_BASE_URL.trim() : '';
 if (!rawBase) return null;
 try {
  const parsed = new URL(rawBase);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
   return null;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}${ANDROID_APP_LINK_CALLBACK_PATH}`;
 } catch {
  return null;
 }
}

export function createEdgeSecretVault(
 env: EdgeEnv,
 tenantId: string,
 clock?: { now(): number; iso(): string }
): EdgeSecretVault {
 const keyId = env.WORKENVOY_KEY_ID?.trim();
 return new EdgeSecretVault(
  env.DB,
  tenantId,
  env.WORKENVOY_MASTER_KEY,
  clock,
  keyId ? { keyId } : undefined
 );
}

export function effectiveMode(env: EdgeEnv): EdgeMode {
 return env.WORKENVOY_MODE === 'beta_multi_tenant' ? 'beta_multi_tenant' : 'self_hosted';
}

export function maxBetaTenants(env: EdgeEnv): number {
 const parsed = Number(env.MAX_BETA_TENANTS);
 if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 10000) return Math.floor(parsed);
 return DEFAULT_MAX_BETA_TENANTS;
}

export function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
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

export function htmlResponse(html: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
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
    "default-src 'self'; connect-src 'self'; font-src https://fonts.gstatic.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; script-src 'self'; img-src 'self' data: https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://accounts.google.com https://accounts.zoho.com https://accounts.zoho.in https://accounts.zoho.eu https://accounts.zoho.com.au https://accounts.zoho.jp https://accounts.zoho.sa https://accounts.zohocloud.ca https://login.microsoftonline.com",
   ...extraHeaders
  }
 });
}

export function escapeHtml(value: string): string {
 return value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');
}

export function oauthError(error: string, description: string, status = 400): Response {
 return jsonResponse({ error, error_description: description }, status);
}

export function parseScopes(raw: string | null | undefined, fallbackAll = true): WorkEnvoyScope[] {
 const allowed = new Set<string>(SUPPORTED_SCOPES);
 if (!raw || !raw.trim()) return fallbackAll ? [...SUPPORTED_SCOPES] : [];
 const tokens = raw
  .trim()
  .split(/\s+/)
  .filter(t => allowed.has(t)) as WorkEnvoyScope[];
 const unique = [...new Set(tokens)];
 return unique.length > 0 ? unique : fallbackAll ? [...SUPPORTED_SCOPES] : [];
}

export function hasOnlySupportedScopes(raw: string): boolean {
 const allowed = new Set<string>(SUPPORTED_SCOPES);
 return raw
  .trim()
  .split(/\s+/)
  .filter(Boolean)
  .every(t => allowed.has(t));
}

export function appendParams(baseUri: string, params: Record<string, string | undefined>): string {
 const url = new URL(baseUri);
 for (const [key, value] of Object.entries(params)) {
  if (value !== undefined) url.searchParams.set(key, value);
 }
 return url.toString();
}

export async function parseBodyParams(request: Request): Promise<Record<string, string>> {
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

export function normalizeResource(raw: string | null | undefined): string | null {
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

export function isAllowedResource(rawResource: string, env: EdgeEnv): boolean {
 const normalized = normalizeResource(rawResource);
 if (!normalized) return false;
 const baseUrl = normalizedBaseUrl(env);
 return normalized === baseUrl || normalized === `${baseUrl}/mcp`;
}

export async function saveFamilyResource(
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

export async function getFamilyResource(env: EdgeEnv, familyId: string): Promise<string | null> {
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

export function capabilitiesFromForm(params: Record<string, string>): Capability[] {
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
