import { describe, expect, it, vi } from 'vitest';
import {
 buildZohoAuthorizeUrl,
 createZohoDraftAsync,
 exchangeZohoCodeAsync,
 getZohoAccountsAsync,
 listZohoAttachmentsAsync,
 listZohoMessagesLiveAsync,
 readZohoMessageLiveAsync,
 refreshZohoTokenAsync,
 revokeZohoTokenAsync,
 sendZohoConfirmedMessageAsync
} from '../../src/edge/zoho-async.js';
import { EdgeD1Store, EdgeSecretVault, sha256Hex } from '../../src/edge/d1-store.js';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { syncTenantAsync } from '../../src/edge/sync.js';
import { executeConfirmedDraftSend } from '../../src/edge/routes/send-routes.js';
import { handleRemoteMcp } from '../../src/mcp/remote.js';
import type { EdgeEnv } from '../../src/edge/types.js';
import type { ConnectionView, ReplyDraft } from '../../src/shared/contracts.js';
import {
 createImapAdapterDocStatus,
 validateImapConfig
} from '../../src/node/imap-adapter.js';
import {
 ZOHO_DEFAULT_OAUTH_SCOPES,
 isValidZohoRegion,
 normalizeZohoRegion,
 stripZohoHtmlToText,
 zohoAccountsBaseUrl,
 zohoHostAllowed,
 zohoMailApiBaseUrl
} from '../../src/providers/zoho-mail.js';
import { AppError } from '../../src/shared/contracts.js';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
 return new Response(JSON.stringify(body), {
  status,
  headers: {
   'content-type': 'application/json',
   ...headers
  }
 });
}

describe('Zoho Mail multi-region catalog & SSRF guard', () => {
 it('maps .com, .in, .eu, .com.au, .jp, .sa, and Canada (zohocloud.ca) base URLs accurately', () => {
  expect(zohoAccountsBaseUrl('us')).toBe('https://accounts.zoho.com');
  expect(zohoMailApiBaseUrl('us')).toBe('https://mail.zoho.com/api');
  expect(zohoAccountsBaseUrl('in')).toBe('https://accounts.zoho.in');
  expect(zohoMailApiBaseUrl('in')).toBe('https://mail.zoho.in/api');
  expect(zohoAccountsBaseUrl('eu')).toBe('https://accounts.zoho.eu');
  expect(zohoMailApiBaseUrl('eu')).toBe('https://mail.zoho.eu/api');
  expect(zohoAccountsBaseUrl('au')).toBe('https://accounts.zoho.com.au');
  expect(zohoMailApiBaseUrl('au')).toBe('https://mail.zoho.com.au/api');
  expect(zohoAccountsBaseUrl('jp')).toBe('https://accounts.zoho.jp');
  expect(zohoMailApiBaseUrl('jp')).toBe('https://mail.zoho.jp/api');
  expect(zohoAccountsBaseUrl('sa')).toBe('https://accounts.zoho.sa');
  expect(zohoMailApiBaseUrl('sa')).toBe('https://mail.zoho.sa/api');
  expect(zohoAccountsBaseUrl('ca')).toBe('https://accounts.zohocloud.ca');
  expect(zohoMailApiBaseUrl('ca')).toBe('https://mail.zohocloud.ca/api');
 });

 it('validates and normalizes region identifiers', () => {
  expect(isValidZohoRegion('in')).toBe(true);
  expect(isValidZohoRegion('eu')).toBe(true);
  expect(isValidZohoRegion('us')).toBe(true);
  expect(isValidZohoRegion('mars')).toBe(false);
  expect(isValidZohoRegion(null)).toBe(false);
  expect(normalizeZohoRegion(' IN ')).toBe('in');
  expect(normalizeZohoRegion('unknown', 'eu')).toBe('eu');
 });

 it('strictly enforces zohoHostAllowed SSRF allowlist', () => {
  expect(zohoHostAllowed('https://accounts.zoho.in/oauth/v2/auth')).toBe(true);
  expect(zohoHostAllowed('https://mail.zoho.eu/api/accounts')).toBe(true);
  expect(zohoHostAllowed('https://mail.zoho.com/api/accounts/123/messages')).toBe(true);
  expect(zohoHostAllowed('https://mail.zohocloud.ca/api/accounts')).toBe(true);

  expect(zohoHostAllowed('http://mail.zoho.com/api/accounts')).toBe(false);
  expect(zohoHostAllowed('https://evil.zoho.com/api/accounts')).toBe(false);
  expect(zohoHostAllowed('https://mail.zoho.com.evil.com/api/accounts')).toBe(false);
  expect(zohoHostAllowed('https://user:pass@mail.zoho.com/api/accounts')).toBe(false);
  expect(zohoHostAllowed('https://mail.zoho.com:443/api/accounts')).toBe(false);
  expect(zohoHostAllowed('https://mail.zoho.com/api/accounts\r\nX-Injected: 1')).toBe(false);
  expect(zohoHostAllowed('https://169.254.169.254/latest/meta-data')).toBe(false);
  expect(zohoHostAllowed('https://gmail.googleapis.com/gmail/v1/users/me/profile')).toBe(false);
 });

 it('uses least-privilege default OAuth scopes (read + draft create only, no ALL/send)', () => {
  expect(ZOHO_DEFAULT_OAUTH_SCOPES).toEqual([
   'ZohoMail.accounts.READ',
   'ZohoMail.messages.READ',
   'ZohoMail.messages.CREATE'
  ]);
  const joined = ZOHO_DEFAULT_OAUTH_SCOPES.join(',').toLowerCase();
  expect(joined).not.toContain('all');
  expect(joined).not.toContain('send');
 });
});

