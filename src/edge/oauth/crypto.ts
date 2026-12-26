// OrbitDesk OAuth 2.1 pure cryptographic, PKCE S256, CSRF, cookie, origin, and rate-limit helpers.
// Zero Node-only imports (pure Web Crypto + URL + D1 prepared statements).

import { base64UrlEncode, randomToken, sha256Hex } from '../d1-store.js';
import type { EdgeEnv } from '../types.js';

export { base64UrlEncode, randomToken, sha256Hex };

export const SESSION_COOKIE_NAME = 'orbitdesk_session';
export const CSRF_COOKIE_NAME = 'orbitdesk_csrf';
export const CSRF_TTL_SECONDS = 15 * 60;
export const ANDROID_REDIRECT_URI = 'orbitdesk://auth';

export const REGISTER_RATE_LIMIT_MAX = 20;
export const LINK_RATE_LIMIT_MAX = 30;
export const TOKEN_RATE_LIMIT_MAX = 60;
export const REVOKE_RATE_LIMIT_MAX = 60;
export const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

const textEncoder = new TextEncoder();

export function normalizedBaseUrl(env: EdgeEnv): string {
 return env.ORBITDESK_BASE_URL.replace(/\/+$/, '');
}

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

export function parseCookieHeader(header: string | null): Record<string, string> {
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

export function sessionCookie(token: string, maxAgeSeconds: number, baseUrl: string): string {
 const secure = baseUrl.startsWith('https://') ? '; Secure' : '';
 return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
}

export function clearSessionCookieHeader(env: EdgeEnv): string {
 return sessionCookie('', 0, normalizedBaseUrl(env));
}

export function csrfCookie(token: string, baseUrl: string): string {
 const secure = baseUrl.startsWith('https://') ? '; Secure' : '';
 return `${CSRF_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/oauth; Max-Age=${CSRF_TTL_SECONDS}${secure}`;
}

export function verifyFormCsrf(request: Request, env: EdgeEnv, formToken: string | undefined): boolean {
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

export function sanitizeLoginHint(raw: string | null | undefined): string | undefined {
 const trimmed = (raw ?? '').trim();
 if (!trimmed || trimmed.length > 200) return undefined;
 return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : undefined;
}

export function requestClientKey(request: Request, fallback = 'anon'): string {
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

export async function checkRateLimit(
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
