import { AppError } from '../shared/contracts.js';

export type ZohoRegion = 'us' | 'in' | 'eu' | 'au' | 'jp' | 'sa' | 'ca';

export interface ZohoRegionConfig {
 region: ZohoRegion;
 label: string;
 domain: string;
 accountsDomain: string;
 mailDomain: string;
 accountsBaseUrl: string;
 mailApiBaseUrl: string;
}

export interface ZohoAccount {
 accountId: string;
 primaryEmailAddress: string;
 displayName: string;
 emailAddresses: string[];
 enabled: boolean;
 mailboxStatus?: string;
 incomingUserName?: string;
}

export interface ZohoMessageSummary {
 messageId: string;
 folderId: string;
 threadId?: string;
 subject: string;
 snippet: string;
 fromAddress: string;
 sender: string;
 toAddress: string;
 ccAddress?: string;
 receivedAt: string;
 hasAttachment: boolean;
 unread: boolean;
}

export interface ZohoMessageDetail extends ZohoMessageSummary {
 bodyText: string;
 bodyHtml: string;
 contentType: 'text' | 'html';
}

export interface ZohoAttachmentInfo {
 attachmentId: string;
 name: string;
 sizeBytes: number;
 contentType?: string;
 isInline: boolean;
}

export interface ZohoDraftRecord {
 messageId: string;
 accountId: string;
 fromAddress: string;
 toAddress: string;
 ccAddress?: string;
 subject: string;
 mailFormat: 'plaintext' | 'html';
 mode: 'draft';
 draftUrl?: string;
}

export const ZOHO_DEFAULT_REGION: ZohoRegion = 'us';

/**
 * Zoho Mail multi-DC catalog.
 * Note: Zoho's official Canada (ca) Multi-DC host is `zohocloud.ca`
 * (`https://accounts.zohocloud.ca` and `https://mail.zohocloud.ca/api`).
 */
export const ZOHO_REGIONS: Readonly<Record<ZohoRegion, ZohoRegionConfig>> = {
 us: {
  region: 'us',
  label: 'United States (.com)',
  domain: 'zoho.com',
  accountsDomain: 'accounts.zoho.com',
  mailDomain: 'mail.zoho.com',
  accountsBaseUrl: 'https://accounts.zoho.com',
  mailApiBaseUrl: 'https://mail.zoho.com/api'
 },
 in: {
  region: 'in',
  label: 'India (.in)',
  domain: 'zoho.in',
  accountsDomain: 'accounts.zoho.in',
  mailDomain: 'mail.zoho.in',
  accountsBaseUrl: 'https://accounts.zoho.in',
  mailApiBaseUrl: 'https://mail.zoho.in/api'
 },
 eu: {
  region: 'eu',
  label: 'Europe (.eu)',
  domain: 'zoho.eu',
  accountsDomain: 'accounts.zoho.eu',
  mailDomain: 'mail.zoho.eu',
  accountsBaseUrl: 'https://accounts.zoho.eu',
  mailApiBaseUrl: 'https://mail.zoho.eu/api'
 },
 au: {
  region: 'au',
  label: 'Australia (.com.au)',
  domain: 'zoho.com.au',
  accountsDomain: 'accounts.zoho.com.au',
  mailDomain: 'mail.zoho.com.au',
  accountsBaseUrl: 'https://accounts.zoho.com.au',
  mailApiBaseUrl: 'https://mail.zoho.com.au/api'
 },
 jp: {
  region: 'jp',
  label: 'Japan (.jp)',
  domain: 'zoho.jp',
  accountsDomain: 'accounts.zoho.jp',
  mailDomain: 'mail.zoho.jp',
  accountsBaseUrl: 'https://accounts.zoho.jp',
  mailApiBaseUrl: 'https://mail.zoho.jp/api'
 },
 sa: {
  region: 'sa',
  label: 'Saudi Arabia (.sa)',
  domain: 'zoho.sa',
  accountsDomain: 'accounts.zoho.sa',
  mailDomain: 'mail.zoho.sa',
  accountsBaseUrl: 'https://accounts.zoho.sa',
  mailApiBaseUrl: 'https://mail.zoho.sa/api'
 },
 ca: {
  region: 'ca',
  label: 'Canada (.ca / zohocloud.ca)',
  domain: 'zohocloud.ca',
  accountsDomain: 'accounts.zohocloud.ca',
  mailDomain: 'mail.zohocloud.ca',
  accountsBaseUrl: 'https://accounts.zohocloud.ca',
  mailApiBaseUrl: 'https://mail.zohocloud.ca/api'
 }
};