describe('Zoho Mail async OAuth helpers', () => {
 it('builds regional authorize URLs with offline consent and least-privilege scopes', () => {
  const urlStr = buildZohoAuthorizeUrl({
   region: 'in',
   clientId: '1000.TESTCLIENT',
   redirectUri: 'https://orbitdesk.example.com/oauth/zoho/callback',
   state: 'state_abc_123'
  });
  const url = new URL(urlStr);
  expect(url.origin).toBe('https://accounts.zoho.in');
  expect(url.pathname).toBe('/oauth/v2/auth');
  expect(url.searchParams.get('client_id')).toBe('1000.TESTCLIENT');
  expect(url.searchParams.get('response_type')).toBe('code');
  expect(url.searchParams.get('access_type')).toBe('offline');
  expect(url.searchParams.get('prompt')).toBe('consent');
  expect(url.searchParams.get('scope')).toBe(ZOHO_DEFAULT_OAUTH_SCOPES.join(','));
  expect(url.searchParams.get('state')).toBe('state_abc_123');
 });

 it('rejects non-HTTPS non-loopback redirect URIs', () => {
  expect(() =>
   buildZohoAuthorizeUrl({
    region: 'us',
    clientId: '1000.TEST',
    redirectUri: 'http://evil.example.com/callback',
    state: 's1'
   })
  ).toThrowError(AppError);
 });

 it('exchanges authorization codes against the selected regional accounts host', async () => {
  const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
   expect(String(input)).toBe('https://accounts.zoho.eu/oauth/v2/token');
   expect(init?.method).toBe('POST');
   expect(init?.redirect).toBe('manual');
   expect(String(init?.body)).toContain('grant_type=authorization_code');
   expect(String(init?.body)).toContain('code=1000.CODE');
   return jsonResponse({
    access_token: 'zoho_access_eu',
    refresh_token: 'zoho_refresh_eu',
    expires_in: 3600,
    api_domain: 'https://www.zohoapis.eu',
    token_type: 'Bearer',
    scope: 'ZohoMail.accounts.READ ZohoMail.messages.READ'
   });
  });

  const result = await exchangeZohoCodeAsync({
   region: 'eu',
   clientId: '1000.CID',
   clientSecret: 'fixture-secret',
   code: '1000.CODE',
   redirectUri: 'https://app.example.com/cb',
   fetchImpl: fetchSpy as unknown as typeof fetch
  });

  expect(result.accessToken).toBe('zoho_access_eu');
  expect(result.refreshToken).toBe('zoho_refresh_eu');
  expect(result.expiresIn).toBe(3600);
  expect(result.scopes).toEqual(['ZohoMail.accounts.READ', 'ZohoMail.messages.READ']);
 });

 it('refreshes tokens and maps 401/error payload to REAUTH_REQUIRED', async () => {
  const okFetch = vi.fn(async (input: RequestInfo | URL) => {
   expect(String(input)).toBe('https://accounts.zoho.in/oauth/v2/token');
   return jsonResponse({
    access_token: 'refreshed_in_token',
    expires_in: 3600
   });
  });
  const refreshed = await refreshZohoTokenAsync({
   region: 'in',
   clientId: '1000.CID',
   clientSecret: 'fixture-secret',
   refreshToken: 'refresh_tok',
   fetchImpl: okFetch as unknown as typeof fetch
  });
  expect(refreshed.accessToken).toBe('refreshed_in_token');

  const badFetch = vi.fn(async () => jsonResponse({ error: 'invalid_code' }, 200));
  await expect(
   refreshZohoTokenAsync({
    region: 'in',
    clientId: '1000.CID',
    clientSecret: 'fixture-secret',
    refreshToken: 'expired_tok',
    fetchImpl: badFetch as unknown as typeof fetch
   })
  ).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
 });

 it('revokes tokens on the regional revoke endpoint', async () => {
  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
   expect(String(input)).toBe('https://accounts.zoho.com/oauth/v2/token/revoke');
   return jsonResponse({ status: 'success' });
  });
  const res = await revokeZohoTokenAsync({
   region: 'us',
   token: 'tok_to_revoke',
   fetchImpl: fetchSpy as unknown as typeof fetch
  });
  expect(res).toEqual({ revoked: true });
 });
});

