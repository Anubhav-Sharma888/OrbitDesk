import { DEFAULT_GEMINI_MODEL } from '../ai/gemini.js';
import {
 AI_MODEL_PATTERN,
 clampMaxOutputTokens,
 parseRetryAfter,
 parseToolArgs,
 type AiMessage,
 type AiToolCall,
 type AiToolDefinition,
 type AiTurnResponse
} from '../ai/provider.js';
import {
 assertCalendarOwnership,
 type CalendarEvent,
 type ManagedCalendarEvent
} from '../providers/google-calendar.js';
import { AppError, type CalendarView, type Clock, type SourceItem } from '../shared/contracts.js';
import { providerId, sourceConnectionId } from '../tasks/correlate.js';
import { classroomDue } from '../tasks/deadlines.js';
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
 'oauth2.googleapis.com'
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

function encodeMimeSubject(subject: string): string {
 const safe = headerSafe(subject, 'subject');
 const prefixed = /^re:/i.test(safe.trim()) ? safe : `Re: ${safe}`;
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
 } catch {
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

export async function syncGmailAsync(options: {
 connectionId: string;
 accessToken: string;
 maxMessages?: number;
 concurrency?: number;
 query?: string;
 clock?: Clock;
 fetchImpl?: typeof fetch;
}): Promise<{ items: SourceItem[]; historyId?: string }> {
 sourceConnectionId(options.connectionId);
 const clock = options.clock ?? defaultClock;
 const maxMessages = Math.max(1, Math.min(Math.floor(options.maxMessages ?? 20), 100));
 const concurrency = options.concurrency ?? 6;
 const query = options.query ?? 'newer_than:30d';

 const [profileData, listData] = await Promise.all([
  googleGetJson(
   'https://gmail.googleapis.com/gmail/v1/users/me/profile',
   options.accessToken,
   'gmail.googleapis.com',
   options.fetchImpl
  ),
  googleGetJson(
   `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${maxMessages}&q=${encodeURIComponent(query)}`,
   options.accessToken,
   'gmail.googleapis.com',
   options.fetchImpl
  )
 ]);

 const historyId =
  typeof profileData.historyId === 'string' && profileData.historyId.length <= 200
   ? profileData.historyId
   : undefined;
 const rawMessages = Array.isArray(listData.messages) ? listData.messages.slice(0, maxMessages) : [];
 const messageIds = rawMessages.map(m => providerId(String(asObject(m).id ?? '')));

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
 concurrency?: number;
 clock?: Clock;
 fetchImpl?: typeof fetch;
}): Promise<{ items: SourceItem[] }> {
 sourceConnectionId(options.connectionId);
 const clock = options.clock ?? defaultClock;
 const maxCourses = Math.max(1, Math.min(Math.floor(options.maxCourses ?? 20), 50));
 const maxWork = Math.max(1, Math.min(Math.floor(options.maxCourseworkPerCourse ?? 20), 100));
 const concurrency = options.concurrency ?? 6;

 const coursesData = await googleGetJson(
  `https://classroom.googleapis.com/v1/courses?studentId=me&courseStates=ACTIVE&pageSize=${maxCourses}`,
  options.accessToken,
  'classroom.googleapis.com',
  options.fetchImpl
 );
 const rawCourses = Array.isArray(coursesData.courses) ? coursesData.courses.slice(0, maxCourses) : [];
 const courseIds = rawCourses
  .map(c => asObject(c))
  .filter(c => c.courseState === undefined || c.courseState === 'ACTIVE')
  .map(c => providerId(String(c.id ?? '')));

 const perCourseItems = await runBounded(courseIds, concurrency, async courseId => {
  const workData = await googleGetJson(
   `https://classroom.googleapis.com/v1/courses/${courseId}/courseWork?courseWorkStates=PUBLISHED&pageSize=${maxWork}`,
   options.accessToken,
   'classroom.googleapis.com',
   options.fetchImpl
  );
  const rawWork = Array.isArray(workData.courseWork) ? workData.courseWork.slice(0, maxWork) : [];
  const published = rawWork.map(w => asObject(w)).filter(w => w.state === 'PUBLISHED');

  return runBounded(published, concurrency, async w => {
   const id = providerId(String(w.id ?? ''));
   if (w.courseId !== undefined && w.courseId !== courseId) {
    throw new AppError('INVALID_PROVIDER_RESPONSE', 'Classroom returned coursework from another course');
   }
   if (typeof w.title !== 'string' || !w.title) {
    throw new AppError('INVALID_PROVIDER_RESPONSE', 'Classroom returned coursework without a title');
   }
   const stamp = (v: unknown) =>
    typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : clock.iso();
   let submissionState: string | undefined;
   try {
    const subData = await googleGetJson(
     `https://classroom.googleapis.com/v1/courses/${courseId}/courseWork/${id}/studentSubmissions?userId=me&pageSize=10`,
     options.accessToken,
     'classroom.googleapis.com',
     options.fetchImpl
    );
    const subs = Array.isArray(subData.studentSubmissions) ? subData.studentSubmissions : [];
    for (const s of subs) {
     const sub = asObject(s);
     if (
      typeof sub.state === 'string' &&
      ['NEW', 'CREATED', 'TURNED_IN', 'RETURNED', 'RECLAIMED_BY_STUDENT'].includes(sub.state)
     ) {
      submissionState = sub.state;
     }
    }
   } catch (error) {
    if (error instanceof AppError && error.code === 'REAUTH_REQUIRED') throw error;
    submissionState = undefined;
   }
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
    ...(submissionState ? { submissionState } : {})
   };
  });
 });

 return { items: perCourseItems.flat() };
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
 return {
  id: item.id,
  etag: item.etag,
  start,
  end,
  ...(typeof item.status === 'string' ? { status: item.status } : {}),
  ...(typeof item.summary === 'string' ? { summary: item.summary } : {}),
  ...(typeof item.description === 'string' ? { description: item.description } : {}),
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
 const url = isUpdate
  ? `${basePath}/${options.event.id}?sendUpdates=none`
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

// Explicit human-approved send route ONLY — never expose this helper to MCP or AI agent tools.
export async function sendGmailReplyAsync(options: {
 accessToken: string;
 to: string[];
 subject: string;
 body: string;
 threadId: string;
 inReplyTo?: string;
 references?: string;
 fetchImpl?: typeof fetch;
}): Promise<{ id: string; threadId: string }> {
 if (!Array.isArray(options.to) || options.to.length === 0) {
  throw new AppError('INVALID_INPUT', 'At least one reply recipient is required');
 }
 const threadId = providerId(options.threadId);
 const cleanTo = options.to.map(addr => headerSafe(addr.trim(), 'recipient'));
 const lines: string[] = [
  foldWords('To: ', cleanTo.map((addr, i) => (i < cleanTo.length - 1 ? `${addr},` : addr)), 998),
  encodeMimeSubject(options.subject)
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

 const response = await edgeFetch(
  'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
  {
   method: 'POST',
   headers: {
    Authorization: `Bearer ${options.accessToken}`,
    'Content-Type': 'application/json'
   },
   body: JSON.stringify({ raw: encodeBase64UrlUtf8(rawMime), threadId })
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
 return { id: data.id, threadId: typeof data.threadId === 'string' ? data.threadId : threadId };
}

interface GeminiPart {
 text?: unknown;
 thought?: unknown;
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

 for (const message of options.messages) {
  if (message.role === 'system') {
   if (message.content) systemParts.push(message.content);
   continue;
  }
  if (message.role === 'user') {
   contents.push({ role: 'user', parts: [{ text: message.content }] });
   continue;
  }
  if (message.role === 'assistant') {
   const parts: GeminiPart[] = [];
   if (message.content) parts.push({ text: message.content });
   for (const call of message.toolCalls ?? []) {
    if (call.id) callIdToName.set(call.id, call.name);
    const fc: { id?: string; name: string; args: Record<string, unknown> } = {
     name: call.name,
     args: call.args
    };
    if (call.id) fc.id = call.id;
    parts.push({ functionCall: fc });
   }
   if (parts.length > 0) contents.push({ role: 'model', parts });
   continue;
  }
  if (message.role === 'tool') {
   const resolvedName = callIdToName.get(message.toolCallId) ?? message.name;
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
   if (message.toolCallId) fr.id = message.toolCallId;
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
    functionDeclarations: options.tools.map(t => ({
     name: t.name,
     description: t.description,
     parameters: t.parameters
    }))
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
 } catch {
  throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
 }
 if (response.status === 429) {
  throw new AppError(
   'AI_RATE_LIMITED',
   'AI usage limit reached; structured sync remains usable',
   parseRetryAfter(headersToRecord(response.headers))
  );
 }
 if (response.status !== 200) {
  throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
 }

 const data = (await readJsonSafe(response)) as {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: unknown }[];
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
   const id = typeof rawId === 'string' && rawId ? rawId : `gemini-call-${callIndex}`;
   callIndex++;
   toolCalls.push({
    id,
    name: part.functionCall.name,
    args: parseToolArgs(part.functionCall.args)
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

 return {
  text: texts.join(''),
  toolCalls,
  ...(finishReason ? { finishReason } : {}),
  model,
  provider: 'gemini'
 };
}