export const ZOHO_REGION_LIST: readonly ZohoRegion[] = ['us', 'in', 'eu', 'au', 'jp', 'sa', 'ca'] as const;

/**
 * Least-privilege Zoho Mail OAuth scopes:
 * - ZohoMail.accounts.READ: discover accountId and primary email address
 * - ZohoMail.messages.READ: list/read messages and attachment metadata
 * - ZohoMail.messages.CREATE: save drafts ONLY (enforced by mode: 'draft' in zoho-async.ts)
 * Note: No send-only or ALL scopes are requested by default.
 */
export const ZOHO_DEFAULT_OAUTH_SCOPES = [
 'ZohoMail.accounts.READ',
 'ZohoMail.messages.READ',
 'ZohoMail.messages.CREATE'
] as const;

export const ZOHO_ALLOWED_HOSTS: ReadonlySet<string> = new Set(
 Object.values(ZOHO_REGIONS).flatMap(cfg => [cfg.accountsDomain, cfg.mailDomain])
);

const ZOHO_SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ZOHO_BODY_MAX_CHARS = 16_000;
const ZOHO_MAX_LIST_ITEMS = 100;

export function isValidZohoRegion(value: unknown): value is ZohoRegion {
 return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ZOHO_REGIONS, value);
}

export function normalizeZohoRegion(value: unknown, fallback: ZohoRegion = ZOHO_DEFAULT_REGION): ZohoRegion {
 if (typeof value === 'string') {
  const lowered = value.trim().toLowerCase();
  if (isValidZohoRegion(lowered)) return lowered;
 }
 return fallback;
}

export function getZohoRegionConfig(region: ZohoRegion): ZohoRegionConfig {
 if (!isValidZohoRegion(region)) {
  throw new AppError('INVALID_INPUT', 'Unsupported Zoho Mail region');
 }
 return ZOHO_REGIONS[region];
}

export function zohoAccountsBaseUrl(region: ZohoRegion): string {
 return getZohoRegionConfig(region).accountsBaseUrl;
}

export function zohoMailApiBaseUrl(region: ZohoRegion): string {
 return getZohoRegionConfig(region).mailApiBaseUrl;
}

/**
 * Strict SSRF allowlist validator for Zoho Mail outbound requests.
 * Requires HTTPS, rejects CRLF/NUL, rejects userinfo (@) and explicit :ports,
 * and allows only exact documented regional accounts/mail hostnames.
 */
