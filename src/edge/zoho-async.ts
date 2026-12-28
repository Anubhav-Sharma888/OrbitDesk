import { parseRetryAfter } from '../ai/provider.js';
import {
 ZOHO_DEFAULT_OAUTH_SCOPES,
 getZohoRegionConfig,
 parseZohoAccounts,
 parseZohoAttachmentInfo,
 parseZohoDraftResponse,
 parseZohoMessageContent,
 parseZohoMessagesList,
 stripZohoHtmlToText,
 validateZohoId,
 zohoAccountsBaseUrl,
 zohoHostAllowed,
 zohoMailApiBaseUrl,
 type ZohoAccount,
 type ZohoAttachmentInfo,
 type ZohoDraftRecord,
 type ZohoMessageDetail,
 type ZohoMessageSummary,
 type ZohoRegion
} from '../providers/zoho-mail.js';
import { AppError } from '../shared/contracts.js';

const DEFAULT_ZOHO_TIMEOUT_MS = 12_000;
const MAX_ZOHO_TIMEOUT_MS = 30_000;
const MAX_ZOHO_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ZOHO_SUBJECT_CHARS = 500;
const MAX_ZOHO_DRAFT_CONTENT_CHARS = 50_000;

export interface ZohoTokenResult {
 accessToken: string;
 refreshToken?: string;
 expiresIn: number;
 apiDomain?: string;
 tokenType: string;
 scopes: string[];
}

export interface ZohoRefreshResult {
 accessToken: string;
 expiresIn: number;
 apiDomain?: string;
 tokenType: string;
 scopes?: string[];
}

function clampTimeout(timeoutMs?: number): number {
 if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
  return DEFAULT_ZOHO_TIMEOUT_MS;
 }
 return Math.min(Math.floor(timeoutMs), MAX_ZOHO_TIMEOUT_MS);
}

function requireNonEmpty(value: string, field: string): string {
 if (typeof value !== 'string' || !value.trim()) {
  throw new AppError('INVALID_INPUT', `Missing required Zoho field: ${field}`);
 }
 return value.trim();
}

function assertHeaderSafe(value: string, field: string): string {
 if (/[\r\n\0]/.test(value)) {
  throw new AppError('INVALID_INPUT', `Invalid ${field}: control characters are not allowed`);
 }
 return value;
}

