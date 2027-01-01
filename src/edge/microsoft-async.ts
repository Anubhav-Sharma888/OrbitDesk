// Microsoft Graph / Outlook & Microsoft 365 async OAuth 2.0 + PKCE + Mail/Calendar client.
// Zero Node-only imports (pure Web Crypto + Fetch + URL — Workers-safe).
// Security invariants:
//  - Strict HTTPS SSRF host allowlist: ONLY login.microsoftonline.com and graph.microsoft.com.
//  - redirect: 'manual' on every outbound fetch (never follows cross-host redirects).
//  - Bounded 2 MB response reader and 12s timeout cap.
//  - createMicrosoftDraftAsync NEVER sends email; sendMicrosoftConfirmedMessageAsync is
//    exclusively invoked by human-confirmed executeConfirmedDraftSend().

import { AppError, type CalendarView } from '../shared/contracts.js';

export const MICROSOFT_AUTH_HOST = 'login.microsoftonline.com';
export const MICROSOFT_GRAPH_HOST = 'graph.microsoft.com';
const MICROSOFT_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  MICROSOFT_AUTH_HOST,
  MICROSOFT_GRAPH_HOST,
]);

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_BODY_CHARS = 16_000;
const MAX_SUBJECT_CHARS = 500;
const SAFE_TENANT_RE = /^[A-Za-z0-9.-]{2,128}$/;
const SAFE_MS_ID_RE = /^[A-Za-z0-9_=+.-]{1,512}$/;

export const MICROSOFT_DEFAULT_TENANT = 'common';
export const MICROSOFT_TENANT_OPTIONS = [
  { value: 'common', label: 'Any account (Personal + University / Work M365)' },
  { value: 'consumers', label: 'Personal Outlook / Hotmail / Live' },
  { value: 'organizations', label: 'University / Work Microsoft 365' },
] as const;

export const MICROSOFT_DEFAULT_SCOPES: readonly string[] = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'User.Read',
  'Mail.Read',
  'Mail.ReadWrite',
  'Calendars.Read',
];
export const MICROSOFT_SEND_SCOPE = 'Mail.Send';
export const MICROSOFT_CALENDAR_WRITE_SCOPE = 'Calendars.ReadWrite';

export interface MicrosoftTokenResult {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  tokenType: string;
  scopes: string[];
}

export interface MicrosoftProfile {
  id: string;
  displayName: string;
  email: string;
  userPrincipalName: string;
}

export interface MicrosoftMessageSummary {
  messageId: string;
  conversationId: string;
  subject: string;
  from: string;
  fromAddress: string;
  receivedAt: string;
  bodyPreview: string;
  isRead: boolean;
  hasAttachments: boolean;
}

export interface MicrosoftAttachmentMeta {
  id: string;
  name: string;
  contentType: string;
  size: number;
}

export interface MicrosoftMessageFull extends MicrosoftMessageSummary {
  to: string[];
  cc: string[];
  body: string;
  attachments: MicrosoftAttachmentMeta[];
}

export interface MicrosoftDraftRecord {
  id: string;
  conversationId: string;
  subject: string;
  to: string[];
  webLink?: string;
}

export function normalizeMicrosoftTenant(raw: unknown, fallback = MICROSOFT_DEFAULT_TENANT): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return fallback;
  if (cleaned === 'common' || cleaned === 'consumers' || cleaned === 'organizations') {
    return cleaned;
  }
  return SAFE_TENANT_RE.test(cleaned) && !cleaned.includes('..') ? cleaned : fallback;
}

export function assertMicrosoftUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError('BLOCKED_URL', 'Invalid Microsoft endpoint URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new AppError('BLOCKED_URL', 'Microsoft requests require clean HTTPS URLs');
  }
  if (!MICROSOFT_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new AppError('BLOCKED_URL', `Blocked non-Microsoft host: ${parsed.hostname}`);
  }
  return parsed;
}

function validateRedirectUri(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new AppError('INVALID_INPUT', 'Invalid Microsoft OAuth redirect URI');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError('INVALID_INPUT', 'Invalid Microsoft OAuth redirect URI');
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new AppError('INVALID_INPUT', 'Microsoft OAuth redirect URI must use HTTPS');
  }
  return parsed.toString();
}

function validateMicrosoftId(raw: unknown, label: string): string {
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (!val || !SAFE_MS_ID_RE.test(val) || val.includes('..') || val.includes('/') || val.includes('\\')) {
    throw new AppError('INVALID_INPUT', `Invalid Microsoft ${label}`);
  }
  return val;
}