describe('Zoho Mail REST helpers & draft-only safety', () => {
 it('parses accounts using Zoho-oauthtoken header', async () => {
  const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
   expect(String(input)).toBe('https://mail.zoho.in/api/accounts');
   expect((init?.headers as Record<string, string>).Authorization).toBe('Zoho-oauthtoken tok_in');
   return jsonResponse({
    status: { code: 200, description: 'success' },
    data: [
     {
      accountId: '987654321',
      primaryEmailAddress: 'User@Example.IN',
      accountDisplayName: 'Work Inbox',
      emailAddress: [{ mailId: 'user@example.in' }, { mailId: 'alias@example.in' }],
      mailboxStatus: 'enabled'
     }
    ]
   });
  });

  const accounts = await getZohoAccountsAsync({
   region: 'in',
   accessToken: 'tok_in',
   fetchImpl: fetchSpy as unknown as typeof fetch
  });
  expect(accounts).toEqual([
   {
    accountId: '987654321',
    primaryEmailAddress: 'user@example.in',
    displayName: 'Work Inbox',
    emailAddresses: ['user@example.in', 'alias@example.in'],
    enabled: true,
    mailboxStatus: 'enabled'
   }
  ]);
 });

 it('lists messages, reads full body with HTML stripping, and lists attachments', async () => {
  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
   const url = String(input);
   if (url.includes('/messages/view')) {
    return jsonResponse({
     status: { code: 200 },
     data: [
      {
       messageId: 'msg_101',
       folderId: 'fld_1',
       threadId: 'thr_10',
       subject: 'Project Review',
       summary: 'Please check attached deck',
       fromAddress: 'lead@example.com',
       sender: 'Team Lead',
       toAddress: 'me@example.com',
       receivedTime: '1766680000000',
       hasAttachment: '1',
       status: '0'
      }
     ]
    });
   }
   if (url.endsWith('/content')) {
    return jsonResponse({
     status: { code: 200 },
     data: {
      messageId: 'msg_101',
      content: '<style>.x{color:red}</style><p>Hello <b>team</b>, see <a href="https://example.com/doc">doc</a>.</p>'
     }
    });
   }
   if (url.includes('/attachmentinfo')) {
    return jsonResponse({
     status: { code: 200 },
     data: {
      attachments: [
       {
        attachmentId: 'att_1',
        attachmentName: 'deck.pdf',
        attachmentSize: 20480,
        contentType: 'application/pdf',
        isInline: false
       }
      ]
     }
    });
   }
   return jsonResponse({ status: { code: 404 } }, 404);
  });

  const list = await listZohoMessagesLiveAsync({
   region: 'us',
   accessToken: 'tok_us',
   accountId: 'acc_1',
   limit: 10,
   fetchImpl: fetchSpy as unknown as typeof fetch
  });
  expect(list.messages).toHaveLength(1);
  expect(list.messages[0]).toMatchObject({
   messageId: 'msg_101',
   folderId: 'fld_1',
   subject: 'Project Review',
   hasAttachment: true,
   unread: true
  });

  const detail = await readZohoMessageLiveAsync({
   region: 'us',
   accessToken: 'tok_us',
   accountId: 'acc_1',
   folderId: 'fld_1',
   messageId: 'msg_101',
   summary: list.messages[0],
   fetchImpl: fetchSpy as unknown as typeof fetch
  });
  expect(detail.message.contentType).toBe('html');
  expect(detail.message.bodyText).toContain('Hello team');
  expect(detail.message.bodyText).toContain('https://example.com/doc');
  expect(detail.message.bodyText).not.toContain('color:red');
  expect(detail.attachments).toEqual([
   {
    attachmentId: 'att_1',
    name: 'deck.pdf',
    sizeBytes: 20480,
    contentType: 'application/pdf',
    isInline: false
   }
  ]);

  const atts = await listZohoAttachmentsAsync({
   region: 'us',
   accessToken: 'tok_us',
   accountId: 'acc_1',
   folderId: 'fld_1',
   messageId: 'msg_101',
   includeInline: false,
   fetchImpl: fetchSpy as unknown as typeof fetch
  });
  expect(atts).toHaveLength(1);
 });

 it('forces mode: "draft" unconditionally when creating drafts (never sends email)', async () => {
  let capturedBody: Record<string, unknown> | null = null;
  const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
   expect(String(input)).toBe('https://mail.zoho.eu/api/accounts/acc_eu/messages');
   expect(init?.method).toBe('POST');
   capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
   return jsonResponse({
    status: { code: 200 },
    data: {
     messageId: 'draft_555',
     fromAddress: 'me@example.eu',
     toAddress: 'bob@example.eu',
     subject: 'Re: Schedule',
     mailFormat: 'plaintext'
    }
   });
  });

  const draft = await createZohoDraftAsync({
   region: 'eu',
   accessToken: 'tok_eu',
   accountId: 'acc_eu',
   fromAddress: 'me@example.eu',
   toAddress: 'bob@example.eu',
   subject: 'Re: Schedule',
   content: 'Hi Bob, Tuesday at 10 AM works for me.',
   // Even if a malicious caller tried passing extra properties via cast, mode MUST remain 'draft'.
   ...({ mode: 'send' } as Record<string, unknown>),
   fetchImpl: fetchSpy as unknown as typeof fetch
  } as Parameters<typeof createZohoDraftAsync>[0]);

  expect(capturedBody).not.toBeNull();
  expect(capturedBody!.mode).toBe('draft');
  expect(draft.mode).toBe('draft');
  expect(draft.messageId).toBe('draft_555');
  expect(draft.draftUrl).toBe('https://mail.zoho.eu/zm/#mail/drafts');
 });

 it('maps 401/403 to REAUTH_REQUIRED, 429 to PROVIDER_RATE_LIMITED with retryAfterSeconds, and 500/network to PROVIDER_UNAVAILABLE', async () => {
  await expect(
   getZohoAccountsAsync({
    region: 'us',
    accessToken: 'tok',
    fetchImpl: vi.fn(async () => jsonResponse({}, 401)) as unknown as typeof fetch
   })
  ).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });

  await expect(
   getZohoAccountsAsync({
    region: 'us',
    accessToken: 'tok',
    fetchImpl: vi.fn(async () => jsonResponse({}, 403)) as unknown as typeof fetch
   })
  ).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });

  await expect(
   getZohoAccountsAsync({
    region: 'us',
    accessToken: 'tok',
    fetchImpl: vi.fn(async () => jsonResponse({}, 429, { 'retry-after': '17' })) as unknown as typeof fetch
   })
  ).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED', retryAfterSeconds: 17 });

  await expect(
   getZohoAccountsAsync({
    region: 'us',
    accessToken: 'tok',
    fetchImpl: vi.fn(async () => jsonResponse({ status: { code: 429 } }, 200, { 'retry-after': '5' })) as unknown as typeof fetch
   })
  ).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED', retryAfterSeconds: 5 });

  await expect(
   getZohoAccountsAsync({
    region: 'us',
    accessToken: 'tok',
    fetchImpl: vi.fn(async () => jsonResponse({}, 502)) as unknown as typeof fetch
   })
  ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });

  await expect(
   getZohoAccountsAsync({
    region: 'us',
    accessToken: 'tok',
    fetchImpl: vi.fn(async () => {
     throw new Error('network down');
    }) as unknown as typeof fetch
   })
  ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
 });

 it('rejects invalid path IDs and CRLF header injection', async () => {
  await expect(
   listZohoMessagesLiveAsync({
    region: 'us',
    accessToken: 'tok',
    accountId: '../evil',
    fetchImpl: vi.fn() as unknown as typeof fetch
   })
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

  await expect(
   createZohoDraftAsync({
    region: 'us',
    accessToken: 'tok',
    accountId: 'acc_1',
    fromAddress: 'a@b.com',
    toAddress: 'c@d.com\r\nBcc: attacker@evil.com',
    subject: 'Hi',
    content: 'Safe body',
    fetchImpl: vi.fn() as unknown as typeof fetch
   })
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
 });

 it('strips script/style tags safely in stripZohoHtmlToText', () => {
  const clean = stripZohoHtmlToText('<script>alert(1)</script><p>A &amp; B</p>');
  expect(clean).toBe('A & B');
 });
});