function validateRedirectUri(raw: string): string {
 const trimmed = requireNonEmpty(raw, 'redirectUri');
 assertHeaderSafe(trimmed, 'redirectUri');
 let parsed: URL;
 try {
  parsed = new URL(trimmed);
 } catch {
  throw new AppError('INVALID_INPUT', 'Invalid Zoho redirectUri');
 }
 const isLoopbackHttp =
  parsed.protocol === 'http:' &&
  (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1');
 if (parsed.protocol !== 'https:' && !isLoopbackHttp) {
  throw new AppError('INVALID_INPUT', 'Zoho redirectUri must use HTTPS (or loopback HTTP for local dev)');
 }
 return parsed.toString();
}

function assertZohoUrl(url: string, requiredHost?: string): void {
 if (!zohoHostAllowed(url)) {
  throw new AppError('BLOCKED_URL', 'Outbound Zoho requests are restricted to official regional Zoho domains');
 }
 if (requiredHost) {
  const host = url.match(/^https:\/\/([^/:?#]+)(?:[/?#]|$)/i)?.[1].toLowerCase().replace(/\.$/, '');
  if (host !== requiredHost.toLowerCase()) {
   throw new AppError('BLOCKED_URL', 'Outbound Zoho request host does not match the selected region');
  }
 }
}

function headersToRecord(headers: Headers): Record<string, string> {
 const out: Record<string, string> = {};
 headers.forEach((value, key) => {
  out[key] = value;
 });
 return out;
}

async function readBoundedText(response: Response, maxBytes = MAX_ZOHO_RESPONSE_BYTES): Promise<string> {
 const declaredLength = Number(response.headers.get('content-length') ?? '');
 if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
  throw new AppError('IMPORT_MESSAGE_LIMIT', 'Zoho Mail response exceeds local size limit');
 }
 if (!response.body) {
  const text = await response.text();
  if (text.length > maxBytes) {
   throw new AppError('IMPORT_MESSAGE_LIMIT', 'Zoho Mail response exceeds local size limit');
  }
  return text;
 }
 const reader = response.body.getReader();
 const decoder = new TextDecoder('utf-8');
 let bytes = 0;
 let out = '';
 try {
  while (true) {
   const { done, value } = await reader.read();
   if (done) break;
   bytes += value.byteLength;
   if (bytes > maxBytes) {
    throw new AppError('IMPORT_MESSAGE_LIMIT', 'Zoho Mail response exceeds local size limit');
   }
   out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
 } finally {
  reader.releaseLock();
 }
}

async function readJsonSafe(response: Response): Promise<unknown> {
 const text = await readBoundedText(response);
 if (!text) return null;
 try {
  return JSON.parse(text);
 } catch {
  return null;
 }
}

async function zohoFetch(
 url: string,
 init: RequestInit,
 requiredHost: string,
 fetchImpl: typeof fetch = globalThis.fetch,
 timeoutMs?: number
): Promise<Response> {
 assertZohoUrl(url, requiredHost);
 const controller = new AbortController();
 const timer = setTimeout(() => controller.abort(), clampTimeout(timeoutMs));
 try {
  return await fetchImpl(url, {
   ...init,
   redirect: 'manual',
   signal: controller.signal
  });
 } catch (err) {
  if (err instanceof AppError) throw err;
  throw new AppError('PROVIDER_UNAVAILABLE', 'Zoho Mail request failed or timed out');
 } finally {
  clearTimeout(timer);
 }
}

function mapZohoStatusError(status: number, headers: Headers, context: 'oauth_exchange' | 'oauth_refresh' | 'api'): AppError {
 if (status === 429) {
  return new AppError(
   'PROVIDER_RATE_LIMITED',
   'Zoho Mail rate limit reached; retry shortly',
   parseRetryAfter(headersToRecord(headers))
  );
 }
 if (status === 401 || status === 403) {
  return new AppError('REAUTH_REQUIRED', 'Zoho Mail access expired or was rejected; reconnect this account');
 }
 if (status === 404) {
  return new AppError('NOT_FOUND', 'Requested Zoho Mail resource was not found');
 }
 if (context === 'oauth_refresh' && status >= 400 && status < 500) {
  return new AppError('REAUTH_REQUIRED', 'Zoho Mail refresh token expired or was revoked; reconnect this account');
 }
 if (context === 'oauth_exchange' && status >= 400 && status < 500) {
  return new AppError('OAUTH_EXCHANGE_FAILED', 'Zoho Mail token exchange was rejected');
 }
 return new AppError('PROVIDER_UNAVAILABLE', 'Zoho Mail provider request failed');
}

function checkZohoEnvelopeStatus(payload: unknown, headers: Headers): void {
 if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
 const obj = payload as Record<string, unknown>;
 const statusObj = obj.status;
 if (!statusObj || typeof statusObj !== 'object' || Array.isArray(statusObj)) return;
 const code = Number((statusObj as Record<string, unknown>).code);
 if (!Number.isFinite(code) || (code >= 200 && code < 300)) return;
 if (code === 429) {
  throw new AppError(
   'PROVIDER_RATE_LIMITED',
   'Zoho Mail rate limit reached; retry shortly',
   parseRetryAfter(headersToRecord(headers))
  );
 }
 if (code === 401 || code === 403) {
  throw new AppError('REAUTH_REQUIRED', 'Zoho Mail rejected access for this account');
 }
 if (code === 404) {
  throw new AppError('NOT_FOUND', 'Requested Zoho Mail resource was not found');
 }
 if (code >= 400 && code < 500) {
  throw new AppError('INVALID_INPUT', 'Zoho Mail rejected the request');
 }
 throw new AppError('PROVIDER_UNAVAILABLE', 'Zoho Mail reported a server error');
}

async function zohoApiJson(
 options: {
  url: string;
  requiredHost: string;
  accessToken: string;
  method: 'GET' | 'POST';
  body?: unknown;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
 }
): Promise<unknown> {
 const token = assertHeaderSafe(requireNonEmpty(options.accessToken, 'accessToken'), 'accessToken');
 const headers: Record<string, string> = {
  Authorization: `Zoho-oauthtoken ${token}`,
  Accept: 'application/json'
 };
 let bodyStr: string | undefined;
 if (options.body !== undefined) {
  headers['Content-Type'] = 'application/json';
  bodyStr = JSON.stringify(options.body);
 }
 const response = await zohoFetch(
  options.url,
  {
   method: options.method,
   headers,
   ...(bodyStr !== undefined ? { body: bodyStr } : {})
  },
  options.requiredHost,
  options.fetchImpl,
  options.timeoutMs
 );
 if (response.status < 200 || response.status >= 300) {
  throw mapZohoStatusError(response.status, response.headers, 'api');
 }
 const json = await readJsonSafe(response);
 if (!json || typeof json !== 'object') {
  throw new AppError('INVALID_PROVIDER_RESPONSE', 'Zoho Mail returned an invalid JSON payload');
 }
 checkZohoEnvelopeStatus(json, response.headers);
 return json;
}

export function buildZohoAuthorizeUrl(options: {
 region: ZohoRegion;
 clientId: string;
 redirectUri: string;
 state: string;
 scopes?: readonly string[];
 accessType?: 'offline' | 'online';
 prompt?: 'consent';
}): string {
 const cfg = getZohoRegionConfig(options.region);
 const clientId = assertHeaderSafe(requireNonEmpty(options.clientId, 'clientId'), 'clientId');
 const redirectUri = validateRedirectUri(options.redirectUri);
 const state = assertHeaderSafe(requireNonEmpty(options.state, 'state'), 'state');
 const scopes = options.scopes && options.scopes.length > 0 ? options.scopes : ZOHO_DEFAULT_OAUTH_SCOPES;
 const url = new URL(`${cfg.accountsBaseUrl}/oauth/v2/auth`);
 url.searchParams.set('client_id', clientId);
 url.searchParams.set('redirect_uri', redirectUri);
 url.searchParams.set('response_type', 'code');
 url.searchParams.set('scope', scopes.join(','));
 url.searchParams.set('state', state);
 url.searchParams.set('access_type', options.accessType ?? 'offline');
 if ((options.prompt ?? 'consent') === 'consent') {
  url.searchParams.set('prompt', 'consent');
 }
 assertZohoUrl(url.toString(), cfg.accountsDomain);
 return url.toString();
}

export async function exchangeZohoCodeAsync(options: {
 region: ZohoRegion;
 clientId: string;
 clientSecret: string;
 code: string;
 redirectUri: string;
 fetchImpl?: typeof fetch;
 timeoutMs?: number;
}): Promise<ZohoTokenResult> {
 const cfg = getZohoRegionConfig(options.region);
 const clientId = requireNonEmpty(options.clientId, 'clientId');
 const clientSecret = requireNonEmpty(options.clientSecret, 'clientSecret');
 const code = requireNonEmpty(options.code, 'code');
 const redirectUri = validateRedirectUri(options.redirectUri);

 const body = new URLSearchParams({
  client_id: clientId,
  client_secret: clientSecret,
  code,
  redirect_uri: redirectUri,
  grant_type: 'authorization_code'
 });
 const response = await zohoFetch(
  `${zohoAccountsBaseUrl(options.region)}/oauth/v2/token`,
  {
   method: 'POST',
   headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json'
   },
   body: body.toString()
  },
  cfg.accountsDomain,
  options.fetchImpl,
  options.timeoutMs
 );
 if (response.status !== 200) {
  throw mapZohoStatusError(response.status, response.headers, 'oauth_exchange');
 }
 const payload = await readJsonSafe(response);
 if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
  throw new AppError('OAUTH_EXCHANGE_FAILED', 'Zoho Mail returned an invalid token payload');
 }
 const data = payload as Record<string, unknown>;
 if (typeof data.error === 'string' && data.error) {
  throw new AppError('OAUTH_EXCHANGE_FAILED', 'Zoho Mail token exchange was rejected');
 }
 if (typeof data.access_token !== 'string' || !data.access_token) {
  throw new AppError('OAUTH_EXCHANGE_FAILED', 'Zoho Mail did not return an access token');
 }
 const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
 const scopeStr = typeof data.scope === 'string' ? data.scope.trim() : '';
 const scopes = scopeStr ? scopeStr.split(/[\s,]+/).filter(Boolean) : [];
 return {
  accessToken: data.access_token,
  ...(typeof data.refresh_token === 'string' && data.refresh_token ? { refreshToken: data.refresh_token } : {}),
  expiresIn,
  ...(typeof data.api_domain === 'string' && data.api_domain ? { apiDomain: data.api_domain } : {}),
  tokenType: typeof data.token_type === 'string' && data.token_type ? data.token_type : 'Zoho-oauthtoken',
  scopes
 };
}

export async function refreshZohoTokenAsync(options: {
 region: ZohoRegion;
 clientId: string;
 clientSecret: string;
 refreshToken: string;
 fetchImpl?: typeof fetch;
 timeoutMs?: number;
}): Promise<ZohoRefreshResult> {
 const cfg = getZohoRegionConfig(options.region);
 const clientId = requireNonEmpty(options.clientId, 'clientId');
 const clientSecret = requireNonEmpty(options.clientSecret, 'clientSecret');
 const refreshToken = requireNonEmpty(options.refreshToken, 'refreshToken');

 const body = new URLSearchParams({
  client_id: clientId,
  client_secret: clientSecret,
  refresh_token: refreshToken,
  grant_type: 'refresh_token'
 });
 const response = await zohoFetch(
  `${zohoAccountsBaseUrl(options.region)}/oauth/v2/token`,
  {
   method: 'POST',
   headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json'
   },
   body: body.toString()
  },
  cfg.accountsDomain,
  options.fetchImpl,
  options.timeoutMs
 );
 if (response.status !== 200) {
  throw mapZohoStatusError(response.status, response.headers, 'oauth_refresh');
 }
 const payload = await readJsonSafe(response);
 if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
  throw new AppError('REAUTH_REQUIRED', 'Zoho Mail did not return a valid refreshed token');
 }
 const data = payload as Record<string, unknown>;
 if (typeof data.error === 'string' && data.error) {
  throw new AppError('REAUTH_REQUIRED', 'Zoho Mail access expired; reconnect this account');
 }
 if (typeof data.access_token !== 'string' || !data.access_token) {
  throw new AppError('REAUTH_REQUIRED', 'Zoho Mail did not return a refreshed access token');
 }
 const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
 const scopeStr = typeof data.scope === 'string' ? data.scope.trim() : '';
 const scopes = scopeStr ? scopeStr.split(/[\s,]+/).filter(Boolean) : undefined;
 return {
  accessToken: data.access_token,
  expiresIn,
  ...(typeof data.api_domain === 'string' && data.api_domain ? { apiDomain: data.api_domain } : {}),
  tokenType: typeof data.token_type === 'string' && data.token_type ? data.token_type : 'Zoho-oauthtoken',
  ...(scopes ? { scopes } : {})
 };
}

