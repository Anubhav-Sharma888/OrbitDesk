import { ANTHROPIC_DEFAULT_MODEL, ANTHROPIC_VERSION } from '../ai/anthropic.js';
import {
 DEFAULT_GEMINI_MODEL,
 classifyGeminiHttp400,
 toGeminiFunctionDeclarations
} from '../ai/gemini.js';
import {
 AI_MODEL_PATTERN,
 PROVIDER_CATALOG,
 clampMaxOutputTokens,
 extractAnthropicUsage,
 extractGeminiUsage,
 extractOpenAiUsage,
 parseApiKeyPool,
 parseRetryAfter,
 parseToolArgs,
 runWithKeyPoolFailover,
 sanitizeAiStatusError,
 validateCustomBaseUrl,
 type AiMessage,
 type AiProviderId,
 type AiToolCall,
 type AiToolDefinition,
 type AiTurnResponse
} from '../ai/provider.js';
import {
 assertCalendarOwnership,
 safeHttpsLink,
 type CalendarEvent,
 type CalendarTime,
 type ManagedCalendarEvent
} from '../providers/google-calendar.js';
import { AppError, type CalendarView, type Clock, type SourceItem } from '../shared/contracts.js';
import { providerId, sourceConnectionId } from '../tasks/correlate.js';
import { classroomDue } from '../tasks/deadlines.js';
import {
 MAX_RAW_ATTACHMENT_BYTES,
 decodeAttachmentPayload,
 extractAttachmentManifest,
 type DecodedAttachmentResult,
 type GmailAttachmentMeta
} from './attachments.js';
import { base64UrlDecode, base64UrlEncode } from './d1-store.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

const defaultClock: Clock = {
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

async function edgeFetch(
 url: string,
 init: RequestInit,
 fetchImpl: typeof fetch = globalThis.fetch,
 requiredHost?: string
): Promise<Response> {
 assertAllowedHost(url, requiredHost);
 return fetchImpl(url, { ...init, redirect: 'manual' });
}

function asObject(value: unknown, code = 'INVALID_PROVIDER_RESPONSE'): Record<string, unknown> {
 if (!value || typeof value !== 'object' || Array.isArray(value)) {
  throw new AppError(code, 'Provider returned an invalid response');
 }
 return value as Record<string, unknown>;
}

function headersToRecord(headers: Headers): Record<string, string> {
 const out: Record<string, string> = {};
 headers.forEach((value, key) => {
  out[key] = value;
 });
 return out;
}

async function readJsonSafe(response: Response): Promise<unknown> {
 const text = await response.text();
 if (!text) return null;
 try {
  return JSON.parse(text);
 } catch {
  return null;
 }
}

async function runBounded<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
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

function decodeBase64UrlUtf8(data: string): string {
 return textDecoder.decode(base64UrlDecode(data));
}

function encodeBase64Utf8(input: string): string {
 const bytes = textEncoder.encode(input);
 let binary = '';
 for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
 return btoa(binary);
}

function encodeBase64UrlUtf8(input: string): string {
 return base64UrlEncode(textEncoder.encode(input));
}

function headerSafe(value: string, field: string): string {
 if (/[\r\n\0]/.test(value)) {
  throw new AppError('INVALID_HEADER', `Invalid ${field} reply header`);
 }
 return value;
}

function foldWords(prefix: string, tokens: string[], limit = 998): string {
 const lines: string[] = [];
 let current = prefix;
 for (const token of tokens) {
  if (current === prefix) {
   current += token;
  } else if (current.length + 1 + token.length <= limit) {
   current += ' ' + token;
  } else {
   lines.push(current);
   current = ' ' + token;
  }
 }
 lines.push(current);
 return lines.join('\r\n');
}

function encodeMimeSubject(subject: string, forceReplyPrefix = true): string {
 const safe = headerSafe(subject, 'subject');
 const prefixed = forceReplyPrefix && !/^re:/i.test(safe.trim()) ? `Re: ${safe}` : safe;
 const bytes = textEncoder.encode(prefixed);
 const chunks: string[] = [];
 let offset = 0;
 while (offset < bytes.length) {
  // Keep each UTF-8 encoded-word well below RFC 2047 75-char limit and never split code points.
  let end = Math.min(offset + 30, bytes.length);
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  if (end === offset) end = Math.min(offset + 4, bytes.length);
  let binary = '';
  for (let i = offset; i < end; i++) binary += String.fromCharCode(bytes[i]);
  chunks.push(`=?UTF-8?B?${btoa(binary)}?=`);
  offset = end;
 }
 return foldWords('Subject: ', chunks, 998);
}

function extractMimeText(payload: Record<string, unknown>): string {
 const plain: string[] = [];
 const html: string[] = [];
 let visited = 0;
 let plainTotal = 0;
 let htmlTotal = 0;

 const visit = (part: Record<string, unknown>, depth: number): void => {
  if (depth > 20 || ++visited > 100) return;
  if (typeof part.filename === 'string' && part.filename) return;
  const mime = String(part.mimeType ?? '').toLowerCase();
  const body = part.body === undefined ? {} : asObject(part.body);
  if ((mime === 'text/plain' || mime === 'text/html') && typeof body.data === 'string' && !body.attachmentId) {
   if (body.data.length > 1000000) {
    throw new AppError('IMPORT_MESSAGE_LIMIT', 'This message body exceeds local import limits');
   }
   let value: string;
   try {
    value = decodeBase64UrlUtf8(body.data);
   } catch {
    throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google returned invalid message text');
   }
   const budget = 16000 - (mime === 'text/plain' ? plainTotal : htmlTotal);
   value = value.slice(0, Math.max(0, budget));
   if (mime === 'text/plain') {
    plainTotal += value.length;
    plain.push(value);
   } else {
    htmlTotal += value.length;
    html.push(value);
   }
  }
  if (Array.isArray(part.parts)) {
   for (const child of part.parts) {
    visit(asObject(child), depth + 1);
   }
  }
 };

 visit(payload, 0);
 if (plain.length > 0) return plain.join('\n').slice(0, 16000);
 return html
  .join('\n')
  .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi, ' $1 ')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, x => {
   const table: Record<string, string> = {
    '&nbsp;': ' ',
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'"
   };
   return table[x] ?? x;
  })
  .replace(/[ \t]+/g, ' ')
  .trim()
  .slice(0, 16000);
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