export function zohoHostAllowed(rawUrl: string): boolean {
 if (typeof rawUrl !== 'string' || !/^https:\/\//i.test(rawUrl)) return false;
 if (/[\r\n\0]/.test(rawUrl)) return false;
 const match = rawUrl.match(/^https:\/\/([^/:?#]+)(?:[/?#]|$)/i);
 if (!match) return false;
 const host = match[1].toLowerCase().replace(/\.$/, '');
 return ZOHO_ALLOWED_HOSTS.has(host);
}

export function validateZohoId(value: unknown, label: string): string {
 if (typeof value !== 'string' || !ZOHO_SAFE_ID_RE.test(value.trim())) {
  throw new AppError('INVALID_INPUT', `Invalid Zoho ${label}`);
 }
 return value.trim();
}

function asObj(value: unknown, code = 'INVALID_PROVIDER_RESPONSE'): Record<string, unknown> {
 if (!value || typeof value !== 'object' || Array.isArray(value)) {
  throw new AppError(code, 'Zoho Mail returned an invalid response');
 }
 return value as Record<string, unknown>;
}

function asString(value: unknown, maxLen = 2000): string {
 if (typeof value === 'string') return value.slice(0, maxLen);
 if (typeof value === 'number' && Number.isFinite(value)) return String(value).slice(0, maxLen);
 return '';
}

function parseEpochMsToIso(value: unknown): string {
 const raw = asString(value, 32).trim();
 if (/^\d{10,16}$/.test(raw)) {
  const num = Number(raw);
  const ms = raw.length <= 10 ? num * 1000 : num;
  const dt = new Date(ms);
  if (Number.isFinite(dt.getTime())) return dt.toISOString();
 }
 if (raw) {
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
 }
 return new Date(0).toISOString();
}

export function stripZohoHtmlToText(html: string, maxChars = ZOHO_BODY_MAX_CHARS): string {
 const cap = Math.max(0, Math.min(Math.floor(maxChars), ZOHO_BODY_MAX_CHARS));
 if (!html || cap === 0) return '';
 return html
  .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
  .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi, ' $1 ')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/gi, entity => {
   const key = entity.toLowerCase();
   const table: Record<string, string> = {
    '&nbsp;': ' ',
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'"
   };
   return table[key] ?? entity;
  })
  .replace(/[ \t]+/g, ' ')
  .replace(/\n[ \t]+/g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim()
  .slice(0, cap);
}

export function parseZohoAccounts(payload: unknown): ZohoAccount[] {
 const root = asObj(payload);
 const data = root.data;
 if (!Array.isArray(data)) {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Zoho Mail returned an invalid accounts list');
 }
 const out: ZohoAccount[] = [];
 for (const entry of data.slice(0, 50)) {
  const row = asObj(entry);
  const accountId = asString(row.accountId, 128).trim();
  if (!accountId || !ZOHO_SAFE_ID_RE.test(accountId)) continue;
  const primaryEmail = asString(row.primaryEmailAddress, 320).trim().toLowerCase();
  const addresses: string[] = [];
  if (Array.isArray(row.emailAddress)) {
   for (const addr of row.emailAddress.slice(0, 50)) {
    if (addr && typeof addr === 'object' && !Array.isArray(addr)) {
     const mailId = asString((addr as Record<string, unknown>).mailId, 320).trim().toLowerCase();
     if (mailId && !addresses.includes(mailId)) addresses.push(mailId);
    }
   }
  }
  if (primaryEmail && !addresses.includes(primaryEmail)) addresses.unshift(primaryEmail);
  const displayName = asString(row.accountDisplayName ?? row.displayName ?? row.accountName ?? primaryEmail, 200).trim();
  const mailboxStatus = asString(row.mailboxStatus, 64).trim() || undefined;
  const incomingUserName = asString(row.incomingUserName, 320).trim() || undefined;
  const enabled = row.enabled !== false && row.accountStatus !== 'disabled';
  out.push({
   accountId,
   primaryEmailAddress: primaryEmail || addresses[0] || '',
   displayName: displayName || primaryEmail || accountId,
   emailAddresses: addresses,
   enabled,
   ...(mailboxStatus ? { mailboxStatus } : {}),
   ...(incomingUserName ? { incomingUserName } : {})
  });
 }
 return out;
}

export function parseZohoMessagesList(payload: unknown): ZohoMessageSummary[] {
 const root = asObj(payload);
 const data = root.data;
 if (data === undefined || data === null) return [];
 if (!Array.isArray(data)) {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Zoho Mail returned an invalid messages list');
 }
 const out: ZohoMessageSummary[] = [];
 for (const entry of data.slice(0, ZOHO_MAX_LIST_ITEMS)) {
  const row = asObj(entry);
  const messageId = asString(row.messageId, 128).trim();
  const folderId = asString(row.folderId, 128).trim();
  if (!messageId || !ZOHO_SAFE_ID_RE.test(messageId)) continue;
  if (!folderId || !ZOHO_SAFE_ID_RE.test(folderId)) continue;
  const threadRaw = asString(row.threadId, 128).trim();
  const threadId = threadRaw && ZOHO_SAFE_ID_RE.test(threadRaw) ? threadRaw : undefined;
  const subject = asString(row.subject, 1000).trim() || '(No subject)';
  const snippet = asString(row.summary, 1000).trim();
  const fromAddress = asString(row.fromAddress, 500).trim();
  const sender = asString(row.sender ?? row.fromAddress, 500).trim();
  const toAddress = asString(row.toAddress, 1000).trim();
  const ccAddress = asString(row.ccAddress, 1000).trim() || undefined;
  const receivedAt = parseEpochMsToIso(row.receivedTime ?? row.sentDateInGMT);
  const hasAttachment = row.hasAttachment === '1' || row.hasAttachment === 1 || row.hasAttachment === true;
  const unread = row.status === '0' || row.status === 0 || row.status === 'unread' || row.isUnread === true;
  out.push({
   messageId,
   folderId,
   ...(threadId ? { threadId } : {}),
   subject,
   snippet,
   fromAddress,
   sender,
   toAddress,
   ...(ccAddress ? { ccAddress } : {}),
   receivedAt,
   hasAttachment,
   unread
  });
 }
 return out;
}

export function parseZohoMessageContent(payload: unknown): { content: string; contentType: 'text' | 'html' } {
 const root = asObj(payload);
 const data = asObj(root.data);
 const raw = asString(data.content, 500_000);
 const formatRaw = asString(data.mailFormat ?? data.contentType, 32).toLowerCase();
 const looksHtml = formatRaw.includes('html') || (!formatRaw.includes('plain') && /<[a-z][\s\S]*>/i.test(raw));
 return {
  content: raw,
  contentType: looksHtml ? 'html' : 'text'
 };
}

export function parseZohoAttachmentInfo(payload: unknown): ZohoAttachmentInfo[] {
 const root = asObj(payload);
 const data = root.data;
 if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
 const list = (data as Record<string, unknown>).attachments;
 if (!Array.isArray(list)) return [];
 const out: ZohoAttachmentInfo[] = [];
 for (const entry of list.slice(0, 50)) {
  const row = asObj(entry);
  const attachmentId = asString(row.attachmentId, 128).trim();
  if (!attachmentId || !ZOHO_SAFE_ID_RE.test(attachmentId)) continue;
  const name = asString(row.attachmentName ?? row.name, 255).trim() || 'attachment';
  const sizeNum = typeof row.attachmentSize === 'number'
   ? row.attachmentSize
   : Number(asString(row.attachmentSize ?? row.size, 32));
  const sizeBytes = Number.isFinite(sizeNum) && sizeNum >= 0 ? Math.floor(sizeNum) : 0;
  const contentType = asString(row.contentType ?? row.mimeType, 128).trim() || undefined;
  const isInline = row.isInline === true || row.isInline === 'true' || row.isInline === 1;
  out.push({
   attachmentId,
   name,
   sizeBytes,
   ...(contentType ? { contentType } : {}),
   isInline
  });
 }
 return out;
}

export function parseZohoDraftResponse(
 payload: unknown,
 accountId: string,
 region: ZohoRegion,
 fallback?: {
  fromAddress: string;
  toAddress: string;
  ccAddress?: string;
  subject: string;
  mailFormat: 'plaintext' | 'html';
 }
): ZohoDraftRecord {
 const safeAccountId = validateZohoId(accountId, 'accountId');
 const cfg = getZohoRegionConfig(region);
 const root = asObj(payload);
 const data = root.data && typeof root.data === 'object' && !Array.isArray(root.data)
  ? (root.data as Record<string, unknown>)
  : {};
 const messageId = asString(data.messageId, 128).trim();
 if (!messageId || !ZOHO_SAFE_ID_RE.test(messageId)) {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Zoho Mail did not return a valid draft message ID');
 }
 const mailFormatRaw = asString(data.mailFormat, 32).toLowerCase();
 const mailFormat: 'plaintext' | 'html' =
  mailFormatRaw === 'plaintext' || mailFormatRaw === 'html'
   ? mailFormatRaw
   : fallback?.mailFormat ?? 'plaintext';
 const fromAddress = asString(data.fromAddress, 320).trim() || fallback?.fromAddress || '';
 const toAddress = asString(data.toAddress, 1000).trim() || fallback?.toAddress || '';
 const ccAddress = asString(data.ccAddress, 1000).trim() || fallback?.ccAddress || undefined;
 const subject = asString(data.subject, 1000).trim() || fallback?.subject || '';
 return {
  messageId,
  accountId: safeAccountId,
  fromAddress,
  toAddress,
  ...(ccAddress ? { ccAddress } : {}),
  subject,
  mailFormat,
  mode: 'draft',
  draftUrl: `https://${cfg.mailDomain}/zm/#mail/drafts`
 };
}