export async function revokeZohoTokenAsync(options: {
 region: ZohoRegion;
 token: string;
 fetchImpl?: typeof fetch;
 timeoutMs?: number;
}): Promise<{ revoked: boolean }> {
 const cfg = getZohoRegionConfig(options.region);
 const token = requireNonEmpty(options.token, 'token');
 const body = new URLSearchParams({ token });
 const response = await zohoFetch(
  `${zohoAccountsBaseUrl(options.region)}/oauth/v2/token/revoke`,
  {
   method: 'POST',
   headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json'
   },
   body: body.toString()
  },
  cfg.accountsDomain,
  options.fetchImpl,
  options.timeoutMs
 );
 if (response.status === 429) {
  throw mapZohoStatusError(429, response.headers, 'api');
 }
 if (response.status >= 500) {
  throw mapZohoStatusError(response.status, response.headers, 'api');
 }
 const payload = await readJsonSafe(response);
 if (response.status === 200) {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
   const status = String((payload as Record<string, unknown>).status ?? '').toLowerCase();
   if (status === 'failure') return { revoked: false };
  }
  return { revoked: true };
 }
 return { revoked: false };
}

export async function getZohoAccountsAsync(options: {
 region: ZohoRegion;
 accessToken: string;
 fetchImpl?: typeof fetch;
 timeoutMs?: number;
}): Promise<ZohoAccount[]> {
 const cfg = getZohoRegionConfig(options.region);
 const payload = await zohoApiJson({
  url: `${zohoMailApiBaseUrl(options.region)}/accounts`,
  requiredHost: cfg.mailDomain,
  accessToken: options.accessToken,
  method: 'GET',
  fetchImpl: options.fetchImpl,
  timeoutMs: options.timeoutMs
 });
 return parseZohoAccounts(payload);
}