async function googleGetJson(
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

export async function syncGmailAsync(options: {
 connectionId: string;
 accessToken: string;
 maxMessages?: number;
 maxPages?: number;
 concurrency?: number;
 query?: string;
 clock?: Clock;
 fetchImpl?: typeof fetch;
}): Promise<{ items: SourceItem[]; historyId?: string }> {
 sourceConnectionId(options.connectionId);
 const clock = options.clock ?? defaultClock;
 const maxMessages = Math.max(1, Math.min(Math.floor(options.maxMessages ?? 20), 100));
 const maxPages = Math.max(1, Math.min(Math.floor(options.maxPages ?? 5), 10));
 const concurrency = options.concurrency ?? 6;
 const query = options.query ?? 'newer_than:30d';

 const profileData = await googleGetJson(
  'https://gmail.googleapis.com/gmail/v1/users/me/profile',
  options.accessToken,
  'gmail.googleapis.com',
  options.fetchImpl
 );
 const historyId =
  typeof profileData.historyId === 'string' && profileData.historyId.length <= 200
   ? profileData.historyId
   : undefined;

 const seenIds = new Set<string>();
 const messageIds: string[] = [];
 let pageToken: string | undefined;
 for (let page = 0; page < maxPages && messageIds.length < maxMessages; page++) {
  const remaining = maxMessages - messageIds.length;
  const pageSize = Math.max(1, Math.min(remaining, 100));
  const listUrl =
   `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${pageSize}&q=${encodeURIComponent(query)}` +
   (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
  const listData = await googleGetJson(
   listUrl,
   options.accessToken,
   'gmail.googleapis.com',
   options.fetchImpl
  );
  const rawMessages = Array.isArray(listData.messages) ? listData.messages : [];
  for (const m of rawMessages) {
   if (messageIds.length >= maxMessages) break;
   const id = providerId(String(asObject(m).id ?? ''));
   if (!seenIds.has(id)) {
    seenIds.add(id);
    messageIds.push(id);
   }
  }
  const next = typeof listData.nextPageToken === 'string' && listData.nextPageToken ? listData.nextPageToken : undefined;
  if (!next || next === pageToken) break;
  pageToken = next;
 }

 const items = await runBounded(messageIds, concurrency, async id => {
  const data = await googleGetJson(
   `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`,
   options.accessToken,
   'gmail.googleapis.com',
   options.fetchImpl
  );
  if (data.id !== id) {
   throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google returned a different message');
  }
  const payload = data.payload === undefined ? {} : asObject(data.payload);
  const headers = Array.isArray(payload.headers) ? payload.headers : [];
  const header = (name: string): string => {
   const found = headers.map(h => asObject(h)).find(h => String(h.name).toLowerCase() === name);
   return typeof found?.value === 'string' ? found.value.slice(0, 2000) : '';
  };
  const ms =
   typeof data.internalDate === 'string' && /^\d{1,16}$/.test(data.internalDate)
    ? Number(data.internalDate)
    : NaN;
  const receivedAt =
   Number.isFinite(ms) && Number.isFinite(new Date(ms).getTime()) ? new Date(ms).toISOString() : clock.iso();
  return {
   connectionId: options.connectionId,
   id,
   type: 'gmail' as const,
   title: (header('subject') || '(No subject)').slice(0, 3000),
   text: extractMimeText(payload),
   receivedAt,
   updatedAt: clock.iso(),
   sender: header('from'),
   threadId: typeof data.threadId === 'string' ? providerId(data.threadId) : id,
   rfcMessageId: header('message-id'),
   references: header('references')
  };
 });

 return { items, ...(historyId ? { historyId } : {}) };
}

// Strictly read-only Google Classroom sync (GET only; never mutates coursework or submissions).
export async function syncClassroomAsync(options: {
 connectionId: string;
 accessToken: string;
 maxCourses?: number;
 maxCourseworkPerCourse?: number;
 maxPages?: number;
 concurrency?: number;
 clock?: Clock;
 fetchImpl?: typeof fetch;
}): Promise<{ items: (SourceItem & { submissionError?: boolean })[] }> {
 sourceConnectionId(options.connectionId);
 const clock = options.clock ?? defaultClock;
 const maxCourses = Math.max(1, Math.min(Math.floor(options.maxCourses ?? 20), 50));
 const maxWork = Math.max(1, Math.min(Math.floor(options.maxCourseworkPerCourse ?? 20), 100));
 const maxPages = Math.max(1, Math.min(Math.floor(options.maxPages ?? 5), 10));
 const concurrency = options.concurrency ?? 6;

 const seenCourses = new Set<string>();
 const courseIds: string[] = [];
 let coursePageToken: string | undefined;
 for (let page = 0; page < maxPages && courseIds.length < maxCourses; page++) {
  const remaining = maxCourses - courseIds.length;
  const pageSize = Math.max(1, Math.min(remaining, 100));
  const coursesUrl =
   `https://classroom.googleapis.com/v1/courses?studentId=me&courseStates=ACTIVE&pageSize=${pageSize}` +
   (coursePageToken ? `&pageToken=${encodeURIComponent(coursePageToken)}` : '');
  const coursesData = await googleGetJson(
   coursesUrl,
   options.accessToken,
   'classroom.googleapis.com',
   options.fetchImpl
  );
  const rawCourses = Array.isArray(coursesData.courses) ? coursesData.courses : [];
  for (const raw of rawCourses) {
   if (courseIds.length >= maxCourses) break;
   const c = asObject(raw);
   if (c.courseState !== undefined && c.courseState !== 'ACTIVE') continue;
   const cid = providerId(String(c.id ?? ''));
   if (!seenCourses.has(cid)) {
    seenCourses.add(cid);
    courseIds.push(cid);
   }
  }
  const next = typeof coursesData.nextPageToken === 'string' && coursesData.nextPageToken ? coursesData.nextPageToken : undefined;
  if (!next || next === coursePageToken) break;
  coursePageToken = next;
 }

 const perCourseItems = await runBounded(courseIds, concurrency, async courseId => {
  const published: Record<string, unknown>[] = [];
  const seenWork = new Set<string>();
  let workPageToken: string | undefined;
  for (let page = 0; page < maxPages && published.length < maxWork; page++) {
   const remaining = maxWork - published.length;
   const pageSize = Math.max(1, Math.min(remaining, 100));
   const workUrl =
    `https://classroom.googleapis.com/v1/courses/${courseId}/courseWork?courseWorkStates=PUBLISHED&pageSize=${pageSize}` +
    (workPageToken ? `&pageToken=${encodeURIComponent(workPageToken)}` : '');
   const workData = await googleGetJson(
    workUrl,
    options.accessToken,
    'classroom.googleapis.com',
    options.fetchImpl
   );
   const rawWork = Array.isArray(workData.courseWork) ? workData.courseWork : [];
   for (const raw of rawWork) {
    if (published.length >= maxWork) break;
    const w = asObject(raw);
    if (w.state !== 'PUBLISHED') continue;
    const wid = providerId(String(w.id ?? ''));
    if (!seenWork.has(wid)) {
     seenWork.add(wid);
     published.push(w);
    }
   }
   const next = typeof workData.nextPageToken === 'string' && workData.nextPageToken ? workData.nextPageToken : undefined;
   if (!next || next === workPageToken) break;
   workPageToken = next;
  }

   // Batch-fetch all student submissions for the course in ONE subrequest (instead of N)
   // so Cloudflare Workers stays well inside its free-tier 50-subrequest limit.
   const submissionByWorkId = new Map<string, string>();
   let submissionError = false;
   if (published.length > 0) {
    try {
     const subData = await googleGetJson(
      `https://classroom.googleapis.com/v1/courses/${courseId}/courseWork/-/studentSubmissions?userId=me&pageSize=100`,
      options.accessToken,
      'classroom.googleapis.com',
      options.fetchImpl
     );
     const subs = Array.isArray(subData.studentSubmissions) ? subData.studentSubmissions : [];
     for (const s of subs) {
      const sub = asObject(s);
      const cwId = typeof sub.courseWorkId === 'string' ? sub.courseWorkId : '';
      if (
       cwId &&
       typeof sub.state === 'string' &&
       ['NEW', 'CREATED', 'TURNED_IN', 'RETURNED', 'RECLAIMED_BY_STUDENT'].includes(sub.state)
      ) {
       submissionByWorkId.set(cwId, sub.state);
      }
     }
    } catch (error) {
     if (error instanceof AppError && error.code === 'REAUTH_REQUIRED') throw error;
     submissionError = true;
    }
   }

   return published.map(w => {
    const id = providerId(String(w.id ?? ''));
    if (w.courseId !== undefined && w.courseId !== courseId) {
     throw new AppError('INVALID_PROVIDER_RESPONSE', 'Classroom returned coursework from another course');
    }
    if (typeof w.title !== 'string' || !w.title) {
     throw new AppError('INVALID_PROVIDER_RESPONSE', 'Classroom returned coursework without a title');
    }
    const stamp = (v: unknown) =>
     typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : clock.iso();
    const submissionState = submissionByWorkId.get(id);
    return {
     connectionId: options.connectionId,
     id,
     type: 'classroom' as const,
     courseId,
     courseworkId: id,
     title: w.title.slice(0, 3000),
     text: typeof w.description === 'string' ? w.description.slice(0, 16000) : '',
     officialDue: classroomDue(w.dueDate, w.dueTime),
     receivedAt: stamp(w.creationTime),
     updatedAt: stamp(w.updateTime),
     ...(typeof w.alternateLink === 'string' ? { url: w.alternateLink.slice(0, 2000) } : {}),
     ...(submissionState ? { submissionState } : {}),
     ...(submissionError ? { submissionError: true } : {})
    };
   });
 });

 return { items: perCourseItems.flat() };
}

export interface ClassroomMaterial {
 kind: 'driveFile' | 'link' | 'form' | 'youtubeVideo';
 title: string;
 url?: string;
 id?: string;
}

export interface LiveClassroomItem {
 connectionId: string;
 courseId: string;
 courseName: string;
 courseworkId: string;
 title: string;
 description: string;
 due?: { kind: 'unknown' } | { kind: 'date'; date: string } | { kind: 'instant'; at: string; zone: string };
 materials: ClassroomMaterial[];
 submissionState?: 'NEW' | 'CREATED' | 'TURNED_IN' | 'RETURNED' | 'RECLAIMED_BY_STUDENT';
 late?: boolean;
 url: string;
}

const CLASSROOM_SUBMISSION_STATES = new Set<
 'NEW' | 'CREATED' | 'TURNED_IN' | 'RETURNED' | 'RECLAIMED_BY_STUDENT'
>(['NEW', 'CREATED', 'TURNED_IN', 'RETURNED', 'RECLAIMED_BY_STUDENT']);

function extractClassroomMaterials(raw: unknown): ClassroomMaterial[] {
 if (!Array.isArray(raw)) return [];
 const out: ClassroomMaterial[] = [];
 for (const entry of raw.slice(0, 50)) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
  const item = entry as Record<string, unknown>;
  if (item.driveFile && typeof item.driveFile === 'object' && !Array.isArray(item.driveFile)) {
   const shared = item.driveFile as Record<string, unknown>;
   const file =
    shared.driveFile && typeof shared.driveFile === 'object' && !Array.isArray(shared.driveFile)
     ? (shared.driveFile as Record<string, unknown>)
     : undefined;
   if (!file) continue;
   const url = safeHttpsLink(file.alternateLink);
   const id = typeof file.id === 'string' && file.id ? file.id.slice(0, 500) : undefined;
   const title = typeof file.title === 'string' && file.title.trim() ? file.title.trim().slice(0, 500) : 'Drive file';
   out.push({ kind: 'driveFile', title, ...(id ? { id } : {}), ...(url ? { url } : {}) });
  } else if (item.link && typeof item.link === 'object' && !Array.isArray(item.link)) {
   const link = item.link as Record<string, unknown>;
   const url = safeHttpsLink(link.url);
   const title = typeof link.title === 'string' && link.title.trim() ? link.title.trim().slice(0, 500) : url ?? 'Link';
   out.push({ kind: 'link', title, ...(url ? { url } : {}) });
  } else if (item.form && typeof item.form === 'object' && !Array.isArray(item.form)) {
   const form = item.form as Record<string, unknown>;
   const url = safeHttpsLink(form.formUrl);
   const title = typeof form.title === 'string' && form.title.trim() ? form.title.trim().slice(0, 500) : 'Form';
   out.push({ kind: 'form', title, ...(url ? { url } : {}) });
  } else if (item.youtubeVideo && typeof item.youtubeVideo === 'object' && !Array.isArray(item.youtubeVideo)) {
   const video = item.youtubeVideo as Record<string, unknown>;
   const url = safeHttpsLink(video.alternateLink);
   const id = typeof video.id === 'string' && video.id ? video.id.slice(0, 500) : undefined;
   const title =
    typeof video.title === 'string' && video.title.trim() ? video.title.trim().slice(0, 500) : 'YouTube video';
   out.push({ kind: 'youtubeVideo', title, ...(id ? { id } : {}), ...(url ? { url } : {}) });
  }
 }
 return out;
}

// Strictly read-only full-context Classroom query (GET only; never mutates coursework or submissions).
export async function listClassroomLiveAsync(options: {
 accessToken: string;
 connectionId: string;
 maxCourses?: number;
 maxCourseworkPerCourse?: number;
 courseQuery?: string;
 fetchImpl?: typeof fetch;
}): Promise<LiveClassroomItem[]> {
 sourceConnectionId(options.connectionId);
 const maxCourses = Math.max(1, Math.min(Math.floor(Number.isFinite(options.maxCourses) ? options.maxCourses! : 10), 25));
 const maxWork = Math.max(1, Math.min(Math.floor(Number.isFinite(options.maxCourseworkPerCourse) ? options.maxCourseworkPerCourse! : 15), 50));
 const courseQuery = options.courseQuery?.trim().toLowerCase() ?? '';
 const maxPages = 3;

 const seenCourses = new Set<string>();
 const courses: { id: string; name: string }[] = [];
 let coursePageToken: string | undefined;
 for (let page = 0; page < maxPages && courses.length < maxCourses; page++) {
  const pageSize = courseQuery ? 100 : Math.max(1, Math.min(maxCourses - courses.length, 100));
  const coursesUrl =
   `https://classroom.googleapis.com/v1/courses?studentId=me&courseStates=ACTIVE&pageSize=${pageSize}` +
   (coursePageToken ? `&pageToken=${encodeURIComponent(coursePageToken)}` : '');
  const coursesData = await googleGetJson(
   coursesUrl,
   options.accessToken,
   'classroom.googleapis.com',
   options.fetchImpl
  );
  const rawCourses = Array.isArray(coursesData.courses) ? coursesData.courses : [];
  for (const raw of rawCourses) {
   if (courses.length >= maxCourses) break;
   const c = asObject(raw);
   if (c.courseState !== undefined && c.courseState !== 'ACTIVE') continue;
   const cid = providerId(String(c.id ?? ''));
   if (seenCourses.has(cid)) continue;
   const courseName = typeof c.name === 'string' && c.name.trim() ? c.name.trim().slice(0, 500) : cid;
   if (courseQuery && !courseName.toLowerCase().includes(courseQuery)) continue;
   seenCourses.add(cid);
   courses.push({ id: cid, name: courseName });
  }
  const next =
   typeof coursesData.nextPageToken === 'string' && coursesData.nextPageToken
    ? coursesData.nextPageToken
    : undefined;
  if (!next || next === coursePageToken) break;
  coursePageToken = next;
 }

 const perCourse = await runBounded(courses, 4, async course => {
  const published: Record<string, unknown>[] = [];
  const seenWork = new Set<string>();
  let workPageToken: string | undefined;
  for (let page = 0; page < maxPages && published.length < maxWork; page++) {
   const pageSize = Math.max(1, Math.min(maxWork - published.length, 100));
   const workUrl =
    `https://classroom.googleapis.com/v1/courses/${course.id}/courseWork?courseWorkStates=PUBLISHED&pageSize=${pageSize}` +
    (workPageToken ? `&pageToken=${encodeURIComponent(workPageToken)}` : '');
   const workData = await googleGetJson(
    workUrl,
    options.accessToken,
    'classroom.googleapis.com',
    options.fetchImpl
   );
   const rawWork = Array.isArray(workData.courseWork) ? workData.courseWork : [];
   for (const raw of rawWork) {
    if (published.length >= maxWork) break;
    const w = asObject(raw);
    if (w.state !== 'PUBLISHED') continue;
    const wid = providerId(String(w.id ?? ''));
    if (!seenWork.has(wid)) {
     seenWork.add(wid);
     published.push(w);
    }
   }
   const next =
    typeof workData.nextPageToken === 'string' && workData.nextPageToken
     ? workData.nextPageToken
     : undefined;
   if (!next || next === workPageToken) break;
   workPageToken = next;
  }

  const submissionByWorkId = new Map<
   string,
   { state?: LiveClassroomItem['submissionState']; late?: boolean }
  >();
  if (published.length > 0) {
   try {
    const subData = await googleGetJson(
     `https://classroom.googleapis.com/v1/courses/${course.id}/courseWork/-/studentSubmissions?userId=me&pageSize=100`,
     options.accessToken,
     'classroom.googleapis.com',
     options.fetchImpl
    );
    const subs = Array.isArray(subData.studentSubmissions) ? subData.studentSubmissions : [];
    for (const rawSub of subs) {
     const sub = asObject(rawSub);
     const cwId = typeof sub.courseWorkId === 'string' ? sub.courseWorkId : '';
     if (!cwId) continue;
     const stateRaw = typeof sub.state === 'string' ? sub.state : undefined;
     const state =
      stateRaw &&
      CLASSROOM_SUBMISSION_STATES.has(stateRaw as NonNullable<LiveClassroomItem['submissionState']>)
       ? (stateRaw as NonNullable<LiveClassroomItem['submissionState']>)
       : undefined;
     const late = typeof sub.late === 'boolean' ? sub.late : undefined;
     if (state !== undefined || late !== undefined) {
      submissionByWorkId.set(cwId, {
       ...(state !== undefined ? { state } : {}),
       ...(late !== undefined ? { late } : {})
      });
     }
    }
   } catch (error) {
    if (error instanceof AppError && (error.code === 'REAUTH_REQUIRED' || error.code === 'AGENT_BUDGET_REACHED')) {
     throw error;
    }
   }
  }

  return published.map((w): LiveClassroomItem => {
   const id = providerId(String(w.id ?? ''));
   if (w.courseId !== undefined && w.courseId !== course.id) {
    throw new AppError('INVALID_PROVIDER_RESPONSE', 'Classroom returned coursework from another course');
   }
   if (typeof w.title !== 'string' || !w.title) {
    throw new AppError('INVALID_PROVIDER_RESPONSE', 'Classroom returned coursework without a title');
   }
   const submission = submissionByWorkId.get(id);
   return {
    connectionId: options.connectionId,
    courseId: course.id,
    courseName: course.name,
    courseworkId: id,
    title: w.title.slice(0, 3000),
    description: typeof w.description === 'string' ? w.description.slice(0, 8000) : '',
    due: classroomDue(w.dueDate, w.dueTime),
    materials: extractClassroomMaterials(w.materials),
    ...(submission?.state ? { submissionState: submission.state } : {}),
    ...(submission?.late !== undefined ? { late: submission.late } : {}),
    url: safeHttpsLink(w.alternateLink) ?? ''
   };
  });
 });

 return perCourse.flat();
}

export async function listCalendarsAsync(options: {
 connectionId: string;
 accessToken: string;
 fetchImpl?: typeof fetch;
}): Promise<CalendarView[]> {
 const result: CalendarView[] = [];
 const seen = new Set<string>();
 let pageToken: string | undefined;
 for (let page = 0; page < 20; page++) {
  const query = `maxResults=250&showHidden=true${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
  const data = await googleGetJson(
   `https://www.googleapis.com/calendar/v3/users/me/calendarList?${query}`,
   options.accessToken,
   'www.googleapis.com',
   options.fetchImpl
  );
  if (data.items !== undefined && !Array.isArray(data.items)) {
   throw new AppError('MALFORMED_PROVIDER', 'Google returned an invalid calendar list');
  }
  for (const value of (data.items as unknown[]) ?? []) {
   const item = asObject(value, 'MALFORMED_PROVIDER');
   if (typeof item.id !== 'string' || typeof item.accessRole !== 'string') {
    throw new AppError('MALFORMED_PROVIDER', 'Google returned an invalid calendar');
   }
   if (item.deleted === true || seen.has(item.id)) continue;
   seen.add(item.id);
   result.push({
    connectionId: options.connectionId,
    id: item.id,
    summary: typeof item.summary === 'string' ? item.summary : item.id,
    accessRole: item.accessRole,
    writable: ['owner', 'writer'].includes(item.accessRole)
   });
  }
  if (data.nextPageToken === undefined) return result;
  if (typeof data.nextPageToken !== 'string' || !data.nextPageToken || data.nextPageToken === pageToken) {
   throw new AppError('MALFORMED_PROVIDER', 'Google returned an invalid calendar checkpoint');
  }
  pageToken = data.nextPageToken;
 }
 throw new AppError('CALENDAR_LIST_LIMIT', 'Calendar access verification exceeded its bounded page limit');
}

