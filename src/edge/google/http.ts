import { parseRetryAfter } from '../../ai/provider.js';
import { AppError, type Clock } from '../../shared/contracts.js';
import { base64UrlDecode, base64UrlEncode } from '../d1-store.js';

export const textEncoder = new TextEncoder();
export const textDecoder = new TextDecoder('utf-8');

export const defaultClock: Clock = {
 now: () => Date.now(),
 iso: () => new Date().toISOString()
};

const EDGE_OUTBOUND_HOSTS = new Set([
 'gmail.googleapis.com',
 'www.googleapis.com',
 'classroom.googleapis.com',
 'openidconnect.googleapis.com',
 'generativelanguage.googleapis.com',
 'api.groq.com',
 'api.openai.com',
 'api.anthropic.com',
 'openrouter.ai',
 'api.deepseek.com',
 'api.mistral.ai',
 'api.x.ai',
 'api.together.xyz',
 'api.fireworks.ai',
 'oauth2.googleapis.com',
 'tasks.googleapis.com',
 'docs.googleapis.com',
 'sheets.googleapis.com',
 'slides.googleapis.com',
 'people.googleapis.com'
]);

export function edgeOutboundUrlAllowed(raw: string): boolean {
 if (typeof raw !== 'string' || !/^https:\/\//i.test(raw)) return false;
 // Reject userinfo (@), explicit :port, and control characters before parsing.
 if (/[\r\n\0]/.test(raw)) return false;
 const match = raw.match(/^https:\/\/([^/:?#]+)(?:[/?#]|$)/i);
 if (!match) return false;
 const host = match[1].toLowerCase().replace(/\.$/, '');
 return EDGE_OUTBOUND_HOSTS.has(host);
}

function assertAllowedHost(url: string, requiredHost?: string): void {
 if (!edgeOutboundUrlAllowed(url)) {
  throw new AppError('BLOCKED_URL', 'Outbound requests are restricted to the documented provider endpoints');
 }
 if (requiredHost) {
  const host = url.match(/^https:\/\/([^/:?#]+)(?:[/?#]|$)/i)?.[1].toLowerCase().replace(/\.$/, '');
  if (host !== requiredHost) {
   throw new AppError('BLOCKED_URL', 'Outbound request host does not match the expected provider');
  }
 }
}

export async function edgeFetch(
 url: string,
 init: RequestInit,
 fetchImpl: typeof fetch = globalThis.fetch,
 requiredHost?: string
): Promise<Response> {
 assertAllowedHost(url, requiredHost);
 return fetchImpl(url, { ...init, redirect: 'manual' });
}

export function asObject(value: unknown, code = 'INVALID_PROVIDER_RESPONSE'): Record<string, unknown> {
 if (!value || typeof value !== 'object' || Array.isArray(value)) {
  throw new AppError(code, 'Provider returned an invalid response');
 }
 return value as Record<string, unknown>;
}

export function headersToRecord(headers: Headers): Record<string, string> {
 const out: Record<string, string> = {};
 headers.forEach((value, key) => {
  out[key] = value;
 });
 return out;
}

export async function readJsonSafe(response: Response): Promise<unknown> {
 const text = await response.text();
 if (!text) return null;
 try {
  return JSON.parse(text);
 } catch {
  return null;
 }
}

export async function runBounded<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
 const limit = Math.max(1, Math.min(Math.floor(concurrency), 10));
 const results: R[] = new Array(items.length);
 let nextIndex = 0;
 async function lane(): Promise<void> {
  while (nextIndex < items.length) {
   const current = nextIndex++;
   results[current] = await worker(items[current]);
  }
 }
 const workers = Array.from({ length: Math.min(limit, items.length) }, () => lane());
 await Promise.all(workers);
 return results;
}

export function decodeBase64UrlUtf8(data: string): string {
 return textDecoder.decode(base64UrlDecode(data));
}

export function encodeBase64Utf8(input: string): string {
 const bytes = textEncoder.encode(input);
 let binary = '';
 for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
 return btoa(binary);
}

export function encodeBase64UrlUtf8(input: string): string {
 return base64UrlEncode(textEncoder.encode(input));
}

export function headerSafe(value: string, field: string): string {
 if (/[\r\n\0]/.test(value)) {
  throw new AppError('INVALID_HEADER', `Invalid ${field} reply header`);
 }
 return value;
}

export function buildGoogleAuthUrl(options: {
 clientId: string;
 redirectUri: string;
 state: string;
 codeChallenge: string;
 scopes: string[];
 loginHint?: string;
 prompt?: string;
}): string {
 const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
 url.searchParams.set('client_id', options.clientId);
 url.searchParams.set('redirect_uri', options.redirectUri);
 url.searchParams.set('response_type', 'code');
 url.searchParams.set('scope', options.scopes.join(' '));
 url.searchParams.set('state', options.state);
 url.searchParams.set('code_challenge', options.codeChallenge);
 url.searchParams.set('code_challenge_method', 'S256');
 url.searchParams.set('access_type', 'offline');
 url.searchParams.set('include_granted_scopes', 'false');
 url.searchParams.set('prompt', options.prompt ?? 'consent select_account');
 if (options.loginHint && options.loginHint.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(options.loginHint)) {
  url.searchParams.set('login_hint', options.loginHint);
 }
 return url.toString();
}

export async function exchangeGoogleCode(options: {
 clientId: string;
 clientSecret: string;
 code: string;
 codeVerifier: string;
 redirectUri: string;
 fetchImpl?: typeof fetch;
}): Promise<{ accessToken: string; refreshToken?: string; expiresIn: number; scopes: string[]; idToken?: string }> {
 const body = new URLSearchParams({
  client_id: options.clientId,
  client_secret: options.clientSecret,
  code: options.code,
  code_verifier: options.codeVerifier,
  redirect_uri: options.redirectUri,
  grant_type: 'authorization_code'
 });
 let response: Response;
 try {
  response = await edgeFetch(
   'https://oauth2.googleapis.com/token',
   {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
   },
   options.fetchImpl,
   'oauth2.googleapis.com'
  );
 } catch {
  throw new AppError('PROVIDER_UNAVAILABLE', 'Google token exchange failed');
 }
 if (response.status !== 200) {
  throw new AppError('OAUTH_EXCHANGE_FAILED', 'Google token exchange was rejected');
 }
 const data = asObject(await readJsonSafe(response));
 if (typeof data.access_token !== 'string' || !data.access_token) {
  throw new AppError('OAUTH_EXCHANGE_FAILED', 'Google did not return an access token');
 }
 const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
 const scopes = typeof data.scope === 'string' && data.scope.trim() ? data.scope.trim().split(/\s+/) : [];
 return {
  accessToken: data.access_token,
  ...(typeof data.refresh_token === 'string' && data.refresh_token ? { refreshToken: data.refresh_token } : {}),
  expiresIn,
  scopes,
  ...(typeof data.id_token === 'string' && data.id_token ? { idToken: data.id_token } : {})
 };
}

export async function refreshGoogleToken(options: {
 clientId: string;
 clientSecret: string;
 refreshToken: string;
 fetchImpl?: typeof fetch;
}): Promise<{ accessToken: string; expiresIn: number; scopes?: string[] }> {
 const body = new URLSearchParams({
  client_id: options.clientId,
  client_secret: options.clientSecret,
  refresh_token: options.refreshToken,
  grant_type: 'refresh_token'
 });
 let response: Response;
 try {
  response = await edgeFetch(
   'https://oauth2.googleapis.com/token',
   {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
   },
   options.fetchImpl,
   'oauth2.googleapis.com'
  );
 } catch (err) {
  if (err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') throw err;
  throw new AppError('PROVIDER_UNAVAILABLE', 'Google token refresh failed');
 }
 if (response.status !== 200) {
  throw new AppError('REAUTH_REQUIRED', 'Google access expired; reconnect this account');
 }
 const data = asObject(await readJsonSafe(response));
 if (typeof data.access_token !== 'string' || !data.access_token) {
  throw new AppError('REAUTH_REQUIRED', 'Google did not return a refreshed access token');
 }
 const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
 const scopes = typeof data.scope === 'string' && data.scope.trim() ? data.scope.trim().split(/\s+/) : undefined;
 return {
  accessToken: data.access_token,
  expiresIn,
  ...(scopes ? { scopes } : {})
 };
}

export async function fetchGoogleIdentity(
 accessToken: string,
 fetchImpl?: typeof fetch
): Promise<{ sub: string; email: string; emailVerified: boolean; name?: string }> {
 let response: Response;
 try {
  response = await edgeFetch(
   'https://openidconnect.googleapis.com/v1/userinfo',
   {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` }
   },
   fetchImpl,
   'openidconnect.googleapis.com'
  );
 } catch {
  throw new AppError('IDENTITY_UNVERIFIED', 'Google identity lookup failed');
 }
 if (response.status !== 200) {
  throw new AppError('IDENTITY_UNVERIFIED', 'Google identity could not be verified');
 }
 const data = asObject(await readJsonSafe(response));
 return {
  sub: typeof data.sub === 'string' ? data.sub : '',
  email: typeof data.email === 'string' ? data.email.toLowerCase() : '',
  emailVerified: data.email_verified === true,
  ...(typeof data.name === 'string' && data.name ? { name: data.name } : {})
 };
}

export async function googleGetJson(
 url: string,
 accessToken: string,
 requiredHost: string,
 fetchImpl?: typeof fetch
): Promise<Record<string, unknown>> {
 const response = await edgeFetch(
  url,
  {
   method: 'GET',
   headers: { Authorization: `Bearer ${accessToken}` }
  },
  fetchImpl,
  requiredHost
 );
 if (response.status === 429) {
  throw new AppError(
   'PROVIDER_RATE_LIMITED',
   'Google rate limit reached; retry shortly',
   parseRetryAfter(headersToRecord(response.headers))
  );
 }
 if (response.status === 401 || response.status === 403) {
  throw new AppError('REAUTH_REQUIRED', 'Google rejected access for this account');
 }
 if (response.status === 404) {
  throw new AppError('NOT_FOUND', 'Requested Google resource was not found');
 }
 if (response.status !== 200) {
  throw new AppError('PROVIDER_UNAVAILABLE', 'Google provider request failed');
 }
 return asObject(await readJsonSafe(response));
}

export async function revokeGoogleTokenAsync(
 token: string,
 fetchImpl?: typeof fetch
): Promise<{ revoked: boolean }> {
 const trimmed = String(token ?? '').trim();
 if (!trimmed || /[\r\n]/.test(trimmed)) return { revoked: false };
 try {
  const response = await edgeFetch(
   'https://oauth2.googleapis.com/revoke',
   {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: trimmed }).toString()
   },
   fetchImpl,
   'oauth2.googleapis.com'
  );
  // Google returns 200 on success and 400 if token is already expired/revoked.
  if (response.status === 200 || response.status === 400) return { revoked: true };
  return { revoked: false };
 } catch {
  return { revoked: false };
 }
}

export async function googleGetJsonBounded(
 url: string,
 accessToken: string,
 requiredHost: string,
 maxBytes: number,
 fetchImpl?: typeof fetch
): Promise<Record<string, unknown>> {
 const response = await edgeFetch(
  url,
  {
   method: 'GET',
   headers: { Authorization: `Bearer ${accessToken}` }
  },
  fetchImpl,
  requiredHost
 );
 if (response.status === 429) {
  throw new AppError(
   'PROVIDER_RATE_LIMITED',
   'Google rate limit reached; retry shortly',
   parseRetryAfter(headersToRecord(response.headers))
  );
 }
 if (response.status === 401 || response.status === 403) {
  throw new AppError('REAUTH_REQUIRED', 'Google rejected access for this account');
 }
 if (response.status === 404) {
  throw new AppError('NOT_FOUND', 'Requested Google resource was not found');
 }
 if (response.status !== 200) {
  throw new AppError('PROVIDER_UNAVAILABLE', 'Google provider request failed');
 }
 const rawContentLength = response.headers.get('content-length');
 if (rawContentLength !== null && /^\d+$/.test(rawContentLength.trim())) {
  const contentLength = Number(rawContentLength.trim());
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
   await response.body?.cancel('attachment response exceeds size limit').catch(() => undefined);
   throw new AppError('ATTACHMENT_TOO_LARGE', 'Attachment exceeds the 2 MB limit');
  }
 }
 let text: string;
 if (response.body) {
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
   const { done, value } = await reader.read();
   if (done) break;
   if (!value) continue;
   totalBytes += value.byteLength;
   if (totalBytes > maxBytes) {
    await reader.cancel('attachment response exceeds size limit').catch(() => undefined);
    throw new AppError('ATTACHMENT_TOO_LARGE', 'Attachment exceeds the 2 MB limit');
   }
   chunks.push(value);
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
   combined.set(chunk, offset);
   offset += chunk.byteLength;
  }
  text = textDecoder.decode(combined);
 } else {
  text = await response.text();
  if (text.length > maxBytes || textEncoder.encode(text).byteLength > maxBytes) {
   throw new AppError('ATTACHMENT_TOO_LARGE', 'Attachment exceeds the 2 MB limit');
  }
 }
 if (!text) return asObject(null);
 try {
  return asObject(JSON.parse(text));
 } catch {
  return asObject(null);
 }
}

export function safeResourceId(id: string, label: string, allowAtDefault = false): string {
 const trimmed = String(id ?? '').trim();
 if (allowAtDefault && trimmed === '@default') return '@default';
 if (!trimmed || trimmed.length > 200 || !/^[A-Za-z0-9_.:-]+$/.test(trimmed) || trimmed.includes('..')) {
  throw new AppError('INVALID_INPUT', `Invalid ${label} identifier`);
 }
 return trimmed;
}

export async function googleWriteJson(
 url: string,
 method: 'POST' | 'PATCH',
 accessToken: string,
 requiredHost: string,
 body: Record<string, unknown>,
 fetchImpl?: typeof fetch
): Promise<Record<string, unknown>> {
 const response = await edgeFetch(
  url,
  {
   method,
   headers: {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json'
   },
   body: JSON.stringify(body)
  },
  fetchImpl,
  requiredHost
 );
 if (response.status === 429) {
  throw new AppError(
   'PROVIDER_RATE_LIMITED',
   'Google rate limit reached; retry shortly',
   parseRetryAfter(headersToRecord(response.headers))
  );
 }
 if (response.status === 401 || response.status === 403) {
  throw new AppError('REAUTH_REQUIRED', 'Google rejected access for this account');
 }
 if (response.status === 404) {
  throw new AppError('NOT_FOUND', 'Requested Google resource was not found');
 }
 if (response.status !== 200 && response.status !== 201) {
  throw new AppError('PROVIDER_UNAVAILABLE', 'Google provider write failed');
 }
 return asObject(await readJsonSafe(response));
}