export async function listZohoMessagesLiveAsync(options: {
 region: ZohoRegion;
 accessToken: string;
 accountId: string;
 folderId?: string;
 limit?: number;
 start?: number;
 searchKey?: string;
 fetchImpl?: typeof fetch;
 timeoutMs?: number;
}): Promise<{ messages: ZohoMessageSummary[]; accountId: string; start: number; limit: number }> {
 const cfg = getZohoRegionConfig(options.region);
 const accountId = validateZohoId(options.accountId, 'accountId');
 const limit = options.limit === undefined ? 25 : Math.floor(options.limit);
 const start = options.start === undefined ? 0 : Math.floor(options.start);
 if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
  throw new AppError('INVALID_INPUT', 'Zoho message limit must be an integer between 1 and 100');
 }
 if (!Number.isInteger(start) || start < 0 || start > 10_000) {
  throw new AppError('INVALID_INPUT', 'Zoho message start offset must be an integer between 0 and 10000');
 }
 const url = new URL(`${zohoMailApiBaseUrl(options.region)}/accounts/${accountId}/messages/view`);
 url.searchParams.set('limit', String(limit));
 url.searchParams.set('start', String(start));
 if (options.folderId !== undefined) {
  url.searchParams.set('folderId', validateZohoId(options.folderId, 'folderId'));
 }
 if (options.searchKey && options.searchKey.trim()) {
  url.searchParams.set('searchKey', assertHeaderSafe(options.searchKey.trim().slice(0, 200), 'searchKey'));
 }
 const payload = await zohoApiJson({
  url: url.toString(),
  requiredHost: cfg.mailDomain,
  accessToken: options.accessToken,
  method: 'GET',
  fetchImpl: options.fetchImpl,
  timeoutMs: options.timeoutMs
 });
 return {
  messages: parseZohoMessagesList(payload),
  accountId,
  start,
  limit
 };
}