function parseCalendarEvent(value: unknown): CalendarEvent {
 const item = asObject(value, 'MALFORMED_PROVIDER');
 if (typeof item.id !== 'string' || typeof item.etag !== 'string') {
  throw new AppError('MALFORMED_PROVIDER', 'Google returned an invalid calendar event');
 }
 const start = item.status === 'cancelled' ? {} : asObject(item.start, 'MALFORMED_PROVIDER');
 const end = item.status === 'cancelled' ? {} : asObject(item.end, 'MALFORMED_PROVIDER');
 const htmlLink = safeHttpsLink(item.htmlLink);
 return {
  id: item.id,
  etag: item.etag,
  start,
  end,
  ...(typeof item.status === 'string' ? { status: item.status } : {}),
  ...(typeof item.summary === 'string' ? { summary: item.summary } : {}),
  ...(typeof item.description === 'string' ? { description: item.description } : {}),
  ...(htmlLink ? { htmlLink } : {}),
  ...(item.extendedProperties
   ? { extendedProperties: item.extendedProperties as CalendarEvent['extendedProperties'] }
   : {}),
  ...(Array.isArray(item.attendees) ? { attendees: item.attendees } : {}),
  ...(item.conferenceData != null ? { conferenceData: item.conferenceData } : {}),
  ...(Array.isArray(item.recurrence) ? { recurrence: item.recurrence } : {}),
  ...(typeof item.recurringEventId === 'string' ? { recurringEventId: item.recurringEventId } : {})
 };
}

export async function upsertCalendarEventAsync(options: {
 connectionId: string;
 accessToken: string;
 calendarId: string;
 event: ManagedCalendarEvent;
 etag?: string;
 fetchImpl?: typeof fetch;
}): Promise<CalendarEvent> {
 if (!options.connectionId || !options.calendarId || /[\r\n\0]/.test(options.connectionId + options.calendarId)) {
  throw new AppError('INVALID_ROUTE', 'Choose an explicit calendar destination');
 }
 if (!/^[a-v0-9]{5,1024}$/.test(options.event.id)) {
  throw new AppError('INVALID_EVENT', 'Unsupported managed event ID');
 }
 const ownership = options.event.extendedProperties?.private;
 if (!ownership || ownership.orbitdesk !== 'v1' || !ownership.taskId || !ownership.routeKey) {
  throw new AppError('INVALID_EVENT', 'Managed event ownership is required');
 }
 if (
  options.event.attendees?.length ||
  options.event.conferenceData != null ||
  options.event.recurrence?.length ||
  options.event.recurringEventId
 ) {
  throw new AppError('UNSUPPORTED_EVENT', 'Calendar writes cannot add guests, conferencing or recurrence');
 }

 // Strictly verify target calendar exists and grants writable access BEFORE mutating.
 const calendars = await listCalendarsAsync({
  connectionId: options.connectionId,
  accessToken: options.accessToken,
  fetchImpl: options.fetchImpl
 });
 const target = calendars.find(c => c.id === options.calendarId);
 if (!target?.writable || !['owner', 'writer'].includes(target.accessRole)) {
  throw new AppError('CALENDAR_UNWRITABLE', 'The selected calendar does not grant supported write access');
 }

 const body: ManagedCalendarEvent = {
  id: options.event.id,
  summary: options.event.summary,
  description: options.event.description,
  start: { ...options.event.start },
  end: { ...options.event.end },
  extendedProperties: {
   private: {
    orbitdesk: 'v1',
    taskId: ownership.taskId,
    routeKey: ownership.routeKey,
    ...(ownership.sourceTimeUnspecified === 'true' ? { sourceTimeUnspecified: 'true' } : {})
   }
  }
 };

 const basePath = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(options.calendarId)}/events`;
 const isUpdate = Boolean(options.etag);
 if (isUpdate) {
  // Verify existing event ownership before sending any PATCH mutation.
  const existing = await googleGetJson(
   `${basePath}/${encodeURIComponent(options.event.id)}`,
   options.accessToken,
   'www.googleapis.com',
   options.fetchImpl
  );
  const parsedExisting = parseCalendarEvent(existing);
  if (parsedExisting.id !== options.event.id) {
   throw new AppError('MALFORMED_PROVIDER', 'Google returned a different calendar event');
  }
  assertCalendarOwnership(parsedExisting, body.extendedProperties.private);
  if (parsedExisting.etag !== options.etag) {
   throw new AppError('REMOTE_CONFLICT', 'The managed calendar event changed elsewhere');
  }
 }
 const url = isUpdate
  ? `${basePath}/${encodeURIComponent(options.event.id)}?sendUpdates=none`
  : `${basePath}?sendUpdates=none`;
 const headers: Record<string, string> = {
  Authorization: `Bearer ${options.accessToken}`,
  'Content-Type': 'application/json'
 };
 if (options.etag) {
  headers['If-Match'] = headerSafe(options.etag, 'If-Match');
 }

 const response = await edgeFetch(
  url,
  {
   method: isUpdate ? 'PATCH' : 'POST',
   headers,
   body: JSON.stringify(body)
  },
  options.fetchImpl,
  'www.googleapis.com'
 );
 if (response.status === 429) {
  throw new AppError(
   'PROVIDER_RATE_LIMITED',
   'Google Calendar rate limit reached; retry shortly',
   parseRetryAfter(headersToRecord(response.headers))
  );
 }
 if (response.status === 409 || response.status === 412) {
  throw new AppError('REMOTE_CONFLICT', 'The managed calendar event changed elsewhere');
 }
 if (response.status !== 200 && response.status !== 201) {
  throw new AppError('PROVIDER_UNAVAILABLE', 'Google Calendar write failed');
 }
 const saved = parseCalendarEvent(await readJsonSafe(response));
 if (saved.id !== options.event.id) {
  throw new AppError('NETWORK_UNCERTAIN', 'Google did not confirm the requested managed event ID');
 }
 assertCalendarOwnership(saved, body.extendedProperties.private);
 return saved;
}

function sanitizeCalendarTime(value: unknown, field: string): CalendarTime {
 if (!value || typeof value !== 'object' || Array.isArray(value)) {
  throw new AppError('INVALID_EVENT', `Invalid calendar event ${field} time`);
 }
 const raw = value as Record<string, unknown>;
 const out: CalendarTime = {};
 if (raw.date !== undefined) {
  if (typeof raw.date !== 'string' || !raw.date.trim()) {
   throw new AppError('INVALID_EVENT', `Invalid calendar event ${field}.date`);
  }
  out.date = raw.date;
 }
 if (raw.dateTime !== undefined) {
  if (typeof raw.dateTime !== 'string' || !raw.dateTime.trim()) {
   throw new AppError('INVALID_EVENT', `Invalid calendar event ${field}.dateTime`);
  }
  out.dateTime = raw.dateTime;
 }
 if (raw.timeZone !== undefined) {
  if (typeof raw.timeZone !== 'string' || !raw.timeZone.trim()) {
   throw new AppError('INVALID_EVENT', `Invalid calendar event ${field}.timeZone`);
  }
  out.timeZone = raw.timeZone;
 }
 if (!out.date && !out.dateTime) {
  throw new AppError('INVALID_EVENT', `Calendar event ${field} requires date or dateTime`);
 }
 return out;
}

export async function listCalendarEventsLiveAsync(options: {
 accessToken: string;
 connectionId: string;
 calendarId: string;
 timeMin?: string;
 timeMax?: string;
 query?: string;
 limit?: number;
 fetchImpl?: typeof fetch;
}): Promise<CalendarEvent[]> {
 if (!options.connectionId || !options.calendarId || /[\r\n\0]/.test(options.connectionId + options.calendarId)) {
  throw new AppError('INVALID_ROUTE', 'Choose an explicit calendar destination');
 }
 const limit = Math.max(1, Math.min(Math.floor(Number.isFinite(options.limit) ? options.limit! : 25), 100));
 const params = new URLSearchParams({
  singleEvents: 'true',
  orderBy: 'startTime',
  maxResults: String(limit)
 });
 if (options.timeMin?.trim()) params.set('timeMin', options.timeMin.trim());
 if (options.timeMax?.trim()) params.set('timeMax', options.timeMax.trim());
 if (options.query?.trim()) params.set('q', options.query.trim());

 const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(options.calendarId)}/events?${params.toString()}`;
 const data = await googleGetJson(url, options.accessToken, 'www.googleapis.com', options.fetchImpl);
 if (data.items !== undefined && !Array.isArray(data.items)) {
  throw new AppError('MALFORMED_PROVIDER', 'Google returned an invalid calendar event list');
 }
 return ((data.items as unknown[]) ?? []).map(parseCalendarEvent);
}