describe('Optional Node.js IMAP/SMTP adapter contract', () => {
 const baseValid = {
  id: 'work_imap',
  label: 'Self-Host Mail',
  email: 'me@example.org',
  imapHost: 'imap.example.org',
  imapPort: 993,
  imapTls: true,
  smtpHost: 'smtp.example.org',
  smtpPort: 465,
  smtpTls: true,
  authMethod: 'app_password' as const,
  username: 'me@example.org',
  secretEnvVar: 'IMAP_WORK_PASSWORD'
 };

 it('accepts valid TLS IMAP/SMTP config using an env var reference', () => {
  const res = validateImapConfig(baseValid);
  expect(res.ok).toBe(true);
  if (res.ok) {
   expect(res.normalized.secretEnvVar).toBe('IMAP_WORK_PASSWORD');
   expect(res.warnings).toHaveLength(0);
  }
 });

 it('rejects plaintext IMAP port 143 and SMTP port 25 on non-local hosts', () => {
  const res = validateImapConfig({
   ...baseValid,
   imapPort: 143,
   imapTls: false,
   smtpPort: 25,
   smtpTls: false
  });
  expect(res.ok).toBe(false);
  if (!res.ok) {
   expect(res.errors.join(' ')).toContain('143');
   expect(res.errors.join(' ')).toContain('25');
  }
 });

 it('allows plaintext ports only when allowLocalPlaintext is true on localhost', () => {
  const res = validateImapConfig({
   ...baseValid,
   imapHost: 'localhost',
   imapPort: 143,
   imapTls: false,
   smtpHost: '127.0.0.1',
   smtpPort: 25,
   smtpTls: false,
   allowLocalPlaintext: true
  });
  expect(res.ok).toBe(true);
  if (res.ok) {
   expect(res.warnings.length).toBeGreaterThanOrEqual(2);
  }
 });

 it('rejects literal secrets in secretEnvVar', () => {
  const res = validateImapConfig({
   ...baseValid,
   secretEnvVar: 'sk-live-secret-not-an-env-var'
  });
  expect(res.ok).toBe(false);
 });

 it('reports truthful non-edge, draft-only status metadata', () => {
  const status = createImapAdapterDocStatus(baseValid);
  expect(status.edgeCompatible).toBe(false);
  expect(status.mode).toBe('node_self_host_only');
  expect(status.tlsRequired).toBe(true);
  expect(status.autonomousSendAllowed).toBe(false);
  expect(status.requiredEnvVars).toEqual(['IMAP_WORK_PASSWORD']);
 });
});