export async function listZohoAttachmentsAsync(options: {
 region: ZohoRegion;
 accessToken: string;
 accountId: string;
 folderId: string;
 messageId: string;
 includeInline?: boolean;
 fetchImpl?: typeof fetch;
 timeoutMs?: number;
}): Promise<ZohoAttachmentInfo[]> {
 const cfg = getZohoRegionConfig(options.region);
 const accountId = validateZohoId(options.accountId, 'accountId');
 const folderId = validateZohoId(options.folderId, 'folderId');
 const messageId = validateZohoId(options.messageId, 'messageId');
 const url = new URL(
  `${zohoMailApiBaseUrl(options.region)}/accounts/${accountId}/folders/${folderId}/messages/${messageId}/attachmentinfo`
 );
 if (options.includeInline !== undefined) {
  url.searchParams.set('includeInline', options.includeInline ? 'true' : 'false');
 }
 const payload = await zohoApiJson({
  url: url.toString(),
  requiredHost: cfg.mailDomain,
  accessToken: options.accessToken,
  method: 'GET',
  fetchImpl: options.fetchImpl,
  timeoutMs: options.timeoutMs
 });
 return parseZohoAttachmentInfo(payload);
}

export async function readZohoMessageLiveAsync(options: {
 region: ZohoRegion;
 accessToken: string;
 accountId: string;
 folderId: string;
 messageId: string;
 summary?: ZohoMessageSummary;
 includeAttachments?: boolean;
 fetchImpl?: typeof fetch;
 timeoutMs?: number;
}): Promise<{ message: ZohoMessageDetail; attachments: ZohoAttachmentInfo[] }> {
 const cfg = getZohoRegionConfig(options.region);
 const accountId = validateZohoId(options.accountId, 'accountId');
 const folderId = validateZohoId(options.folderId, 'folderId');
 const messageId = validateZohoId(options.messageId, 'messageId');
 const base = `${zohoMailApiBaseUrl(options.region)}/accounts/${accountId}/folders/${folderId}/messages/${messageId}`;
 const contentPayload = await zohoApiJson({
  url: `${base}/content`,
  requiredHost: cfg.mailDomain,
  accessToken: options.accessToken,
  method: 'GET',
  fetchImpl: options.fetchImpl,
  timeoutMs: options.timeoutMs
 });
 const parsedContent = parseZohoMessageContent(contentPayload);
 const bodyHtml = parsedContent.contentType === 'html' ? parsedContent.content.slice(0, 50_000) : '';
 const bodyText =
  parsedContent.contentType === 'html'
   ? stripZohoHtmlToText(parsedContent.content)
   : parsedContent.content.slice(0, 16_000);

 let attachments: ZohoAttachmentInfo[] = [];
 if (options.includeAttachments !== false) {
  attachments = await listZohoAttachmentsAsync({
   region: options.region,
   accessToken: options.accessToken,
   accountId,
   folderId,
   messageId,
   fetchImpl: options.fetchImpl,
   timeoutMs: options.timeoutMs
  });
 }

 const baseSummary: ZohoMessageSummary = options.summary ?? {
  messageId,
  folderId,
  subject: '(No subject)',
  snippet: bodyText.slice(0, 200),
  fromAddress: '',
  sender: '',
  toAddress: '',
  receivedAt: new Date(0).toISOString(),
  hasAttachment: attachments.length > 0,
  unread: false
 };

 return {
  message: {
   ...baseSummary,
   messageId,
   folderId,
   bodyText,
   bodyHtml,
   contentType: parsedContent.contentType,
   hasAttachment: baseSummary.hasAttachment || attachments.length > 0
  },
  attachments
 };
}