// Direct patch for user-owned manual events (no extendedProperties overwrite).
// Still strictly rejects unwritable calendars, guests/conferencing/recurrence, and stale etags.
export async function patchCalendarEventLiveAsync(options: {
 accessToken: string;
 connectionId: string;
 calendarId: string;
 eventId: string;
 etag?: string;
 patch: {
  summary?: string;
  description?: string;
  start?: CalendarTime;
  end?: CalendarTime;
 };
 fetchImpl?: typeof fetch;
}): Promise<CalendarEvent> {
 if (!options.connectionId || !options.calendarId || /[\r\n\0]/.test(options.connectionId + options.calendarId)) {
  throw new AppError('INVALID_ROUTE', 'Choose an explicit calendar destination');
 }
 if (!options.eventId || !/^[A-Za-z0-9_-]{1,1024}$/.test(options.eventId)) {
  throw new AppError('INVALID_EVENT', 'Invalid calendar event ID');
 }

 const body: {
  summary?: string;
  description?: string;
  start?: CalendarTime;
  end?: CalendarTime;
 } = {};
 if (options.patch.summary !== undefined) {
  if (typeof options.patch.summary !== 'string') {
   throw new AppError('INVALID_EVENT', 'Invalid calendar event summary');
  }
  body.summary = options.patch.summary;
 }
 if (options.patch.description !== undefined) {
  if (typeof options.patch.description !== 'string') {
   throw new AppError('INVALID_EVENT', 'Invalid calendar event description');
  }
  body.description = options.patch.description;
 }
 if (options.patch.start !== undefined) {
  body.start = sanitizeCalendarTime(options.patch.start, 'start');
 }
 if (options.patch.end !== undefined) {
  body.end = sanitizeCalendarTime(options.patch.end, 'end');
 }
 if (Object.keys(body).length === 0) {
  throw new AppError('INVALID_EVENT', 'Provide at least one calendar field to update');
 }

 // Strictly verify target calendar exists and grants writable access BEFORE mutating.
 const calendars = await listCalendarsAsync({
  connectionId: options.connectionId,
  accessToken: options.accessToken,
  fetchImpl: options.fetchImpl
 });
 const target = calendars.find(c => c.id === options.calendarId);
 if (!target?.writable || !['owner', 'writer'].includes(target.accessRole)) {
  throw new AppError('CALENDAR_UNWRITABLE', 'The selected calendar does not grant supported write access');
 }

 const basePath = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(options.calendarId)}/events`;
 const eventUrl = `${basePath}/${encodeURIComponent(options.eventId)}`;
 const existing = parseCalendarEvent(
  await googleGetJson(eventUrl, options.accessToken, 'www.googleapis.com', options.fetchImpl)
 );
 if (existing.id !== options.eventId) {
  throw new AppError('MALFORMED_PROVIDER', 'Google returned a different calendar event');
 }
 if (existing.status === 'cancelled') {
  throw new AppError('REMOTE_CONFLICT', 'The calendar event was cancelled or deleted elsewhere');
 }
 if (
  (existing.attendees?.length ?? 0) > 0 ||
  existing.conferenceData != null ||
  (existing.recurrence?.length ?? 0) > 0 ||
  existing.recurringEventId
 ) {
  throw new AppError(
   'UNSUPPORTED_EVENT',
   'This calendar event has guests, conferencing or recurrence and needs manual review'
  );
 }
 if (!existing.etag || /[\r\n]/.test(existing.etag)) {
  throw new AppError('MALFORMED_PROVIDER', 'Google did not supply an event version');
 }
 if (options.etag !== undefined && existing.etag !== options.etag) {
  throw new AppError('REMOTE_CONFLICT', 'The calendar event changed elsewhere');
 }

 const response = await edgeFetch(
  `${eventUrl}?sendUpdates=none`,
  {
   method: 'PATCH',
   headers: {
    Authorization: `Bearer ${options.accessToken}`,
    'Content-Type': 'application/json',
    'If-Match': headerSafe(existing.etag, 'If-Match')
   },
   body: JSON.stringify(body)
  },
  options.fetchImpl,
  'www.googleapis.com'
 );
 if (response.status === 429) {
  throw new AppError(
   'PROVIDER_RATE_LIMITED',
   'Google Calendar rate limit reached; retry shortly',
   parseRetryAfter(headersToRecord(response.headers))
  );
 }
 if (response.status === 404 || response.status === 409 || response.status === 412) {
  throw new AppError('REMOTE_CONFLICT', 'The calendar event changed elsewhere');
 }
 if (response.status !== 200 && response.status !== 201) {
  throw new AppError('PROVIDER_UNAVAILABLE', 'Google Calendar write failed');
 }
 const saved = parseCalendarEvent(await readJsonSafe(response));
 if (saved.id !== options.eventId) {
  throw new AppError('NETWORK_UNCERTAIN', 'Google did not confirm the requested event');
 }
 return saved;
}

// ---------- Live Full-Context Gmail Helpers, Attachments & Real Gmail Drafts ----------

export interface LiveGmailMessageSummary {
 connectionId: string;
 accountEmail: string;
 messageId: string;
 threadId: string;
 from: string;
 subject: string;
 date: string;
 snippet: string;
 internalDateMs: number;
 attachments: GmailAttachmentMeta[];
}

export interface LiveGmailMessageFull extends LiveGmailMessageSummary {
 to: string;
 cc: string;
 rfcMessageId: string;
 references: string;
 body: string;
}

function getHeaderValue(payload: Record<string, unknown>, name: string): string {
 const headers = Array.isArray(payload.headers) ? payload.headers : [];
 const lower = name.toLowerCase();
 for (const raw of headers) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
  const h = raw as Record<string, unknown>;
  if (String(h.name ?? '').toLowerCase() === lower && typeof h.value === 'string') {
   return h.value.slice(0, 2000);
  }
 }
 return '';
}

function parseInternalDateMs(raw: unknown): number {
 if (typeof raw === 'string' && /^\d{1,16}$/.test(raw)) {
  const num = Number(raw);
  if (Number.isFinite(num)) return num;
 }
 return 0;
}

function safeAttachmentId(raw: string): string {
 const trimmed = String(raw ?? '').trim();
 if (!trimmed || trimmed.length > 1024 || !/^[A-Za-z0-9_=-]+$/.test(trimmed)) {
  throw new AppError('INVALID_INPUT', 'Invalid Gmail attachment identifier');
 }
 return trimmed;
}

export async function listGmailMessagesLiveAsync(options: {
 accessToken: string;
 connectionId: string;
 accountEmail: string;
 q?: string;
 limit?: number;
 format?: 'metadata' | 'full';
 fetchImpl?: typeof fetch;
}): Promise<LiveGmailMessageSummary[]> {
 sourceConnectionId(options.connectionId);
 const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 10), 50));
 const format = options.format ?? 'full';
 const q = options.q?.trim();
 const listUrl =
  `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${limit}` +
  (q ? `&q=${encodeURIComponent(q)}` : '');
 const listData = await googleGetJson(listUrl, options.accessToken, 'gmail.googleapis.com', options.fetchImpl);
 const rawMessages = Array.isArray(listData.messages) ? listData.messages : [];
 const seenIds = new Set<string>();
 const messageIds: string[] = [];
 for (const raw of rawMessages) {
  if (messageIds.length >= limit) break;
  const id = providerId(String(asObject(raw).id ?? ''));
  if (!seenIds.has(id)) {
   seenIds.add(id);
   messageIds.push(id);
  }
 }

 const summaries = await runBounded(messageIds, 6, async id => {
  const msgUrl =
   format === 'metadata'
    ? `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`
    : `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`;
  const data = await googleGetJson(msgUrl, options.accessToken, 'gmail.googleapis.com', options.fetchImpl);
  if (data.id !== id) {
   throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google returned a different message');
  }
  const payload = data.payload === undefined ? {} : asObject(data.payload);
  return {
   connectionId: options.connectionId,
   accountEmail: options.accountEmail,
   messageId: id,
   threadId: typeof data.threadId === 'string' && data.threadId ? providerId(data.threadId) : id,
   from: getHeaderValue(payload, 'from'),
   subject: getHeaderValue(payload, 'subject') || '(No subject)',
   date: getHeaderValue(payload, 'date'),
   snippet: typeof data.snippet === 'string' ? data.snippet.slice(0, 1000) : '',
   internalDateMs: parseInternalDateMs(data.internalDate),
   attachments: extractAttachmentManifest(payload)
  };
 });

 summaries.sort((a, b) => b.internalDateMs - a.internalDateMs);
 return summaries;
}

export async function readGmailMessageLiveAsync(options: {
 accessToken: string;
 connectionId: string;
 accountEmail: string;
 messageId: string;
 fetchImpl?: typeof fetch;
}): Promise<LiveGmailMessageFull> {
 sourceConnectionId(options.connectionId);
 const id = providerId(options.messageId);
 const data = await googleGetJson(
  `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`,
  options.accessToken,
  'gmail.googleapis.com',
  options.fetchImpl
 );
 if (data.id !== id) {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google returned a different message');
 }
 const payload = data.payload === undefined ? {} : asObject(data.payload);
 return {
  connectionId: options.connectionId,
  accountEmail: options.accountEmail,
  messageId: id,
  threadId: typeof data.threadId === 'string' && data.threadId ? providerId(data.threadId) : id,
  from: getHeaderValue(payload, 'from'),
  to: getHeaderValue(payload, 'to'),
  cc: getHeaderValue(payload, 'cc'),
  subject: getHeaderValue(payload, 'subject') || '(No subject)',
  date: getHeaderValue(payload, 'date'),
  snippet: typeof data.snippet === 'string' ? data.snippet.slice(0, 1000) : '',
  internalDateMs: parseInternalDateMs(data.internalDate),
  rfcMessageId: getHeaderValue(payload, 'message-id'),
  references: getHeaderValue(payload, 'references'),
  body: extractMimeText(payload),
  attachments: extractAttachmentManifest(payload)
 };
}

async function googleGetJsonBounded(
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

export async function readGmailAttachmentAsync(options: {
 accessToken: string;
 messageId: string;
 attachmentId: string;
 mimeType: string;
 filename: string;
 multimodalSupported: boolean;
 fetchImpl?: typeof fetch;
}): Promise<DecodedAttachmentResult> {
 const messageId = providerId(options.messageId);
 const attachmentId = safeAttachmentId(options.attachmentId);
 const maxEncodedBytes = Math.ceil((MAX_RAW_ATTACHMENT_BYTES * 4) / 3) + 65536;
 const data = await googleGetJsonBounded(
  `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
  options.accessToken,
  'gmail.googleapis.com',
  maxEncodedBytes,
  options.fetchImpl
 );
 if (typeof data.size === 'number' && data.size > MAX_RAW_ATTACHMENT_BYTES) {
  throw new AppError('ATTACHMENT_TOO_LARGE', 'Attachment exceeds the 2 MB limit');
 }
 if (typeof data.data !== 'string') {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google returned invalid attachment data');
 }
 return decodeAttachmentPayload({
  base64UrlData: data.data,
  mimeType: options.mimeType,
  filename: options.filename,
  multimodalSupported: options.multimodalSupported
 });
}

export async function createGmailDraftAsync(options: {
 accessToken: string;
 to: string[];
 subject: string;
 body: string;
 threadId?: string;
 inReplyTo?: string;
 references?: string;
 fetchImpl?: typeof fetch;
}): Promise<{ gmailDraftId: string; threadId?: string; gmailDraftUrl: string }> {
 if (!Array.isArray(options.to) || options.to.length === 0) {
  throw new AppError('INVALID_INPUT', 'At least one draft recipient is required');
 }
 const cleanTo = options.to.map(addr => headerSafe(addr.trim(), 'recipient')).filter(Boolean);
 if (cleanTo.length === 0) {
  throw new AppError('INVALID_INPUT', 'At least one draft recipient is required');
 }
 const threadId = options.threadId ? providerId(options.threadId) : undefined;
 const isReply = Boolean(threadId || options.inReplyTo?.trim());
 const lines: string[] = [
  foldWords('To: ', cleanTo.map((addr, i) => (i < cleanTo.length - 1 ? `${addr},` : addr)), 998),
  encodeMimeSubject(options.subject, isReply)
 ];
 if (options.inReplyTo?.trim()) {
  lines.push(`In-Reply-To: ${headerSafe(options.inReplyTo.trim(), 'In-Reply-To')}`);
 }
 if (options.references?.trim()) {
  const refTokens = headerSafe(options.references.trim(), 'References').split(/\s+/).filter(Boolean);
  if (refTokens.length > 0) lines.push(foldWords('References: ', refTokens, 998));
 }
 lines.push('MIME-Version: 1.0');
 lines.push('Content-Type: text/plain; charset=UTF-8');
 lines.push('Content-Transfer-Encoding: base64');
 const base64Body = encodeBase64Utf8(options.body).replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
 const rawMime = `${lines.join('\r\n')}\r\n\r\n${base64Body}`;

 const messagePayload: Record<string, unknown> = { raw: encodeBase64UrlUtf8(rawMime) };
 if (threadId) messagePayload.threadId = threadId;

 const data = await googleWriteJson(
  'https://gmail.googleapis.com/gmail/v1/users/me/drafts',
  'POST',
  options.accessToken,
  'gmail.googleapis.com',
  { message: messagePayload },
  options.fetchImpl
 );
 const gmailDraftId = typeof data.id === 'string' && data.id ? data.id : '';
 if (!gmailDraftId) {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Gmail did not return a draft ID');
 }
 const msg =
  data.message && typeof data.message === 'object' && !Array.isArray(data.message)
   ? (data.message as Record<string, unknown>)
   : undefined;
 const returnedThreadId = typeof msg?.threadId === 'string' && msg.threadId ? msg.threadId : threadId;
 return {
  gmailDraftId,
  ...(returnedThreadId ? { threadId: returnedThreadId } : {}),
  gmailDraftUrl: `https://mail.google.com/mail/u/0/#drafts?compose=${encodeURIComponent(gmailDraftId)}`
 };
}

