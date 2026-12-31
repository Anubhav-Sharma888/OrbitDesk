import { parseRetryAfter } from '../../ai/provider.js';
import { AppError, type Clock, type SourceItem } from '../../shared/contracts.js';
import { providerId, sourceConnectionId } from '../../tasks/correlate.js';
import {
 MAX_RAW_ATTACHMENT_BYTES,
 decodeAttachmentPayload,
 extractAttachmentManifest,
 type DecodedAttachmentResult,
 type GmailAttachmentMeta
} from '../attachments.js';
import {
 asObject,
 decodeBase64UrlUtf8,
 defaultClock,
 edgeFetch,
 encodeBase64UrlUtf8,
 encodeBase64Utf8,
 googleGetJson,
 googleGetJsonBounded,
 googleWriteJson,
 headerSafe,
 headersToRecord,
 readJsonSafe,
 runBounded,
 safeResourceId,
 textEncoder
} from './http.js';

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

export interface LiveGmailThreadMessage extends LiveGmailMessageFull {
 bodyTruncated?: boolean;
}

export interface LiveGmailThreadFull {
 connectionId: string;
 accountEmail: string;
 threadId: string;
 subject: string;
 messageCount: number;
 truncatedCount: number;
 messages: LiveGmailThreadMessage[];
}

const MAX_THREAD_MESSAGES = 5;
const MAX_THREAD_MSG_BODY_CHARS = 3500;
const MAX_THREAD_TOTAL_BODY_CHARS = 12000;

export async function readGmailThreadLiveAsync(options: {
 accessToken: string;
 connectionId: string;
 accountEmail: string;
 threadId: string;
 maxMessages?: number;
 fetchImpl?: typeof fetch;
}): Promise<LiveGmailThreadFull> {
 sourceConnectionId(options.connectionId);
 const id = providerId(options.threadId);
 const maxMessages = Math.max(1, Math.min(Math.floor(options.maxMessages ?? MAX_THREAD_MESSAGES), MAX_THREAD_MESSAGES));
 const data = await googleGetJson(
  `https://gmail.googleapis.com/gmail/v1/users/me/threads/${id}?format=full`,
  options.accessToken,
  'gmail.googleapis.com',
  options.fetchImpl
 );
 if (data.id !== id) {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Google returned a different thread');
 }
 const rawMessages = Array.isArray(data.messages) ? data.messages : [];
 const parsedMessages = rawMessages
  .map(entry => {
   const m = asObject(entry);
   const msgId = typeof m.id === 'string' && m.id ? providerId(m.id) : id;
   const payload = m.payload === undefined ? {} : asObject(m.payload);
   return {
    connectionId: options.connectionId,
    accountEmail: options.accountEmail,
    messageId: msgId,
    threadId: id,
    from: getHeaderValue(payload, 'from'),
    to: getHeaderValue(payload, 'to'),
    cc: getHeaderValue(payload, 'cc'),
    subject: getHeaderValue(payload, 'subject') || '(No subject)',
    date: getHeaderValue(payload, 'date'),
    snippet: typeof m.snippet === 'string' ? m.snippet.slice(0, 600) : '',
    internalDateMs: parseInternalDateMs(m.internalDate),
    rfcMessageId: getHeaderValue(payload, 'message-id'),
    references: getHeaderValue(payload, 'references'),
    body: extractMimeText(payload),
    attachments: extractAttachmentManifest(payload),
   };
  })
  .sort((a, b) => a.internalDateMs - b.internalDateMs);

 const truncatedCount = Math.max(0, parsedMessages.length - maxMessages);
 const recentSlice = parsedMessages.slice(-maxMessages);
 let remainingTotalChars = MAX_THREAD_TOTAL_BODY_CHARS;
 const boundedMessages: LiveGmailThreadMessage[] = [];
 for (const msg of recentSlice) {
  const cap = Math.max(0, Math.min(MAX_THREAD_MSG_BODY_CHARS, remainingTotalChars));
  const bodyTruncated = msg.body.length > cap;
  const body = bodyTruncated ? msg.body.slice(0, cap).trimEnd() : msg.body;
  remainingTotalChars = Math.max(0, remainingTotalChars - body.length);
  boundedMessages.push({
   ...msg,
   body,
   ...(bodyTruncated ? { bodyTruncated: true } : {}),
  });
 }

 const subject = boundedMessages[0]?.subject || parsedMessages[0]?.subject || '(No subject)';
 return {
  connectionId: options.connectionId,
  accountEmail: options.accountEmail,
  threadId: id,
  subject,
  messageCount: parsedMessages.length,
  truncatedCount,
  messages: boundedMessages,
 };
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