/**
 * Creates a draft inside Zoho Mail using hardcoded `mode: 'draft'`.
 * Safety invariant: this function NEVER sends email and intentionally does not accept a `mode` parameter.
 */
export async function createZohoDraftAsync(options: {
 region: ZohoRegion;
 accessToken: string;
 accountId: string;
 fromAddress: string;
 toAddress: string;
 ccAddress?: string;
 subject: string;
 content: string;
 mailFormat?: 'plaintext' | 'html';
 fetchImpl?: typeof fetch;
 timeoutMs?: number;
}): Promise<ZohoDraftRecord> {
 const cfg = getZohoRegionConfig(options.region);
 const accountId = validateZohoId(options.accountId, 'accountId');
 const fromAddress = assertHeaderSafe(requireNonEmpty(options.fromAddress, 'fromAddress'), 'fromAddress');
 const toAddress = assertHeaderSafe(requireNonEmpty(options.toAddress, 'toAddress'), 'toAddress');
 const ccAddress = options.ccAddress?.trim()
  ? assertHeaderSafe(options.ccAddress.trim(), 'ccAddress')
  : undefined;
 const subject = assertHeaderSafe(requireNonEmpty(options.subject, 'subject'), 'subject').slice(0, MAX_ZOHO_SUBJECT_CHARS);
 if (typeof options.content !== 'string' || !options.content.trim()) {
  throw new AppError('INVALID_INPUT', 'Zoho draft content cannot be empty');
 }
 const content = options.content.slice(0, MAX_ZOHO_DRAFT_CONTENT_CHARS);
 const mailFormat: 'plaintext' | 'html' = options.mailFormat === 'html' ? 'html' : 'plaintext';

 // Hardcoded `mode: 'draft'` ensures Zoho saves a draft instead of sending.
 const payloadBody: Record<string, string> = {
  fromAddress,
  toAddress,
  subject,
  content,
  mailFormat,
  mode: 'draft'
 };
 if (ccAddress) payloadBody.ccAddress = ccAddress;

 const responseJson = await zohoApiJson({
  url: `${zohoMailApiBaseUrl(options.region)}/accounts/${accountId}/messages`,
  requiredHost: cfg.mailDomain,
  accessToken: options.accessToken,
  method: 'POST',
  body: payloadBody,
  fetchImpl: options.fetchImpl,
  timeoutMs: options.timeoutMs
 });

 return parseZohoDraftResponse(responseJson, accountId, options.region, {
  fromAddress,
  toAddress,
  ...(ccAddress ? { ccAddress } : {}),
  subject,
  mailFormat
 });
}