export async function getGmailDraftAsync(options: {
 accessToken: string;
 gmailDraftId: string;
 fetchImpl?: typeof fetch;
}): Promise<{ gmailDraftId: string; to: string[]; subject: string; body: string } | null> {
 const draftId = safeResourceId(options.gmailDraftId, 'draft');
 let data: Record<string, unknown>;
 try {
  data = await googleGetJson(
   `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}?format=full`,
   options.accessToken,
   'gmail.googleapis.com',
   options.fetchImpl
  );
 } catch (error) {
  if (error instanceof AppError && error.code === 'NOT_FOUND') return null;
  throw error;
 }
 const msg =
  data.message && typeof data.message === 'object' && !Array.isArray(data.message)
   ? (data.message as Record<string, unknown>)
   : {};
 const payload =
  msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload)
   ? (msg.payload as Record<string, unknown>)
   : {};
 const to = getHeaderValue(payload, 'to')
  .split(',')
  .map(addr => addr.trim())
  .filter(Boolean);
 const subject = getHeaderValue(payload, 'subject');
 const body = extractMimeText(payload);
 return {
  gmailDraftId: typeof data.id === 'string' && data.id ? data.id : draftId,
  to,
  subject,
  body
 };
}

export async function deleteGmailDraftAsync(options: {
 accessToken: string;
 gmailDraftId: string;
 fetchImpl?: typeof fetch;
}): Promise<boolean> {
 const draftId = safeResourceId(options.gmailDraftId, 'draft');
 const response = await edgeFetch(
  `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}`,
  {
   method: 'DELETE',
   headers: { Authorization: `Bearer ${options.accessToken}` }
  },
  options.fetchImpl,
  'gmail.googleapis.com'
 );
 if (response.status === 404) return false;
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
 if (response.status !== 200 && response.status !== 204) {
  throw new AppError('PROVIDER_UNAVAILABLE', 'Gmail draft delete failed');
 }
 return true;
}

// Explicit human-approved send route ONLY — never expose this helper to MCP or AI agent tools.
export async function sendGmailReplyAsync(options: {
 accessToken: string;
 to: string[];
 subject: string;
 body: string;
 threadId?: string;
 isReply?: boolean;
 inReplyTo?: string;
 references?: string;
 fetchImpl?: typeof fetch;
}): Promise<{ id: string; threadId: string }> {
 if (!Array.isArray(options.to) || options.to.length === 0) {
  throw new AppError('INVALID_INPUT', 'At least one reply recipient is required');
 }
 const rawThreadId = typeof options.threadId === 'string' ? options.threadId.trim() : '';
 const threadId = rawThreadId && rawThreadId !== 'new' ? providerId(rawThreadId) : undefined;
 const isReply = options.isReply ?? Boolean(threadId);
 const cleanTo = options.to.map(addr => headerSafe(addr.trim(), 'recipient'));
 const lines: string[] = [
  foldWords('To: ', cleanTo.map((addr, i) => (i < cleanTo.length - 1 ? `${addr},` : addr)), 998),
  encodeMimeSubject(options.subject, isReply)
 ];
 if (options.inReplyTo) {
  lines.push(`In-Reply-To: ${headerSafe(options.inReplyTo.trim(), 'In-Reply-To')}`);
 }
 if (options.references) {
  const refTokens = headerSafe(options.references.trim(), 'References').split(/\s+/).filter(Boolean);
  if (refTokens.length > 0) lines.push(foldWords('References: ', refTokens, 998));
 }
 lines.push('MIME-Version: 1.0');
 lines.push('Content-Type: text/plain; charset=UTF-8');
 lines.push('Content-Transfer-Encoding: base64');
 const base64Body = encodeBase64Utf8(options.body).replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
 const rawMime = `${lines.join('\r\n')}\r\n\r\n${base64Body}`;

 const sendPayload: Record<string, unknown> = { raw: encodeBase64UrlUtf8(rawMime) };
 if (threadId) sendPayload.threadId = threadId;

 const response = await edgeFetch(
  'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
  {
   method: 'POST',
   headers: {
    Authorization: `Bearer ${options.accessToken}`,
    'Content-Type': 'application/json'
   },
   body: JSON.stringify(sendPayload)
  },
  options.fetchImpl,
  'gmail.googleapis.com'
 );
 if (response.status === 429) {
  throw new AppError(
   'PROVIDER_RATE_LIMITED',
   'Gmail rate limit reached; retry shortly',
   parseRetryAfter(headersToRecord(response.headers))
  );
 }
 if (response.status !== 200) {
  throw new AppError('PROVIDER_UNAVAILABLE', 'Gmail send request failed');
 }
 const data = asObject(await readJsonSafe(response));
 if (typeof data.id !== 'string' || !data.id) {
  throw new AppError('NETWORK_UNCERTAIN', 'Gmail did not confirm the sent message ID');
 }
 return { id: data.id, threadId: typeof data.threadId === 'string' ? data.threadId : (threadId ?? '') };
}

interface GeminiPart {
 text?: unknown;
 thought?: unknown;
 thoughtSignature?: unknown;
 inlineData?: { mimeType: string; data: string };
 functionCall?: { id?: unknown; name?: unknown; args?: unknown };
 functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}

export async function callGeminiAsync(options: {
 apiKey: string;
 model?: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
 fetchImpl?: typeof fetch;
}): Promise<AiTurnResponse> {
 const model = options.model === undefined ? DEFAULT_GEMINI_MODEL : options.model;
 if (!options.apiKey || !options.apiKey.trim() || /[\r\n]/.test(options.apiKey) || !model || !AI_MODEL_PATTERN.test(model)) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported Gemini model');
 }

 const systemParts: string[] = [];
 const contents: { role: 'user' | 'model'; parts: GeminiPart[] }[] = [];
 const callIdToName = new Map<string, string>();
 const callIdToProviderId = new Map<string, string>();

 for (const message of options.messages) {
  if (message.role === 'system') {
   if (message.content) systemParts.push(message.content);
   continue;
  }
  if (message.role === 'user') {
   const parts: GeminiPart[] = [];
   if (message.content) parts.push({ text: message.content });
   for (const att of message.attachments ?? []) {
    parts.push({ inlineData: { mimeType: att.mimeType, data: att.base64Data } });
   }
   if (parts.length === 0) parts.push({ text: '' });
   contents.push({ role: 'user', parts });
   continue;
  }
  if (message.role === 'assistant') {
   const parts: GeminiPart[] = [];
   if (message.content) parts.push({ text: message.content });
   for (const call of message.toolCalls ?? []) {
    if (call.id) {
     callIdToName.set(call.id, call.name);
     if (call.providerCallId) callIdToProviderId.set(call.id, call.providerCallId);
    }
    const fc: { id?: string; name: string; args: Record<string, unknown> } = {
     name: call.name,
     args: call.args
    };
    if (call.providerCallId) fc.id = call.providerCallId;
    const part: GeminiPart = { functionCall: fc };
    if (call.thoughtSignature) part.thoughtSignature = call.thoughtSignature;
    parts.push(part);
   }
   if (parts.length > 0) contents.push({ role: 'model', parts });
   continue;
  }
  if (message.role === 'tool') {
   const resolvedName = callIdToName.get(message.toolCallId) ?? message.name;
   const providerId = callIdToProviderId.get(message.toolCallId);
   let parsed: unknown;
   try {
    parsed = JSON.parse(message.content);
   } catch {
    parsed = message.content;
   }
   const fr: { id?: string; name: string; response: Record<string, unknown> } = {
    name: resolvedName,
    response: { result: parsed }
   };
   if (providerId) fr.id = providerId;
   const part: GeminiPart = { functionResponse: fr };
   const prev = contents[contents.length - 1];
   if (prev && prev.role === 'user' && prev.parts.every(p => p.functionResponse !== undefined)) {
    prev.parts.push(part);
   } else {
    contents.push({ role: 'user', parts: [part] });
   }
  }
 }

 const generationConfig: Record<string, unknown> = {
  maxOutputTokens: clampMaxOutputTokens(options.maxOutputTokens, 2048)
 };
 if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
  generationConfig.temperature = Math.max(0, Math.min(options.temperature, 2));
 }
 const payload: Record<string, unknown> = { contents, generationConfig };
 if (systemParts.length > 0) {
  payload.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
 }
 if (options.tools && options.tools.length > 0) {
  payload.tools = [
   {
    functionDeclarations: toGeminiFunctionDeclarations(options.tools)
   }
  ];
 }

 const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
 let response: Response;
 try {
  response = await edgeFetch(
   url,
   {
    method: 'POST',
    headers: {
     'x-goog-api-key': options.apiKey,
     'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
   },
   options.fetchImpl,
   'generativelanguage.googleapis.com'
  );
 } catch (err) {
  if (err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') throw err;
  throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
 }
 if (response.status !== 200) {
  if (response.status === 400) {
   const errBody = await readJsonSafe(response);
   const classified = classifyGeminiHttp400(errBody);
   if (classified) throw classified;
  }
  throw sanitizeAiStatusError(response.status, headersToRecord(response.headers), model);
 }

 const data = (await readJsonSafe(response)) as {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: unknown }[];
  usageMetadata?: unknown;
 } | null;
 const candidate = data?.candidates?.[0];
 const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
 const texts: string[] = [];
 const toolCalls: AiToolCall[] = [];
 let callIndex = 0;

 for (const part of parts) {
  if (!part || typeof part !== 'object' || part.thought === true) continue;
  if (typeof part.text === 'string') texts.push(part.text);
  if (part.functionCall && typeof part.functionCall === 'object' && typeof part.functionCall.name === 'string' && part.functionCall.name) {
   const rawId = part.functionCall.id;
   const providerCallId = typeof rawId === 'string' && rawId ? rawId : undefined;
   const id = providerCallId ?? `gemini-call-${callIndex}`;
   const thoughtSignature =
    typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
     ? part.thoughtSignature
     : undefined;
   callIndex++;
   toolCalls.push({
    id,
    name: part.functionCall.name,
    args: parseToolArgs(part.functionCall.args),
    ...(providerCallId ? { providerCallId } : {}),
    ...(thoughtSignature ? { thoughtSignature } : {})
   });
  }
 }

 const finishReason: AiTurnResponse['finishReason'] =
  toolCalls.length > 0
   ? 'tool_calls'
   : candidate?.finishReason === 'STOP'
     ? 'stop'
     : candidate?.finishReason === 'MAX_TOKENS'
       ? 'length'
       : typeof candidate?.finishReason === 'string' && candidate.finishReason
         ? 'other'
         : undefined;

 const usage = extractGeminiUsage(data);

 return {
  text: texts.join(''),
  toolCalls,
  ...(finishReason ? { finishReason } : {}),
  model,
  provider: 'gemini',
  ...(usage ? { usage } : {})
 };
}

export async function callUniversalAiAsync(options: {
 provider: AiProviderId;
 apiKey: string;
 apiKeys?: string[];
 model?: string;
 baseUrl?: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
 fetchImpl?: typeof fetch;
 keyCooldowns?: Map<string, number>;
 now?: () => number;
}): Promise<AiTurnResponse> {
 const keyPool = parseApiKeyPool(options.apiKey, undefined, options.apiKeys);
 if (keyPool.length === 0) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported model');
 }
 const { result } = await runWithKeyPoolFailover(
  keyPool,
  activeKey => callUniversalAiSingleKeyAsync({ ...options, apiKey: activeKey }),
  { cooldowns: options.keyCooldowns, now: options.now }
 );
 return result;
}