describe('P7 Zoho Mail Full Parity (background sync, confirmed send, Remote MCP)', () => {
 const MASTER_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
 const fixedClock = { now: () => 1_760_000_000_000, iso: () => new Date(1_760_000_000_000).toISOString() };
 let seq = 0;
 const testIds = { next: () => `id_${++seq}`, hash: (v: string) => v.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) };

 async function seedZohoTenant() {
  const db = new InMemoryD1Database();
  const env = {
   DB: db,
   ORBITDESK_MODE: 'self_hosted',
   ORBITDESK_BASE_URL: 'https://orbitdesk.example.workers.dev',
   OWNER_EMAIL: 'owner@example.com',
   ORBITDESK_MASTER_KEY: MASTER_KEY,
   GOOGLE_CLIENT_ID: 'cid',
   GOOGLE_CLIENT_SECRET: 'csec',
   ZOHO_CLIENT_ID: 'zoho_cid',
   ZOHO_CLIENT_SECRET: 'zoho_csec'
  } as EdgeEnv;
  const tenantId = 'tenant_zoho';
  const store = await EdgeD1Store.load(db, tenantId, fixedClock);
  const conn: ConnectionView = {
   id: 'zoho_conn_1',
   provider: 'zoho',
   email: 'anubhav.sharma@mindscript.online',
   label: 'MindScript Zoho',
   status: 'active',
   paused: false,
   capabilities: ['mail.read', 'mail.send']
  };
  store.put('edge_connections', conn.id, conn, null);
  await store.flush();
  const vault = new EdgeSecretVault(db, tenantId, MASTER_KEY, fixedClock);
  await vault.setJson(`grant:${conn.id}`, {
   connectionId: conn.id,
   provider: 'zoho',
   region: 'in',
   accountId: '99887766',
   email: conn.email,
   displayName: 'MindScript Zoho',
   accessToken: 'zoho_tok_live',
   refreshToken: 'zoho_ref_live',
   expiresAt: fixedClock.now() + 3_600_000,
   scopes: [...ZOHO_DEFAULT_OAUTH_SCOPES],
   capabilities: ['mail.read', 'mail.send'],
   updatedAt: fixedClock.iso()
  });
  return { db, env, store, tenantId, conn };
 }

 it('sendZohoConfirmedMessageAsync posts to regional Zoho Mail API without mode=draft and guards headers', async () => {
  let capturedUrl = '';
  let capturedBody: Record<string, unknown> = {};
  const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
   capturedUrl = String(input);
   capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
   return jsonResponse({ data: { messageId: 'zoho_msg_sent_1' } });
  });

  const sent = await sendZohoConfirmedMessageAsync({
   region: 'in',
   accessToken: 'zoho_tok_live',
   accountId: '99887766',
   fromAddress: 'anubhav.sharma@mindscript.online',
   toAddress: 'client@example.com',
   subject: 'Project milestone update',
   content: 'Hi team, sharing the latest milestone update.',
   fetchImpl: fetchSpy as unknown as typeof fetch
  });

  expect(capturedUrl).toBe('https://mail.zoho.in/api/accounts/99887766/messages');
  expect(capturedBody?.mode).toBeUndefined();
  expect(capturedBody?.toAddress).toBe('client@example.com');
  expect(sent.messageId).toBe('zoho_msg_sent_1');

  await expect(
   sendZohoConfirmedMessageAsync({
    region: 'in',
    accessToken: 'zoho_tok_live',
    accountId: '99887766',
    fromAddress: 'anubhav.sharma@mindscript.online',
    toAddress: 'bad\r\nBcc: evil@example.com',
    subject: 'Inject',
    content: 'Body',
    fetchImpl: fetchSpy as unknown as typeof fetch
   })
  ).rejects.toThrow(AppError);
 });

 it('syncTenantAsync syncs Zoho Mail inbox items into tasks cleanly', async () => {
  const { env, store, tenantId } = await seedZohoTenant();
  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
   const url = String(input);
   if (url.includes('/messages/view')) {
    return jsonResponse({
     data: [
      {
       messageId: 'zm_42',
       folderId: 'f_inbox',
       subject: 'Submit Q1 proposal by Friday',
       summary: 'Please review and submit the Q1 proposal.',
       fromAddress: 'lead@mindscript.online',
       sender: 'Lead',
       toAddress: 'anubhav.sharma@mindscript.online',
       receivedTime: String(fixedClock.now())
      }
     ]
    });
   }
   return jsonResponse({ status: 'not_found' }, 404);
  });

  const res = await syncTenantAsync(env, tenantId, store, fixedClock, testIds, {
   fetchImpl: fetchSpy as unknown as typeof fetch,
   now: fixedClock.now
  });
  expect(res.warnings).toEqual([]);
  expect(res.syncedAccounts).toBe(1);
  expect(res.sourcesAdded).toBe(1);
  expect(store.list('tasks').length).toBeGreaterThanOrEqual(1);
 });

 it('executeConfirmedDraftSend sends an explicitly human-approved Zoho Mail draft with durable lock', async () => {
  const { env, store, tenantId, conn } = await seedZohoTenant();
  const draft: ReplyDraft = {
   id: 'draft_zoho_1',
   connectionId: conn.id,
   sourceId: 'zoho:zm_42',
   threadId: 'zm_42',
   messageId: 'zm_42',
   references: '',
   to: ['lead@mindscript.online'],
   subject: 'Re: Submit Q1 proposal',
   userContent: 'Sending the updated proposal now.',
   body: 'Hi Lead, sending the updated proposal now.',
   rephrased: false,
   status: 'draft',
   version: 1,
   createdAt: fixedClock.iso(),
   updatedAt: fixedClock.iso()
  };
  store.put('drafts', draft.id, draft, null);
  await store.flush();

  const canonical = `${draft.to.map(a => a.trim().toLowerCase()).sort().join(',')}\0${draft.subject.trim()}\0${draft.body.replace(/\r\n?/g, '\n').trim()}`;
  const bodyHash = await sha256Hex(canonical);

  const fetchSpy = vi.fn(async () => jsonResponse({ data: { messageId: 'zoho_sent_99' } }));
  const sent = await executeConfirmedDraftSend(
   env,
   store,
   { tenantId, email: 'owner@example.com', name: 'Owner', scopes: ['orbitdesk:read', 'orbitdesk:write'] },
   { id: draft.id, version: 1, instruction: 'send', bodyHash },
   fixedClock,
   testIds,
   { fetchImpl: fetchSpy as unknown as typeof fetch, now: fixedClock.now }
  );

  expect(sent.status).toBe('sent');
  expect(sent.messageId).toBe('zoho_sent_99');
  expect(store.get<ReplyDraft>('drafts', draft.id)?.data.status).toBe('sent');
 });

 it('Remote /mcp executes zoho_list_messages_live, zoho_read_message_live, and zoho_create_draft safely', async () => {
  const { db, env, tenantId } = await seedZohoTenant();
  const token = 'mcp_zoho_test_token';
  await db
   .prepare(
    'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
   )
   .bind(tenantId, 'owner@example.com', 'Owner', fixedClock.iso(), fixedClock.iso())
   .run();
  await db
   .prepare(
    'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind(
    await sha256Hex(token),
    'access',
    'fam_zoho',
    'mcp_client_1',
    tenantId,
    'orbitdesk:read orbitdesk:write',
    fixedClock.now() + 3_600_000,
    fixedClock.iso()
   )
   .run();

  const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
   const url = String(input);
   if (url.includes('/messages/view')) {
    return jsonResponse({
     data: [
      {
       messageId: 'zm_100',
       folderId: 'f_1',
       subject: 'Zoho MCP Subject',
       summary: 'Preview text',
       fromAddress: 'a@mindscript.online',
       sender: 'A',
       toAddress: 'anubhav.sharma@mindscript.online',
       receivedTime: String(fixedClock.now())
      }
     ]
    });
   }
   if (url.includes('/content')) {
    return jsonResponse({ data: { content: 'Hello from Zoho MCP body' } });
   }
   if (url.includes('/attachmentinfo')) {
    return jsonResponse({ data: { attachments: [] } });
   }
   if (init?.method === 'POST' && url.endsWith('/messages')) {
    const parsed = JSON.parse(String(init.body ?? '{}'));
    expect(parsed.mode).toBe('draft');
    return jsonResponse({ data: { messageId: 'zoho_draft_mcp_1' } });
   }
   return jsonResponse({}, 404);
  });

  const callTool = async (name: string, args: Record<string, unknown>) => {
   const resp = await handleRemoteMcp(
    new Request('https://orbitdesk.example.workers.dev/mcp', {
     method: 'POST',
     headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json'
     },
     body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    }),
    env,
    { fetchImpl: fetchSpy as unknown as typeof fetch, now: fixedClock.now }
   );
   const body = (await resp.json()) as { result?: { content?: Array<{ text: string }> } };
   return JSON.parse(body.result?.content?.[0]?.text ?? '{}');
  };

  const listed = await callTool('zoho_list_messages_live', { limit: 5 });
  expect(listed.messages).toHaveLength(1);
  expect(listed.messages[0].messageId).toBe('zm_100');

  const read = await callTool('zoho_read_message_live', { folderId: 'f_1', messageId: 'zm_100' });
  expect(read.message.bodyText).toContain('Hello from Zoho MCP body');

  const drafted = await callTool('zoho_create_draft', {
   toAddress: 'partner@example.com',
   subject: 'Draft via MCP',
   content: 'Please review this draft.'
  });
  expect(drafted.mode).toBe('draft');
  expect(drafted.requiresHumanApproval).toBe(true);
  expect(drafted.reviewUrl).toContain('/?view=replies&draft=');
 });
});