/**
 * Sends a Zoho Mail message ONLY after explicit human confirmation in OrbitDesk
 * (`executeConfirmedDraftSend` with `instruction === 'send'`, exact version & bodyHash,
 * and a durable `pending` lock). NEVER call from LLM tools, cron, or MCP endpoints.
 */
export async function sendZohoConfirmedMessageAsync(options: {
 region: ZohoRegion;
 accessToken: string;
 accountId: string;
 fromAddress: string;
 toAddress: string;
 ccAddress?: string;
 subject: string;
 content: string;
 mailFormat?: 'plaintext' | 'html';
 fetchImpl?: typeof fetch;
 timeoutMs?: number;
}): Promise<{ messageId: string; accountId: string }> {
 const cfg = getZohoRegionConfig(options.region);
 const accountId = validateZohoId(options.accountId, 'accountId');
 const fromAddress = assertHeaderSafe(requireNonEmpty(options.fromAddress, 'fromAddress'), 'fromAddress');
 const toAddress = assertHeaderSafe(requireNonEmpty(options.toAddress, 'toAddress'), 'toAddress');
 const ccAddress = options.ccAddress?.trim()
  ? assertHeaderSafe(options.ccAddress.trim(), 'ccAddress')
  : undefined;
 const subject = assertHeaderSafe(requireNonEmpty(options.subject, 'subject'), 'subject').slice(0, MAX_ZOHO_SUBJECT_CHARS);
 if (typeof options.content !== 'string' || !options.content.trim()) {
  throw new AppError('INVALID_INPUT', 'Zoho message content cannot be empty');
 }
 const content = options.content.slice(0, MAX_ZOHO_DRAFT_CONTENT_CHARS);
 const mailFormat: 'plaintext' | 'html' = options.mailFormat === 'html' ? 'html' : 'plaintext';

 // Official Zoho Mail API send payload (omits `mode: 'draft'`).
 const payloadBody: Record<string, string> = {
  fromAddress,
  toAddress,
  subject,
  content,
  mailFormat
 };
 if (ccAddress) payloadBody.ccAddress = ccAddress;

 const responseJson = await zohoApiJson({
  url: `${zohoMailApiBaseUrl(options.region)}/accounts/${accountId}/messages`,
  requiredHost: cfg.mailDomain,
  accessToken: options.accessToken,
  method: 'POST',
  body: payloadBody,
  fetchImpl: options.fetchImpl,
  timeoutMs: options.timeoutMs
 });

 const dataObj =
  responseJson && typeof responseJson === 'object' && 'data' in responseJson && responseJson.data && typeof responseJson.data === 'object'
   ? (responseJson.data as Record<string, unknown>)
   : (responseJson as Record<string, unknown> | null);
 const rawId = dataObj?.messageId ?? dataObj?.mailId ?? dataObj?.id;
 const messageId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : `zoho_sent_${Date.now()}`;
 return { messageId, accountId };
}