function clampTimeout(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.min(Math.floor(timeoutMs), MAX_TIMEOUT_MS);
}

async function readBoundedText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let out = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          throw new AppError('RESPONSE_TOO_LARGE', 'Microsoft Graph response exceeded 2 MB limit');
        }
        out += decoder.decode(value, { stream: true });
      }
    }
    out += decoder.decode();
    return out;
  } finally {
    reader.releaseLock();
  }
}

async function msFetch(
  url: string,
  init: RequestInit,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<Response> {
  assertMicrosoftUrl(url);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), clampTimeout(options.timeoutMs));
  try {
    const resp = await fetchFn(url, {
      ...init,
      redirect: 'manual',
      signal: controller.signal,
    });
    if (resp.status >= 300 && resp.status < 400) {
      throw new AppError('BLOCKED_URL', 'Microsoft endpoint returned an unexpected redirect');
    }
    return resp;
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new AppError('PROVIDER_TIMEOUT', 'Microsoft Graph request timed out');
    }
    throw new AppError('PROVIDER_UNAVAILABLE', 'Could not reach Microsoft Graph');
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonSafe(resp: Response): Promise<Record<string, unknown>> {
  const text = await readBoundedText(resp);
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseScopes(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(/\s+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function extractGraphErrorMessage(data: Record<string, unknown>, fallback: string): string {
  const errObj = data.error;
  if (errObj && typeof errObj === 'object' && !Array.isArray(errObj)) {
    const msg = (errObj as Record<string, unknown>).message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 300);
  }
  if (typeof data.error_description === 'string' && data.error_description.trim()) {
    return data.error_description.trim().slice(0, 300);
  }
  if (typeof data.error === 'string' && data.error.trim()) {
    return data.error.trim().slice(0, 200);
  }
  return fallback;
}

export function buildMicrosoftAuthorizeUrl(options: {
  tenant?: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes?: readonly string[];
  loginHint?: string;
}): string {
  const tenant = normalizeMicrosoftTenant(options.tenant);
  const clientId = options.clientId.trim();
  if (!clientId) throw new AppError('SETUP_REQUIRED', 'MICROSOFT_CLIENT_ID is not configured.');
  const redirectUri = validateRedirectUri(options.redirectUri);
  const scopes = (options.scopes?.length ? options.scopes : MICROSOFT_DEFAULT_SCOPES).join(' ');
  const u = new URL(`https://${MICROSOFT_AUTH_HOST}/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`);
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_mode', 'query');
  u.searchParams.set('scope', scopes);
  u.searchParams.set('state', options.state);
  u.searchParams.set('code_challenge', options.codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('prompt', 'select_account');
  if (options.loginHint && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(options.loginHint.trim())) {
    u.searchParams.set('login_hint', options.loginHint.trim());
  }
  return u.toString();
}

export async function exchangeMicrosoftCodeAsync(options: {
  tenant?: string;
  clientId: string;
  clientSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<MicrosoftTokenResult> {
  const tenant = normalizeMicrosoftTenant(options.tenant);
  const body = new URLSearchParams({
    client_id: options.clientId.trim(),
    client_secret: options.clientSecret.trim(),
    grant_type: 'authorization_code',
    code: options.code.trim(),
    redirect_uri: validateRedirectUri(options.redirectUri),
    code_verifier: options.codeVerifier,
  });
  const resp = await msFetch(
    `https://${MICROSOFT_AUTH_HOST}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    },
    options
  );
  const data = await readJsonSafe(resp);
  if (!resp.ok || typeof data.access_token !== 'string' || !data.access_token) {
    const errMsg = extractGraphErrorMessage(data, `Microsoft token exchange failed (HTTP ${resp.status})`);
    throw new AppError('OAUTH_EXCHANGE_FAILED', errMsg);
  }
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : undefined,
    expiresIn: typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) ? data.expires_in : 3600,
    tokenType: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
    scopes: parseScopes(data.scope),
  };
}

export async function refreshMicrosoftTokenAsync(options: {
  tenant?: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  scopes?: readonly string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<MicrosoftTokenResult> {
  const tenant = normalizeMicrosoftTenant(options.tenant);
  const body = new URLSearchParams({
    client_id: options.clientId.trim(),
    client_secret: options.clientSecret.trim(),
    grant_type: 'refresh_token',
    refresh_token: options.refreshToken,
    ...(options.scopes?.length ? { scope: options.scopes.join(' ') } : {}),
  });
  const resp = await msFetch(
    `https://${MICROSOFT_AUTH_HOST}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    },
    options
  );
  const data = await readJsonSafe(resp);
  if (!resp.ok || typeof data.access_token !== 'string' || !data.access_token) {
    const errCode = typeof data.error === 'string' ? data.error : '';
    const errMsg = extractGraphErrorMessage(data, `Microsoft token refresh failed (HTTP ${resp.status})`);
    if (resp.status === 400 || resp.status === 401 || errCode === 'invalid_grant' || errCode === 'interaction_required') {
      throw new AppError('REAUTH_REQUIRED', `Outlook authorization expired — reconnect your account. (${errMsg})`);
    }
    throw new AppError('PROVIDER_UNAVAILABLE', errMsg);
  }
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : undefined,
    expiresIn: typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) ? data.expires_in : 3600,
    tokenType: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
    scopes: parseScopes(data.scope),
  };
}

export async function getMicrosoftProfileAsync(options: {
  accessToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<MicrosoftProfile> {
  const resp = await msFetch(
    `https://${MICROSOFT_GRAPH_HOST}/v1.0/me?$select=id,displayName,mail,userPrincipalName`,
    {
      method: 'GET',
      headers: {
        authorization: `Bearer ${options.accessToken}`,
        accept: 'application/json',
      },
    },
    options
  );
  const data = await readJsonSafe(resp);
  if (!resp.ok || typeof data.id !== 'string' || !data.id) {
    throw new AppError(
      resp.status === 401 ? 'REAUTH_REQUIRED' : 'PROVIDER_UNAVAILABLE',
      extractGraphErrorMessage(data, `Microsoft profile fetch failed (HTTP ${resp.status})`)
    );
  }
  const mail = typeof data.mail === 'string' ? data.mail.trim().toLowerCase() : '';
  const upn = typeof data.userPrincipalName === 'string' ? data.userPrincipalName.trim().toLowerCase() : '';
  const email = mail || upn;
  if (!email) {
    throw new AppError('INVALID_PROVIDER_RESPONSE', 'Microsoft profile did not include an email address.');
  }
  return {
    id: data.id,
    displayName: typeof data.displayName === 'string' && data.displayName.trim() ? data.displayName.trim() : email,
    email,
    userPrincipalName: upn || email,
  };
}

function formatRecipient(entry: unknown): { label: string; address: string } {
  if (!entry || typeof entry !== 'object') return { label: '', address: '' };
  const emailAddress = (entry as Record<string, unknown>).emailAddress;
  if (!emailAddress || typeof emailAddress !== 'object') return { label: '', address: '' };
  const ea = emailAddress as Record<string, unknown>;
  const name = typeof ea.name === 'string' ? ea.name.trim() : '';
  const address = typeof ea.address === 'string' ? ea.address.trim() : '';
  return {
    label: name && address ? `${name} <${address}>` : address || name,
    address,
  };
}

function extractRecipientList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const r = formatRecipient(item);
    if (r.address) out.push(r.address);
  }
  return out;
}

export async function listMicrosoftMessagesLiveAsync(options: {
  accessToken: string;
  q?: string;
  limit?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ messages: MicrosoftMessageSummary[]; count: number }> {
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 10), 25));
  const u = new URL(`https://${MICROSOFT_GRAPH_HOST}/v1.0/me/messages`);
  u.searchParams.set('$top', String(limit));
  u.searchParams.set(
    '$select',
    'id,conversationId,subject,from,receivedDateTime,bodyPreview,isRead,hasAttachments'
  );
  const headers: Record<string, string> = {
    authorization: `Bearer ${options.accessToken}`,
    accept: 'application/json',
  };
  const q = options.q?.trim();
  if (q) {
    const safeQ = q.replace(/"/g, '').slice(0, 120);
    u.searchParams.set('$search', `"${safeQ}"`);
    headers['ConsistencyLevel'] = 'eventual';
  } else {
    u.searchParams.set('$orderby', 'receivedDateTime desc');
  }
  const resp = await msFetch(u.toString(), { method: 'GET', headers }, options);
  const data = await readJsonSafe(resp);
  if (!resp.ok) {
    throw new AppError(
      resp.status === 401 ? 'REAUTH_REQUIRED' : resp.status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_UNAVAILABLE',
      extractGraphErrorMessage(data, `Outlook message list failed (HTTP ${resp.status})`)
    );
  }
  const value = Array.isArray(data.value) ? data.value : [];
  const messages: MicrosoftMessageSummary[] = value
    .map(raw => {
      const m = raw as Record<string, unknown>;
      const fromRec = formatRecipient(m.from);
      return {
        messageId: typeof m.id === 'string' ? m.id : '',
        conversationId: typeof m.conversationId === 'string' ? m.conversationId : '',
        subject: typeof m.subject === 'string' && m.subject.trim() ? m.subject.slice(0, MAX_SUBJECT_CHARS) : '(No subject)',
        from: fromRec.label,
        fromAddress: fromRec.address,
        receivedAt: typeof m.receivedDateTime === 'string' ? m.receivedDateTime : '',
        bodyPreview: typeof m.bodyPreview === 'string' ? m.bodyPreview.slice(0, 600) : '',
        isRead: Boolean(m.isRead),
        hasAttachments: Boolean(m.hasAttachments),
      };
    })
    .filter(m => Boolean(m.messageId));
  return { messages, count: messages.length };
}

export async function readMicrosoftMessageLiveAsync(options: {
  accessToken: string;
  messageId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<MicrosoftMessageFull> {
  const id = validateMicrosoftId(options.messageId, 'messageId');
  const u = new URL(`https://${MICROSOFT_GRAPH_HOST}/v1.0/me/messages/${encodeURIComponent(id)}`);
  u.searchParams.set(
    '$select',
    'id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview,body,isRead,hasAttachments'
  );
  u.searchParams.set('$expand', 'attachments($select=id,name,contentType,size)');
  const resp = await msFetch(
    u.toString(),
    {
      method: 'GET',
      headers: {
        authorization: `Bearer ${options.accessToken}`,
        accept: 'application/json',
        prefer: 'outlook.body-content-type="text"',
      },
    },
    options
  );
  const data = await readJsonSafe(resp);
  if (!resp.ok || typeof data.id !== 'string') {
    throw new AppError(
      resp.status === 401 ? 'REAUTH_REQUIRED' : resp.status === 404 ? 'NOT_FOUND' : 'PROVIDER_UNAVAILABLE',
      extractGraphErrorMessage(data, `Outlook message read failed (HTTP ${resp.status})`)
    );
  }
  const fromRec = formatRecipient(data.from);
  const bodyObj = data.body && typeof data.body === 'object' ? (data.body as Record<string, unknown>) : {};
  const rawBody = typeof bodyObj.content === 'string' ? bodyObj.content : '';
  const body = rawBody.replace(/\r\n?/g, '\n').slice(0, MAX_BODY_CHARS);
  const rawAtts = Array.isArray(data.attachments) ? data.attachments : [];
  const attachments: MicrosoftAttachmentMeta[] = rawAtts
    .map(raw => {
      const a = raw as Record<string, unknown>;
      return {
        id: typeof a.id === 'string' ? a.id : '',
        name: typeof a.name === 'string' ? a.name : 'attachment',
        contentType: typeof a.contentType === 'string' ? a.contentType : 'application/octet-stream',
        size: typeof a.size === 'number' && Number.isFinite(a.size) ? Math.max(0, Math.floor(a.size)) : 0,
      };
    })
    .filter(a => Boolean(a.id));
  return {
    messageId: data.id,
    conversationId: typeof data.conversationId === 'string' ? data.conversationId : data.id,
    subject: typeof data.subject === 'string' && data.subject.trim() ? data.subject.slice(0, MAX_SUBJECT_CHARS) : '(No subject)',
    from: fromRec.label,
    fromAddress: fromRec.address,
    to: extractRecipientList(data.toRecipients),
    cc: extractRecipientList(data.ccRecipients),
    receivedAt: typeof data.receivedDateTime === 'string' ? data.receivedDateTime : '',
    bodyPreview: typeof data.bodyPreview === 'string' ? data.bodyPreview.slice(0, 600) : '',
    body,
    isRead: Boolean(data.isRead),
    hasAttachments: Boolean(data.hasAttachments || attachments.length > 0),
    attachments,
  };
}

/**
 * Creates a draft in Outlook Drafts via POST /v1.0/me/messages.
 * Safety invariant: this function NEVER sends email!
 */
export async function createMicrosoftDraftAsync(options: {
  accessToken: string;
  to: readonly string[];
  cc?: readonly string[];
  subject: string;
  body: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<MicrosoftDraftRecord> {
  const cleanTo = options.to.map(x => x.trim()).filter(Boolean);
  if (cleanTo.length === 0) {
    throw new AppError('INVALID_INPUT', 'At least one recipient email is required to create an Outlook draft.');
  }
  const cleanCc = (options.cc ?? []).map(x => x.trim()).filter(Boolean);
  const subject = (options.subject.trim() || '(No subject)').slice(0, MAX_SUBJECT_CHARS);
  const body = options.body.slice(0, MAX_BODY_CHARS);

  const payload: Record<string, unknown> = {
    subject,
    body: { contentType: 'Text', content: body },
    toRecipients: cleanTo.map(address => ({ emailAddress: { address } })),
    ...(cleanCc.length ? { ccRecipients: cleanCc.map(address => ({ emailAddress: { address } })) } : {}),
  };

  const resp = await msFetch(
    `https://${MICROSOFT_GRAPH_HOST}/v1.0/me/messages`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
    options
  );
  const data = await readJsonSafe(resp);
  if (!resp.ok || typeof data.id !== 'string') {
    throw new AppError(
      resp.status === 401 ? 'REAUTH_REQUIRED' : resp.status === 403 ? 'INSUFFICIENT_SCOPE' : 'PROVIDER_UNAVAILABLE',
      extractGraphErrorMessage(data, `Outlook draft creation failed (HTTP ${resp.status})`)
    );
  }
  return {
    id: data.id,
    conversationId: typeof data.conversationId === 'string' ? data.conversationId : data.id,
    subject,
    to: cleanTo,
    ...(typeof data.webLink === 'string' && /^https:\/\//i.test(data.webLink) ? { webLink: data.webLink } : {}),
  };
}

/**
 * Sends a human-confirmed message via Microsoft Graph POST /v1.0/me/sendMail.
 * MUST ONLY be called from executeConfirmedDraftSend() after explicit owner confirmation.
 */
export async function sendMicrosoftConfirmedMessageAsync(options: {
  accessToken: string;
  to: readonly string[];
  subject: string;
  body: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ ok: true }> {
  const cleanTo = options.to.map(x => x.trim()).filter(Boolean);
  if (cleanTo.length === 0) {
    throw new AppError('INVALID_INPUT', 'At least one recipient email is required.');
  }
  const resp = await msFetch(
    `https://${MICROSOFT_GRAPH_HOST}/v1.0/me/sendMail`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        message: {
          subject: (options.subject.trim() || '(No subject)').slice(0, MAX_SUBJECT_CHARS),
          body: { contentType: 'Text', content: options.body.slice(0, MAX_BODY_CHARS) },
          toRecipients: cleanTo.map(address => ({ emailAddress: { address } })),
        },
        saveToSentItems: true,
      }),
    },
    options
  );
  if (!resp.ok) {
    const data = await readJsonSafe(resp);
    throw new AppError(
      resp.status === 401
        ? 'REAUTH_REQUIRED'
        : resp.status === 403
          ? 'INSUFFICIENT_SCOPE'
          : resp.status === 429
            ? 'PROVIDER_RATE_LIMITED'
            : 'PROVIDER_UNAVAILABLE',
      extractGraphErrorMessage(data, `Outlook send failed (HTTP ${resp.status})`)
    );
  }
  return { ok: true };
}

export async function listMicrosoftCalendarsAsync(options: {
  accessToken: string;
  connectionId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<CalendarView[]> {
  const resp = await msFetch(
    `https://${MICROSOFT_GRAPH_HOST}/v1.0/me/calendars?$select=id,name,canEdit,isDefaultCalendar`,
    {
      method: 'GET',
      headers: {
        authorization: `Bearer ${options.accessToken}`,
        accept: 'application/json',
      },
    },
    options
  );
  const data = await readJsonSafe(resp);
  if (!resp.ok) {
    throw new AppError(
      resp.status === 401 ? 'REAUTH_REQUIRED' : 'PROVIDER_UNAVAILABLE',
      extractGraphErrorMessage(data, `Outlook calendars fetch failed (HTTP ${resp.status})`)
    );
  }
  const rows = Array.isArray(data.value) ? data.value : [];
  return rows
    .map(raw => {
      const c = raw as Record<string, unknown>;
      const id = typeof c.id === 'string' ? c.id : '';
      const writable = c.canEdit === true;
      return {
        connectionId: options.connectionId,
        id,
        summary: typeof c.name === 'string' && c.name.trim() ? c.name.trim() : 'Outlook Calendar',
        accessRole: writable ? 'writer' : 'reader',
        writable,
      };
    })
    .filter(c => Boolean(c.id));
}