export async function callUniversalAiSingleKeyAsync(options: {
 provider: AiProviderId;
 apiKey: string;
 model?: string;
 baseUrl?: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
 fetchImpl?: typeof fetch;
}): Promise<AiTurnResponse> {
 if (!options.apiKey || !options.apiKey.trim() || /[\r\n]/.test(options.apiKey)) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported model');
 }
 const meta = PROVIDER_CATALOG[options.provider];
 if (!meta) {
  throw new AppError('AI_UNCONFIGURED', 'Select a supported AI provider');
 }
 if (meta.protocol === 'gemini') {
  return callGeminiAsync({
   apiKey: options.apiKey,
   model: options.model,
   messages: options.messages,
   tools: options.tools,
   maxOutputTokens: options.maxOutputTokens,
   temperature: options.temperature,
   fetchImpl: options.fetchImpl
  });
 }

 const model = options.model === undefined ? meta.defaultModel : options.model;
 if (!model || !AI_MODEL_PATTERN.test(model)) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported model');
 }

 const fetchImpl = options.fetchImpl ?? globalThis.fetch;

 if (meta.protocol === 'anthropic') {
  const systemParts: string[] = [];
  const apiMessages: Record<string, unknown>[] = [];
  for (const message of options.messages) {
   if (message.role === 'system') {
    if (message.content) systemParts.push(message.content);
    continue;
   }
   if (message.role === 'user') {
    const blocks: Record<string, unknown>[] = [];
    if (message.content) blocks.push({ type: 'text', text: message.content });
    for (const att of message.attachments ?? []) {
     if (att.mimeType === 'application/pdf') {
      blocks.push({
       type: 'document',
       source: { type: 'base64', media_type: 'application/pdf', data: att.base64Data }
      });
     } else if (att.mimeType.startsWith('image/')) {
      blocks.push({
       type: 'image',
       source: { type: 'base64', media_type: att.mimeType, data: att.base64Data }
      });
     } else {
      blocks.push({ type: 'text', text: `[Attachment omitted: ${att.filename} (${att.mimeType})]` });
     }
    }
    if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
    const prev = apiMessages[apiMessages.length - 1];
    if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
     prev.content.push(...blocks);
    } else {
     apiMessages.push({ role: 'user', content: blocks });
    }
    continue;
   }
   if (message.role === 'assistant') {
    const blocks: Record<string, unknown>[] = [];
    if (message.content) blocks.push({ type: 'text', text: message.content });
    for (const call of message.toolCalls ?? []) {
     blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
    }
    if (blocks.length > 0) apiMessages.push({ role: 'assistant', content: blocks });
    continue;
   }
   if (message.role === 'tool') {
    const block = { type: 'tool_result', tool_use_id: message.toolCallId, content: message.content };
    const prev = apiMessages[apiMessages.length - 1];
    if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
     prev.content.push(block);
    } else {
     apiMessages.push({ role: 'user', content: [block] });
    }
   }
  }
  const payload: Record<string, unknown> = {
   model: model || ANTHROPIC_DEFAULT_MODEL,
   max_tokens: clampMaxOutputTokens(options.maxOutputTokens, 2048),
   messages: apiMessages
  };
  if (systemParts.length > 0) payload.system = systemParts.join('\n\n');
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
   payload.temperature = Math.max(0, Math.min(options.temperature, 1));
  }
  if (options.tools && options.tools.length > 0) {
   payload.tools = options.tools.map(t => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters
   }));
  }
  let response: Response;
  try {
   response = await edgeFetch(
    'https://api.anthropic.com/v1/messages',
    {
     method: 'POST',
     headers: {
      'x-api-key': options.apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'Content-Type': 'application/json'
     },
     body: JSON.stringify(payload)
    },
    fetchImpl,
    'api.anthropic.com'
   );
  } catch (err) {
   if (err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') throw err;
   throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
  }
  if (response.status !== 200) {
   throw sanitizeAiStatusError(response.status, headersToRecord(response.headers), model);
  }
  const data = (await readJsonSafe(response)) as {
   content?: { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown }[];
   stop_reason?: unknown;
   usage?: unknown;
  } | null;
  const blocks = Array.isArray(data?.content) ? data.content : [];
  const texts: string[] = [];
  const toolCalls: AiToolCall[] = [];
  let idx = 0;
  for (const block of blocks) {
   if (!block || typeof block !== 'object') continue;
   if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
   else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name) {
    const id = typeof block.id === 'string' && block.id ? block.id : `anthropic-call-${idx}`;
    idx++;
    toolCalls.push({ id, name: block.name, args: parseToolArgs(block.input) });
   }
  }
  const finishReason: AiTurnResponse['finishReason'] =
   toolCalls.length > 0 || data?.stop_reason === 'tool_use'
    ? 'tool_calls'
    : data?.stop_reason === 'end_turn'
      ? 'stop'
      : data?.stop_reason === 'max_tokens'
        ? 'length'
        : typeof data?.stop_reason === 'string' && data.stop_reason
          ? 'other'
          : undefined;
  const usage = extractAnthropicUsage(data);
  return {
   text: texts.join(''),
   toolCalls,
   ...(finishReason ? { finishReason } : {}),
   model,
   provider: 'anthropic',
   ...(usage ? { usage } : {})
  };
 }

 // OpenAI-compatible protocol (preset providers + SSRF-validated custom baseUrl)
 const endpointBase =
  options.provider === 'custom'
   ? validateCustomBaseUrl(options.baseUrl ?? '')
   : meta.baseUrl;
 const endpointUrl = `${endpointBase}/chat/completions`;
 const payload: Record<string, unknown> = {
  model,
  messages: options.messages.map(message => {
   if (message.role === 'tool') {
    return {
     role: 'tool',
     tool_call_id: message.toolCallId,
     name: message.name,
     content: message.content
    };
   }
   if (message.role === 'assistant') {
    const entry: Record<string, unknown> = {
     role: 'assistant',
     content: message.content || (message.toolCalls?.length ? null : '')
    };
    if (message.toolCalls && message.toolCalls.length > 0) {
     entry.tool_calls = message.toolCalls.map(call => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) }
     }));
    }
    return entry;
   }
   if (message.role === 'user' && message.attachments && message.attachments.length > 0) {
    const parts: Record<string, unknown>[] = [];
    if (message.content) parts.push({ type: 'text', text: message.content });
    for (const att of message.attachments) {
     if (att.mimeType.startsWith('image/')) {
      parts.push({
       type: 'image_url',
       image_url: { url: `data:${att.mimeType};base64,${att.base64Data}` }
      });
     } else {
      parts.push({
       type: 'text',
       text: `[PDF/binary attachment not supported inline by this OpenAI-compatible provider: ${att.filename} (${att.mimeType})]`
      });
     }
    }
    return { role: 'user', content: parts };
   }
   return { role: message.role, content: message.content };
  }),
  max_tokens: clampMaxOutputTokens(options.maxOutputTokens, 2048),
  stream: false
 };
 if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
  payload.temperature = Math.max(0, Math.min(options.temperature, 2));
 }
 if (options.tools && options.tools.length > 0) {
  payload.tools = options.tools.map(t => ({
   type: 'function',
   function: { name: t.name, description: t.description, parameters: t.parameters }
  }));
  payload.tool_choice = 'auto';
 }

 let response: Response;
 try {
  if (options.provider === 'custom') {
   // Host was already strictly verified by validateCustomBaseUrl above (public HTTPS FQDN, no port/userinfo/query).
   response = await fetchImpl(endpointUrl, {
    method: 'POST',
    headers: {
     Authorization: `Bearer ${options.apiKey}`,
     'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload),
    redirect: 'manual'
   });
  } else {
   response = await edgeFetch(
    endpointUrl,
    {
     method: 'POST',
     headers: {
      Authorization: `Bearer ${options.apiKey}`,
      'Content-Type': 'application/json'
     },
     body: JSON.stringify(payload)
    },
    fetchImpl,
    meta.host
   );
  }
 } catch (err) {
  if (err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') throw err;
  throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
 }
 if (response.status === 400) {
  const errBody = await readJsonSafe(response);
  const errText = JSON.stringify(errBody ?? '').toLowerCase();
  const retryPayload: Record<string, unknown> = { ...payload };
  let modified = false;
  if (errText.includes('max_tokens') || errText.includes('max_completion_tokens')) {
   delete retryPayload.max_tokens;
   retryPayload.max_completion_tokens = clampMaxOutputTokens(options.maxOutputTokens, 2048);
   modified = true;
  }
  if (errText.includes('temperature') && 'temperature' in retryPayload) {
   delete retryPayload.temperature;
   modified = true;
  }
  if (!modified) {
   throw sanitizeAiStatusError(400, headersToRecord(response.headers), model);
  }
  try {
   response =
    options.provider === 'custom'
     ? await fetchImpl(endpointUrl, {
        method: 'POST',
        headers: {
         Authorization: `Bearer ${options.apiKey}`,
         'Content-Type': 'application/json'
        },
        body: JSON.stringify(retryPayload),
        redirect: 'manual'
       })
     : await edgeFetch(
        endpointUrl,
        {
         method: 'POST',
         headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json'
         },
         body: JSON.stringify(retryPayload)
        },
        fetchImpl,
        meta.host
       );
  } catch (err) {
   if (err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') throw err;
   throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
  }
 }
 if (response.status !== 200) {
  if (response.status === 400) {
   const errBody = await readJsonSafe(response);
   const classified = classifyGeminiHttp400(errBody);
   if (classified) throw classified;
  }
  throw sanitizeAiStatusError(response.status, headersToRecord(response.headers), model);
 }
 const data = (await readJsonSafe(response)) as {
  choices?: {
   message?: {
    content?: unknown;
    tool_calls?: { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[];
   };
   finish_reason?: unknown;
  }[];
  usage?: unknown;
 } | null;
 const choice = data?.choices?.[0];
 const msg = choice?.message;
 const text = typeof msg?.content === 'string' ? msg.content : '';
 const rawCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
 const toolCalls: AiToolCall[] = [];
 let idx = 0;
 for (const tc of rawCalls) {
  const name = tc?.function?.name;
  if (typeof name !== 'string' || !name) continue;
  const id = typeof tc.id === 'string' && tc.id ? tc.id : `oai-call-${idx}`;
  idx++;
  toolCalls.push({ id, name, args: parseToolArgs(tc.function?.arguments) });
 }
 const finishReason: AiTurnResponse['finishReason'] =
  toolCalls.length > 0 || choice?.finish_reason === 'tool_calls'
   ? 'tool_calls'
   : choice?.finish_reason === 'stop'
     ? 'stop'
     : choice?.finish_reason === 'length'
       ? 'length'
       : typeof choice?.finish_reason === 'string' && choice.finish_reason
         ? 'other'
         : undefined;
 const usage = extractOpenAiUsage(data);
 return {
  text,
  toolCalls,
  ...(finishReason ? { finishReason } : {}),
  model,
  provider: options.provider,
  ...(usage ? { usage } : {})
 };
}

// ---------- Google Workspace App Helpers (Tasks, Drive RO, Docs, Sheets, Contacts RO, Slides RO) ----------

function safeResourceId(id: string, label: string, allowAtDefault = false): string {
 const trimmed = String(id ?? '').trim();
 if (allowAtDefault && trimmed === '@default') return '@default';
 if (!trimmed || trimmed.length > 200 || !/^[A-Za-z0-9_.:-]+$/.test(trimmed) || trimmed.includes('..')) {
  throw new AppError('INVALID_INPUT', `Invalid ${label} identifier`);
 }
 return trimmed;
}

async function googleWriteJson(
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

// ----- Google Tasks -----

export interface GoogleTaskListView {
 id: string;
 title: string;
 updated?: string;
}

export interface GoogleTaskView {
 id: string;
 title: string;
 notes?: string;
 status: 'needsAction' | 'completed';
 due?: string;
 updated?: string;
 webViewLink?: string;
}

function parseGoogleTask(raw: unknown): GoogleTaskView {
 const item = asObject(raw);
 if (typeof item.id !== 'string' || !item.id) {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google Tasks returned an invalid task');
 }
 return {
  id: item.id,
  title: typeof item.title === 'string' ? item.title : '(Untitled task)',
  ...(typeof item.notes === 'string' ? { notes: item.notes } : {}),
  status: item.status === 'completed' ? 'completed' : 'needsAction',
  ...(typeof item.due === 'string' ? { due: item.due } : {}),
  ...(typeof item.updated === 'string' ? { updated: item.updated } : {}),
  ...(typeof item.webViewLink === 'string' ? { webViewLink: item.webViewLink } : {})
 };
}

export async function listTaskListsAsync(options: {
 accessToken: string;
 maxResults?: number;
 fetchImpl?: typeof fetch;
}): Promise<GoogleTaskListView[]> {
 const maxResults = Math.max(1, Math.min(Math.floor(options.maxResults ?? 50), 100));
 const data = await googleGetJson(
  `https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=${maxResults}`,
  options.accessToken,
  'tasks.googleapis.com',
  options.fetchImpl
 );
 const items = Array.isArray(data.items) ? data.items : [];
 return items.map(raw => {
  const item = asObject(raw);
  if (typeof item.id !== 'string' || !item.id) {
   throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google Tasks returned an invalid task list');
  }
  return {
   id: item.id,
   title: typeof item.title === 'string' ? item.title : item.id,
   ...(typeof item.updated === 'string' ? { updated: item.updated } : {})
  };
 });
}

export async function listTasksAsync(options: {
 accessToken: string;
 tasklistId?: string;
 showCompleted?: boolean;
 maxResults?: number;
 fetchImpl?: typeof fetch;
}): Promise<GoogleTaskView[]> {
 const listId = safeResourceId(options.tasklistId ?? '@default', 'tasklist', true);
 const maxResults = Math.max(1, Math.min(Math.floor(options.maxResults ?? 50), 100));
 const showCompleted = options.showCompleted === true;
 const params = new URLSearchParams({
  maxResults: String(maxResults),
  showCompleted: String(showCompleted),
  showHidden: String(showCompleted)
 });
 const data = await googleGetJson(
  `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks?${params.toString()}`,
  options.accessToken,
  'tasks.googleapis.com',
  options.fetchImpl
 );
 const items = Array.isArray(data.items) ? data.items : [];
 return items.map(parseGoogleTask);
}

export async function createGoogleTaskAsync(options: {
 accessToken: string;
 tasklistId?: string;
 title: string;
 notes?: string;
 due?: string;
 fetchImpl?: typeof fetch;
}): Promise<GoogleTaskView> {
 const listId = safeResourceId(options.tasklistId ?? '@default', 'tasklist', true);
 const title = options.title.trim();
 if (!title || title.length > 1024) {
  throw new AppError('INVALID_INPUT', 'Task title must be between 1 and 1024 characters');
 }
 const body: Record<string, unknown> = { title };
 if (options.notes !== undefined) body.notes = options.notes.slice(0, 8192);
 if (options.due !== undefined && options.due.trim()) body.due = options.due.trim();
 const data = await googleWriteJson(
  `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks`,
  'POST',
  options.accessToken,
  'tasks.googleapis.com',
  body,
  options.fetchImpl
 );
 return parseGoogleTask(data);
}

export async function completeGoogleTaskAsync(options: {
 accessToken: string;
 tasklistId?: string;
 taskId: string;
 fetchImpl?: typeof fetch;
}): Promise<GoogleTaskView> {
 const listId = safeResourceId(options.tasklistId ?? '@default', 'tasklist', true);
 const taskId = safeResourceId(options.taskId, 'task');
 const data = await googleWriteJson(
  `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
  'PATCH',
  options.accessToken,
  'tasks.googleapis.com',
  { status: 'completed' },
  options.fetchImpl
 );
 return parseGoogleTask(data);
}

// ----- Google Drive (strictly read-only metadata/search) -----

export interface DriveFileMetadata {
 id: string;
 name: string;
 mimeType: string;
 modifiedTime?: string;
 webViewLink?: string;
 size?: string;
}

const DRIVE_FIELDS = 'id,name,mimeType,modifiedTime,webViewLink,size';

function parseDriveFile(raw: unknown): DriveFileMetadata {
 const item = asObject(raw);
 if (typeof item.id !== 'string' || !item.id || typeof item.name !== 'string') {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google Drive returned invalid file metadata');
 }
 return {
  id: item.id,
  name: item.name,
  mimeType: typeof item.mimeType === 'string' ? item.mimeType : 'application/octet-stream',
  ...(typeof item.modifiedTime === 'string' ? { modifiedTime: item.modifiedTime } : {}),
  ...(typeof item.webViewLink === 'string' ? { webViewLink: item.webViewLink } : {}),
  ...(typeof item.size === 'string' ? { size: item.size } : {})
 };
}

export async function searchDriveFilesAsync(options: {
 accessToken: string;
 q?: string;
 mimeType?: string;
 pageSize?: number;
 orderBy?: string;
 fetchImpl?: typeof fetch;
}): Promise<DriveFileMetadata[]> {
 const pageSize = Math.max(1, Math.min(Math.floor(options.pageSize ?? 20), 100));
 const clauses: string[] = ['trashed = false'];
 if (options.mimeType && options.mimeType.trim()) {
  const mime = options.mimeType.trim();
  if (!/^[-A-Za-z0-9.+/_]{1,200}$/.test(mime)) {
   throw new AppError('INVALID_INPUT', 'Invalid MIME type filter');
  }
  clauses.push(`mimeType = '${mime}'`);
 }
 if (options.q && options.q.trim()) {
  const rawQ = options.q.trim().slice(0, 1000);
  if (/[\r\n\0]/.test(rawQ)) throw new AppError('INVALID_INPUT', 'Invalid Drive search query');
  // Check balanced parentheses before embedding.
  let depth = 0;
  for (const ch of rawQ) {
   if (ch === '(') depth++;
   else if (ch === ')') {
    depth--;
    if (depth < 0) throw new AppError('INVALID_INPUT', 'Invalid Drive search query parentheses');
   }
  }
  if (depth !== 0) throw new AppError('INVALID_INPUT', 'Invalid Drive search query parentheses');
  const hasDriveOperator = /\b(?:contains|in|and|or|not)\b|[=<>]/i.test(rawQ);
  if (hasDriveOperator) {
   clauses.push(`(${rawQ})`);
  } else {
   const escaped = rawQ.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
   clauses.push(`name contains '${escaped}'`);
  }
 }
 const params = new URLSearchParams({
  q: clauses.join(' and '),
  pageSize: String(pageSize),
  fields: `files(${DRIVE_FIELDS})`
 });
 if (options.orderBy && options.orderBy.trim()) {
  const order = options.orderBy.trim();
  if (!/^[A-Za-z0-9_, ]{1,120}$/.test(order)) {
   throw new AppError('INVALID_INPUT', 'Invalid Drive orderBy clause');
  }
  params.set('orderBy', order);
 }
 const data = await googleGetJson(
  `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
  options.accessToken,
  'www.googleapis.com',
  options.fetchImpl
 );
 const files = Array.isArray(data.files) ? data.files : [];
 return files.map(parseDriveFile);
}

export async function getDriveFileMetadataAsync(options: {
 accessToken: string;
 fileId: string;
 fetchImpl?: typeof fetch;
}): Promise<DriveFileMetadata> {
 const fileId = safeResourceId(options.fileId, 'Drive file');
 const data = await googleGetJson(
  `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=${DRIVE_FIELDS}`,
  options.accessToken,
  'www.googleapis.com',
  options.fetchImpl
 );
 return parseDriveFile(data);
}

// ----- Google Docs -----

export interface GoogleDocContent {
 documentId: string;
 title: string;
 text: string;
 truncated: boolean;
}

function extractParagraphText(paragraph: Record<string, unknown>): string {
 const elements = Array.isArray(paragraph.elements) ? paragraph.elements : [];
 const parts: string[] = [];
 for (const el of elements) {
  if (!el || typeof el !== 'object') continue;
  const run = (el as Record<string, unknown>).textRun;
  if (run && typeof run === 'object' && typeof (run as Record<string, unknown>).content === 'string') {
   parts.push((run as Record<string, unknown>).content as string);
  }
 }
 const joined = parts.join('').replace(/\n+$/, '');
 const style = paragraph.paragraphStyle as Record<string, unknown> | undefined;
 const named = typeof style?.namedStyleType === 'string' ? style.namedStyleType : '';
 const headingMatch = named.match(/^HEADING_([1-6])$/);
 if (headingMatch && joined.trim()) {
  return `${'#'.repeat(Number(headingMatch[1]))} ${joined.trim()}`;
 }
 return joined;
}

function flattenDocElements(content: unknown, maxChars: number): { text: string; truncated: boolean } {
 const lines: string[] = [];
 let length = 0;
 let truncated = false;

 const pushLine = (line: string): void => {
  if (truncated) return;
  const addition = lines.length > 0 ? `\n${line}` : line;
  if (length + addition.length > maxChars) {
   const remaining = maxChars - length;
   if (remaining > 0) lines.push(addition.slice(0, remaining).replace(/^\n/, ''));
   truncated = true;
   return;
  }
  lines.push(line);
  length += addition.length;
 };

 const visitList = (list: unknown): void => {
  if (!Array.isArray(list)) return;
  for (const item of list) {
   if (truncated || !item || typeof item !== 'object') break;
   const el = item as Record<string, unknown>;
   if (el.paragraph && typeof el.paragraph === 'object') {
    const line = extractParagraphText(el.paragraph as Record<string, unknown>);
    if (line.trim()) pushLine(line);
   } else if (el.table && typeof el.table === 'object') {
    const rows = Array.isArray((el.table as Record<string, unknown>).tableRows)
     ? ((el.table as Record<string, unknown>).tableRows as unknown[])
     : [];
    for (const rawRow of rows) {
     if (truncated || !rawRow || typeof rawRow !== 'object') break;
     const cells = Array.isArray((rawRow as Record<string, unknown>).tableCells)
      ? ((rawRow as Record<string, unknown>).tableCells as unknown[])
      : [];
     const cellTexts: string[] = [];
     for (const rawCell of cells) {
      if (!rawCell || typeof rawCell !== 'object') continue;
      const inner = flattenDocElements((rawCell as Record<string, unknown>).content, Math.max(0, maxChars - length));
      cellTexts.push(inner.text.replace(/\n+/g, ' ').trim());
     }
     if (cellTexts.some(Boolean)) pushLine(cellTexts.join(' | '));
    }
   }
  }
 };

 visitList(content);
 return { text: lines.join('\n'), truncated };
}

export async function getDocTextAsync(options: {
 accessToken: string;
 documentId: string;
 maxChars?: number;
 fetchImpl?: typeof fetch;
}): Promise<GoogleDocContent> {
 const documentId = safeResourceId(options.documentId, 'document');
 const maxChars = Math.max(100, Math.min(Math.floor(options.maxChars ?? 32000), 100000));
 const data = await googleGetJson(
  `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}`,
  options.accessToken,
  'docs.googleapis.com',
  options.fetchImpl
 );
 const body = data.body && typeof data.body === 'object' ? (data.body as Record<string, unknown>) : {};
 const flattened = flattenDocElements(body.content, maxChars);
 return {
  documentId: typeof data.documentId === 'string' ? data.documentId : documentId,
  title: typeof data.title === 'string' ? data.title : '(Untitled document)',
  text: flattened.text,
  truncated: flattened.truncated
 };
}

export async function createDocAsync(options: {
 accessToken: string;
 title: string;
 bodyText?: string;
 fetchImpl?: typeof fetch;
}): Promise<{ documentId: string; title: string; documentUrl: string }> {
 const title = options.title.trim();
 if (!title || title.length > 500) {
  throw new AppError('INVALID_INPUT', 'Document title must be between 1 and 500 characters');
 }
 const created = await googleWriteJson(
  'https://docs.googleapis.com/v1/documents',
  'POST',
  options.accessToken,
  'docs.googleapis.com',
  { title },
  options.fetchImpl
 );
 const documentId = typeof created.documentId === 'string' ? created.documentId : '';
 if (!documentId) {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google Docs did not return a document ID');
 }
 if (options.bodyText && options.bodyText.length > 0) {
  await googleWriteJson(
   `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}:batchUpdate`,
   'POST',
   options.accessToken,
   'docs.googleapis.com',
   {
    requests: [
     {
      insertText: {
       location: { index: 1 },
       text: options.bodyText.slice(0, 100000)
      }
     }
    ]
   },
   options.fetchImpl
  );
 }
 return {
  documentId,
  title: typeof created.title === 'string' ? created.title : title,
  documentUrl: `https://docs.google.com/document/d/${encodeURIComponent(documentId)}/edit`
 };
}

// ----- Google Sheets -----

export interface SheetValuesResult {
 spreadsheetId: string;
 range: string;
 values: string[][];
 truncated: boolean;
}

function validateSheetRange(range: string): string {
 const trimmed = String(range ?? '').trim();
 if (!trimmed || trimmed.length > 200 || /[\r\n\0]/.test(trimmed)) {
  throw new AppError('INVALID_INPUT', 'Provide a valid A1 sheet range');
 }
 return trimmed;
}

export async function getSheetValuesAsync(options: {
 accessToken: string;
 spreadsheetId: string;
 range: string;
 maxRows?: number;
 maxCols?: number;
 fetchImpl?: typeof fetch;
}): Promise<SheetValuesResult> {
 const spreadsheetId = safeResourceId(options.spreadsheetId, 'spreadsheet');
 const range = validateSheetRange(options.range);
 const maxRows = Math.max(1, Math.min(Math.floor(options.maxRows ?? 200), 1000));
 const maxCols = Math.max(1, Math.min(Math.floor(options.maxCols ?? 50), 200));
 const data = await googleGetJson(
  `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`,
  options.accessToken,
  'sheets.googleapis.com',
  options.fetchImpl
 );
 const rawRows = Array.isArray(data.values) ? data.values : [];
 let truncated = rawRows.length > maxRows;
 const values = rawRows.slice(0, maxRows).map(rawRow => {
  if (!Array.isArray(rawRow)) return [];
  if (rawRow.length > maxCols) truncated = true;
  return rawRow.slice(0, maxCols).map(cell => (cell === null || cell === undefined ? '' : String(cell)));
 });
 return {
  spreadsheetId,
  range: typeof data.range === 'string' ? data.range : range,
  values,
  truncated
 };
}

export async function appendSheetRowAsync(options: {
 accessToken: string;
 spreadsheetId: string;
 range: string;
 values: (string | number | boolean | null)[];
 forbiddenSpreadsheetIds?: string[];
 fetchImpl?: typeof fetch;
}): Promise<{ spreadsheetId: string; updatedRange?: string; updatedRows: number }> {
 const spreadsheetId = safeResourceId(options.spreadsheetId, 'spreadsheet');
 const forbidden = (options.forbiddenSpreadsheetIds ?? [])
  .map(id => String(id ?? '').trim())
  .filter(Boolean);
 if (forbidden.includes(spreadsheetId)) {
  throw new AppError(
   'FORBIDDEN_SPREADSHEET',
   'Modifying OrbitDesk internal storage spreadsheet is not allowed'
  );
 }
 const range = validateSheetRange(options.range);
 if (!Array.isArray(options.values) || options.values.length === 0 || options.values.length > 200) {
  throw new AppError('INVALID_INPUT', 'Provide between 1 and 200 cell values to append');
 }
 // Use valueInputOption=RAW so untrusted strings can never be evaluated as formulas.
 const params = new URLSearchParams({
  valueInputOption: 'RAW',
  insertDataOption: 'INSERT_ROWS'
 });
 const data = await googleWriteJson(
  `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append?${params.toString()}`,
  'POST',
  options.accessToken,
  'sheets.googleapis.com',
  { values: [options.values] },
  options.fetchImpl
 );
 const updates = data.updates && typeof data.updates === 'object' ? (data.updates as Record<string, unknown>) : {};
 return {
  spreadsheetId,
  ...(typeof updates.updatedRange === 'string' ? { updatedRange: updates.updatedRange } : {}),
  updatedRows: typeof updates.updatedRows === 'number' ? updates.updatedRows : 1
 };
}

// ----- Google Contacts (strictly read-only People API) -----

export interface ContactSummary {
 resourceName: string;
 name: string;
 emails: string[];
 phones: string[];
 organizations: string[];
}

function parsePerson(raw: unknown): ContactSummary {
 const person = asObject(raw);
 const names = Array.isArray(person.names) ? person.names : [];
 const primaryName = names
  .map(n => (n && typeof n === 'object' ? (n as Record<string, unknown>) : null))
  .find(n => typeof n?.displayName === 'string' && n.displayName);
 const emails = (Array.isArray(person.emailAddresses) ? person.emailAddresses : [])
  .map(e => (e && typeof e === 'object' ? (e as Record<string, unknown>).value : null))
  .filter((v): v is string => typeof v === 'string' && v.length > 0);
 const phones = (Array.isArray(person.phoneNumbers) ? person.phoneNumbers : [])
  .map(p => (p && typeof p === 'object' ? (p as Record<string, unknown>).value : null))
  .filter((v): v is string => typeof v === 'string' && v.length > 0);
 const organizations = (Array.isArray(person.organizations) ? person.organizations : [])
  .map(o => {
   if (!o || typeof o !== 'object') return '';
   const org = o as Record<string, unknown>;
   const orgName = typeof org.name === 'string' ? org.name : '';
   const title = typeof org.title === 'string' ? org.title : '';
   return [orgName, title].filter(Boolean).join(' — ');
  })
  .filter(Boolean);
 return {
  resourceName: typeof person.resourceName === 'string' ? person.resourceName : '',
  name: typeof primaryName?.displayName === 'string' ? primaryName.displayName : emails[0] ?? '(Unnamed)',
  emails,
  phones,
  organizations
 };
}

export async function searchContactsAsync(options: {
 accessToken: string;
 query?: string;
 pageSize?: number;
 fetchImpl?: typeof fetch;
}): Promise<ContactSummary[]> {
 const pageSize = Math.max(1, Math.min(Math.floor(options.pageSize ?? 20), 50));
 const query = (options.query ?? '').trim();
 if (query) {
  const params = new URLSearchParams({
   query: query.slice(0, 200),
   readMask: 'names,emailAddresses,phoneNumbers,organizations',
   pageSize: String(pageSize)
  });
  const data = await googleGetJson(
   `https://people.googleapis.com/v1/people:searchContacts?${params.toString()}`,
   options.accessToken,
   'people.googleapis.com',
   options.fetchImpl
  );
  const results = Array.isArray(data.results) ? data.results : [];
  return results
   .map(r => (r && typeof r === 'object' ? (r as Record<string, unknown>).person : null))
   .filter(Boolean)
   .map(parsePerson);
 }
 const params = new URLSearchParams({
  personFields: 'names,emailAddresses,phoneNumbers,organizations',
  pageSize: String(pageSize)
 });
 const data = await googleGetJson(
  `https://people.googleapis.com/v1/people/me/connections?${params.toString()}`,
  options.accessToken,
  'people.googleapis.com',
  options.fetchImpl
 );
 const connections = Array.isArray(data.connections) ? data.connections : [];
 return connections.map(parsePerson);
}

// ----- Google Slides (strictly read-only) -----

export interface SlideTextEntry {
 index: number;
 objectId: string;
 text: string;
 speakerNotes?: string;
}

export interface GoogleSlidesContent {
 presentationId: string;
 title: string;
 slides: SlideTextEntry[];
 text: string;
 truncated: boolean;
}

function extractTextFromShape(textObj: unknown): string {
 if (!textObj || typeof textObj !== 'object') return '';
 const elements = Array.isArray((textObj as Record<string, unknown>).textElements)
  ? ((textObj as Record<string, unknown>).textElements as unknown[])
  : [];
 const parts: string[] = [];
 for (const el of elements) {
  if (!el || typeof el !== 'object') continue;
  const run = (el as Record<string, unknown>).textRun;
  if (run && typeof run === 'object' && typeof (run as Record<string, unknown>).content === 'string') {
   parts.push((run as Record<string, unknown>).content as string);
  }
 }
 return parts.join('').replace(/\n+$/, '').trim();
}

function extractSlideElementsText(pageElements: unknown): string[] {
 if (!Array.isArray(pageElements)) return [];
 const lines: string[] = [];
 for (const raw of pageElements) {
  if (!raw || typeof raw !== 'object') continue;
  const el = raw as Record<string, unknown>;
  if (el.shape && typeof el.shape === 'object') {
   const txt = extractTextFromShape((el.shape as Record<string, unknown>).text);
   if (txt) lines.push(txt);
  } else if (el.table && typeof el.table === 'object') {
   const rows = Array.isArray((el.table as Record<string, unknown>).tableRows)
    ? ((el.table as Record<string, unknown>).tableRows as unknown[])
    : [];
   for (const rawRow of rows) {
    if (!rawRow || typeof rawRow !== 'object') continue;
    const cells = Array.isArray((rawRow as Record<string, unknown>).tableCells)
     ? ((rawRow as Record<string, unknown>).tableCells as unknown[])
     : [];
    const cellTexts = cells
     .map(c => (c && typeof c === 'object' ? extractTextFromShape((c as Record<string, unknown>).text) : ''))
     .filter(Boolean);
    if (cellTexts.length > 0) lines.push(cellTexts.join(' | '));
   }
  }
 }
 return lines;
}

export async function getSlidesTextAsync(options: {
 accessToken: string;
 presentationId: string;
 maxChars?: number;
 fetchImpl?: typeof fetch;
}): Promise<GoogleSlidesContent> {
 const presentationId = safeResourceId(options.presentationId, 'presentation');
 const maxChars = Math.max(100, Math.min(Math.floor(options.maxChars ?? 32000), 100000));
 const data = await googleGetJson(
  `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(presentationId)}`,
  options.accessToken,
  'slides.googleapis.com',
  options.fetchImpl
 );
 const rawSlides = Array.isArray(data.slides) ? data.slides : [];
 const slides: SlideTextEntry[] = [];
 const combinedLines: string[] = [];
 let totalChars = 0;
 let truncated = false;

 for (let i = 0; i < rawSlides.length; i++) {
  if (truncated) break;
  const raw = rawSlides[i];
  if (!raw || typeof raw !== 'object') continue;
  const slide = raw as Record<string, unknown>;
  const objectId = typeof slide.objectId === 'string' ? slide.objectId : `slide-${i + 1}`;
  const slideText = extractSlideElementsText(slide.pageElements).join('\n');

  let speakerNotes = '';
  const notesPage =
   slide.slideProperties && typeof slide.slideProperties === 'object'
    ? ((slide.slideProperties as Record<string, unknown>).notesPage as Record<string, unknown> | undefined)
    : undefined;
  if (notesPage) {
   const notesId =
    notesPage.notesProperties && typeof notesPage.notesProperties === 'object'
     ? (notesPage.notesProperties as Record<string, unknown>).speakerNotesObjectId
     : undefined;
   const notesElements = Array.isArray(notesPage.pageElements) ? notesPage.pageElements : [];
   if (typeof notesId === 'string' && notesId) {
    const matched = notesElements.find(
     e => e && typeof e === 'object' && (e as Record<string, unknown>).objectId === notesId
    );
    if (matched && typeof matched === 'object') {
     speakerNotes = extractTextFromShape(
      ((matched as Record<string, unknown>).shape as Record<string, unknown> | undefined)?.text
     );
    }
   } else {
    speakerNotes = extractSlideElementsText(notesElements).join('\n');
   }
  }

  slides.push({
   index: i + 1,
   objectId,
   text: slideText,
   ...(speakerNotes ? { speakerNotes } : {})
  });

  const block = `--- Slide ${i + 1} ---\n${slideText}${speakerNotes ? `\n[Notes] ${speakerNotes}` : ''}`;
  if (totalChars + block.length > maxChars) {
   const remaining = maxChars - totalChars;
   if (remaining > 0) combinedLines.push(block.slice(0, remaining));
   truncated = true;
  } else {
   combinedLines.push(block);
   totalChars += block.length + 1;
  }
 }

 return {
  presentationId: typeof data.presentationId === 'string' ? data.presentationId : presentationId,
  title: typeof data.title === 'string' ? data.title : '(Untitled presentation)',
  slides,
  text: combinedLines.join('\n\n'),
  truncated
 };
}
