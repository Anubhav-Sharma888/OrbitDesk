import { describe, expect, it, vi } from 'vitest';
import {
  MICROSOFT_DEFAULT_SCOPES,
  assertMicrosoftUrl,
  buildMicrosoftAuthorizeUrl,
  createMicrosoftDraftAsync,
  listMicrosoftCalendarsAsync,
  listMicrosoftMessagesLiveAsync,
  normalizeMicrosoftTenant,
  readMicrosoftMessageLiveAsync,
  sendMicrosoftConfirmedMessageAsync,
} from '../../src/edge/microsoft-async.js';
import { EdgeD1Store, EdgeSecretVault, sha256Hex } from '../../src/edge/d1-store.js';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import {
  CSRF_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  createSessionToken,
  getMicrosoftAccessToken,
  type MicrosoftGrantRecord,
} from '../../src/edge/oauth21.js';
import {
  handleMicrosoftCallback,
  handleMicrosoftLinkGet,
  handleMicrosoftLinkPost,
} from '../../src/edge/oauth/microsoft-routes.js';
import { executeConfirmedDraftSend } from '../../src/edge/routes/send-routes.js';
import { syncTenantAsync } from '../../src/edge/sync.js';
import type { EdgeEnv } from '../../src/edge/types.js';
import { handleEdgeRequest } from '../../src/edge/worker.js';
import { handleRemoteMcp, REMOTE_TOOLS } from '../../src/mcp/remote.js';
import { EDGE_AGENT_SYSTEM_PROMPT } from '../../src/edge/agent/prompt.js';
import { AppError, type ConnectionView, type ReplyDraft } from '../../src/shared/contracts.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const MASTER_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const FIXED_NOW = 1_760_000_000_000;
const fixedClock = { now: () => FIXED_NOW, iso: () => new Date(FIXED_NOW).toISOString() };
let seq = 0;
const testIds = {
  next: () => `ms_id_${++seq}`,
  hash: (v: string) => v.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16),
};

async function createTestContext(overrides: Partial<EdgeEnv> = {}) {
  const db = new InMemoryD1Database();
  const env = {
    DB: db,
    WORKENVOY_MODE: 'self_hosted',
    WORKENVOY_BASE_URL: 'https://workenvoy.example.workers.dev',
    OWNER_EMAIL: 'owner@example.com',
    WORKENVOY_MASTER_KEY: MASTER_KEY,
    GOOGLE_CLIENT_ID: 'g_cid',
    GOOGLE_CLIENT_SECRET: 'g_csec',
    MICROSOFT_CLIENT_ID: 'ms_cid_123',
    MICROSOFT_CLIENT_SECRET: 'ms_csec_456',
    ...overrides,
  } as EdgeEnv;

  const tenantId = 'tenant_ms';
  await db
    .prepare(
      'INSERT INTO tenants (tenant_id, email, name, google_sub, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(tenantId, 'owner@example.com', 'Owner', 'sub_owner', 'owner', fixedClock.iso(), fixedClock.iso())
    .run();

  const { token } = await createSessionToken(env, tenantId, undefined, FIXED_NOW);
  const sessionCookie = `${SESSION_COOKIE_NAME}=${token}`;
  const store = await EdgeD1Store.load(db, tenantId, fixedClock);
  return { db, env, store, tenantId, sessionCookie };
}

async function seedMicrosoftAccount(
  db: InMemoryD1Database,
  store: EdgeD1Store,
  tenantId: string,
  overrides: {
    expiresAt?: number;
    capabilities?: ConnectionView['capabilities'];
    refreshToken?: string;
  } = {}
) {
  const connId = 'm_0123456789abcdef';
  const capabilities = overrides.capabilities ?? ['mail.read', 'mail.send', 'calendar.list', 'calendar.read'];
  const conn: ConnectionView = {
    id: connId,
    provider: 'microsoft',
    email: 'anubhav.sharma@op.iitg.ac.in',
    label: 'Anubhav Sharma (Outlook / Microsoft 365)',
    status: 'active',
    paused: false,
    capabilities,
    backgroundReady: true,
    backgroundCapabilities: capabilities,
  };
  store.put('edge_connections', connId, conn, null);
  await store.flush();

  const grant: MicrosoftGrantRecord = {
    connectionId: connId,
    provider: 'microsoft',
    tenantAuthority: 'common',
    microsoftUserId: 'ms-user-42',
    email: conn.email,
    displayName: 'Anubhav Sharma',
    accessToken: 'ms_access_live',
    refreshToken: overrides.refreshToken ?? 'ms_refresh_live',
    expiresAt: overrides.expiresAt ?? FIXED_NOW + 3_600_000,
    scopes: [...MICROSOFT_DEFAULT_SCOPES, 'Mail.Send'],
    capabilities,
    updatedAt: fixedClock.iso(),
  };
  const vault = new EdgeSecretVault(db, tenantId, MASTER_KEY, fixedClock);
  await vault.setJson(`grant:${connId}`, grant);
  return { conn, grant, vault };
}

describe('Microsoft / Outlook tenant normalization & SSRF guard', () => {
  it('normalizes valid tenants and falls back to common on invalid input', () => {
    expect(normalizeMicrosoftTenant('common')).toBe('common');
    expect(normalizeMicrosoftTenant('consumers')).toBe('consumers');
    expect(normalizeMicrosoftTenant('organizations')).toBe('organizations');
    expect(normalizeMicrosoftTenant('bad tenant/../../x')).toBe('common');
    expect(normalizeMicrosoftTenant(undefined, 'consumers')).toBe('consumers');
  });

  it('strictly allows only login.microsoftonline.com and graph.microsoft.com over HTTPS', () => {
    expect(assertMicrosoftUrl('https://login.microsoftonline.com/common/oauth2/v2.0/token').hostname).toBe(
      'login.microsoftonline.com'
    );
    expect(assertMicrosoftUrl('https://graph.microsoft.com/v1.0/me/messages').hostname).toBe('graph.microsoft.com');

    expect(() => assertMicrosoftUrl('http://graph.microsoft.com/v1.0/me')).toThrow(AppError);
    expect(() => assertMicrosoftUrl('https://evil.example.com/v1.0/me')).toThrow(AppError);
    expect(() => assertMicrosoftUrl('https://graph.microsoft.com.evil.com/v1.0/me')).toThrow(AppError);
    expect(() => assertMicrosoftUrl('https://user:pass@graph.microsoft.com/v1.0/me')).toThrow(AppError);
    expect(() => assertMicrosoftUrl('https://graph.microsoft.com:8443/v1.0/me')).toThrow(AppError);
    expect(() => assertMicrosoftUrl('https://169.254.169.254/latest/meta-data')).toThrow(AppError);
  });

  it('builds PKCE S256 authorize URLs for common, consumers, and organizations', () => {
    for (const tenant of ['common', 'consumers', 'organizations']) {
      const authUrl = new URL(
        buildMicrosoftAuthorizeUrl({
          tenant,
          clientId: 'ms_cid_123',
          redirectUri: 'https://workenvoy.example.workers.dev/oauth/microsoft/callback',
          state: 'st_123',
          codeChallenge: 'cc_xyz',
          loginHint: 'anubhav.sharma@op.iitg.ac.in',
        })
      );
      expect(authUrl.origin).toBe('https://login.microsoftonline.com');
      expect(authUrl.pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
      expect(authUrl.searchParams.get('code_challenge')).toBe('cc_xyz');
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authUrl.searchParams.get('response_type')).toBe('code');
      expect(authUrl.searchParams.get('login_hint')).toBe('anubhav.sharma@op.iitg.ac.in');
    }
  });
});

describe('Microsoft / Outlook OAuth 2.0 routes & token lifecycle', () => {
  it('handleMicrosoftLinkGet renders setup guidance when secrets are missing', async () => {
    const { env, sessionCookie } = await createTestContext({
      MICROSOFT_CLIENT_ID: undefined,
      MICROSOFT_CLIENT_SECRET: undefined,
    });
    const req = new Request('https://workenvoy.example.workers.dev/oauth/microsoft/link', {
      headers: { Cookie: sessionCookie },
    });
    const resp = await handleMicrosoftLinkGet(req, new URL(req.url), env, FIXED_NOW);
    expect(resp.status).toBe(200);
    const html = await resp.text();
    expect(html).toContain('Configure Microsoft Entra ID');
    expect(html).toContain('MICROSOFT_CLIENT_ID');
    expect(html).toContain('/oauth/microsoft/callback');
  });

  it('handleMicrosoftLinkGet renders CSRF-protected form and handleMicrosoftLinkPost stores PKCE state & enforces rate limit', async () => {
    const { db, env, sessionCookie } = await createTestContext();
    const getReq = new Request(
      'https://workenvoy.example.workers.dev/oauth/microsoft/link?tenant=organizations&hint=anubhav.sharma@op.iitg.ac.in',
      { headers: { Cookie: sessionCookie } }
    );
    const getResp = await handleMicrosoftLinkGet(getReq, new URL(getReq.url), env, FIXED_NOW);
    expect(getResp.status).toBe(200);
    expect(getResp.headers.get('content-security-policy')).toContain('https://login.microsoftonline.com');
    const html = await getResp.text();
    const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
    expect(csrfMatch).not.toBeNull();
    const csrf = csrfMatch![1];
    const cookieHeader = `${sessionCookie}; ${CSRF_COOKIE_NAME}=${csrf}`;

    const postReq = new Request('https://workenvoy.example.workers.dev/oauth/microsoft/link', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        csrf_token: csrf,
        tenant: 'organizations',
        hint: 'anubhav.sharma@op.iitg.ac.in',
        allow_send: '1',
      }).toString(),
    });
    const postResp = await handleMicrosoftLinkPost(postReq, env, FIXED_NOW);
    expect(postResp.status).toBe(302);
    const loc = new URL(postResp.headers.get('Location')!);
    expect(loc.origin).toBe('https://login.microsoftonline.com');
    expect(loc.pathname).toBe('/organizations/oauth2/v2.0/authorize');
    const state = loc.searchParams.get('state')!;
    const stateHash = await sha256Hex(state);
    const pending = await db
      .prepare('SELECT mode, connection_hint, tenant_id FROM oauth_pending_google WHERE state_hash = ?')
      .bind(stateHash)
      .first<{ mode: string; connection_hint: string; tenant_id: string }>();
    expect(pending?.mode).toBe('microsoft_link');
    expect(pending?.connection_hint).toBe('organizations');
    expect(pending?.tenant_id).toBe('tenant_ms');

    // Rate limit (LINK_RATE_LIMIT_MAX = 30) eventually returns 429
    let got429 = false;
    for (let i = 0; i < 35; i++) {
      const r = await handleMicrosoftLinkPost(
        new Request('https://workenvoy.example.workers.dev/oauth/microsoft/link', {
          method: 'POST',
          headers: {
            Cookie: cookieHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ csrf_token: csrf, tenant: 'common' }).toString(),
        }),
        env,
        FIXED_NOW
      );
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    expect(got429).toBe(true);
  });

  it('handleMicrosoftCallback exchanges code, encrypts grant:m_*, upserts connection, and explains AADSTS65001 admin consent', async () => {
    const { db, env, tenantId } = await createTestContext();
    const state = 'ms_state_ok';
    await db
      .prepare(
        'INSERT INTO oauth_pending_google (state_hash, mode, client_id, redirect_uri, scope, code_challenge, code_challenge_method, client_state, resource, pkce_verifier, tenant_id, connection_hint, capabilities_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(
        await sha256Hex(state),
        'microsoft_link',
        null,
        null,
        [...MICROSOFT_DEFAULT_SCOPES, 'Mail.Send'].join(' '),
        null,
        null,
        null,
        null,
        'verifier_123',
        tenantId,
        'common',
        JSON.stringify(['mail.read', 'mail.send', 'calendar.list', 'calendar.read']),
        FIXED_NOW + 300_000,
        fixedClock.iso()
      )
      .run();

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/oauth2/v2.0/token')) {
        return jsonResponse({
          access_token: 'ms_tok_new',
          refresh_token: 'ms_ref_new',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: [...MICROSOFT_DEFAULT_SCOPES, 'Mail.Send'].join(' '),
        });
      }
      if (url.includes('/v1.0/me')) {
        return jsonResponse({
          id: 'ms-user-99',
          displayName: 'Anubhav Sharma',
          mail: 'anubhav@outlook.com',
          userPrincipalName: 'anubhav@outlook.com',
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const cbUrl = new URL(`https://workenvoy.example.workers.dev/oauth/microsoft/callback?state=${state}&code=code_abc`);
    const resp = await handleMicrosoftCallback(cbUrl, env, { fetchImpl: fetchSpy as unknown as typeof fetch }, FIXED_NOW);
    expect(resp.status).toBe(302);
    expect(resp.headers.get('Location')).toBe('/?view=accounts&linked=1&provider=microsoft');

    const connId = 'm_' + (await sha256Hex('microsoft:ms-user-99')).slice(0, 16);
    const loaded = await EdgeD1Store.load(db, tenantId, fixedClock);
    const conn = loaded.get<ConnectionView>('edge_connections', connId)?.data;
    expect(conn?.provider).toBe('microsoft');
    expect(conn?.email).toBe('anubhav@outlook.com');
    expect(conn?.status).toBe('active');
    expect(conn?.capabilities).toContain('mail.send');

    const vault = new EdgeSecretVault(db, tenantId, MASTER_KEY, fixedClock);
    const grant = await vault.getJson<MicrosoftGrantRecord>(`grant:${connId}`);
    expect(grant?.accessToken).toBe('ms_tok_new');
    expect(grant?.refreshToken).toBe('ms_ref_new');

    // AADSTS65001 institutional admin consent error page
    const stateAdmin = 'ms_state_admin';
    await db
      .prepare(
        'INSERT INTO oauth_pending_google (state_hash, mode, client_id, redirect_uri, scope, code_challenge, code_challenge_method, client_state, resource, pkce_verifier, tenant_id, connection_hint, capabilities_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(
        await sha256Hex(stateAdmin),
        'microsoft_link',
        null,
        null,
        'Mail.Read',
        null,
        null,
        null,
        null,
        'verifier_456',
        tenantId,
        'organizations',
        JSON.stringify(['mail.read']),
        FIXED_NOW + 300_000,
        fixedClock.iso()
      )
      .run();
    const adminCbUrl = new URL(
      `https://workenvoy.example.workers.dev/oauth/microsoft/callback?state=${stateAdmin}&error=consent_required&error_description=AADSTS65001`
    );
    const adminResp = await handleMicrosoftCallback(adminCbUrl, env, {}, FIXED_NOW);
    expect(adminResp.status).toBe(403);
    const adminHtml = await adminResp.text();
    expect(adminHtml).toContain('Institute admin approval required');
    expect(adminHtml).toContain('SECURITY.md');
  });

  it('getMicrosoftAccessToken rotates refreshed token and marks status reconnect on REAUTH_REQUIRED', async () => {
    const { db, env, store, tenantId } = await createTestContext();
    const { conn, vault } = await seedMicrosoftAccount(db, store, tenantId, {
      expiresAt: FIXED_NOW - 10_000,
    });

    const refreshOk = vi.fn(async () =>
      jsonResponse({
        access_token: 'ms_tok_rotated',
        refresh_token: 'ms_ref_rotated',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: MICROSOFT_DEFAULT_SCOPES.join(' '),
      })
    );
    const res = await getMicrosoftAccessToken(env, tenantId, conn.id, {
      now: () => FIXED_NOW,
      fetchImpl: refreshOk as unknown as typeof fetch,
    });
    expect(res.accessToken).toBe('ms_tok_rotated');
    const saved = await vault.getJson<MicrosoftGrantRecord>(`grant:${conn.id}`);
    expect(saved?.refreshToken).toBe('ms_ref_rotated');

    // Expire again and simulate invalid_grant
    await vault.setJson(`grant:${conn.id}`, { ...saved!, expiresAt: FIXED_NOW - 10_000 });
    const refreshFail = vi.fn(async () =>
      jsonResponse({ error: 'invalid_grant', error_description: 'Token revoked' }, 400)
    );
    await expect(
      getMicrosoftAccessToken(env, tenantId, conn.id, {
        now: () => FIXED_NOW,
        fetchImpl: refreshFail as unknown as typeof fetch,
      })
    ).rejects.toThrow(AppError);

    const after = await EdgeD1Store.load(db, tenantId, fixedClock);
    expect(after.get<ConnectionView>('edge_connections', conn.id)?.data.status).toBe('reconnect');
  });
});

describe('Microsoft Graph Mail/Calendar helpers, Sync, Confirmed Send, Disconnect & MCP', () => {
  it('lists, reads, creates draft-only, sends confirmed mail, and lists calendars', async () => {
    let sawDraftEndpoint = false;
    let sawSendEndpoint = false;
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1.0/me/messages?') && (!init?.method || init.method === 'GET')) {
        return jsonResponse({
          value: [
            {
              id: 'msg_1',
              subject: 'Lab Notice',
              bodyPreview: 'Submit Friday',
              from: { emailAddress: { name: 'Prof', address: 'prof@iitg.ac.in' } },
              receivedDateTime: fixedClock.iso(),
              isRead: false,
            },
          ],
        });
      }
      if (url.includes('/v1.0/me/messages/msg_1')) {
        return jsonResponse({
          id: 'msg_1',
          subject: 'Lab Notice',
          bodyPreview: 'Submit Friday',
          body: { contentType: 'text', content: 'Please submit report by Friday 5pm.' },
          from: { emailAddress: { name: 'Prof', address: 'prof@iitg.ac.in' } },
          receivedDateTime: fixedClock.iso(),
          isRead: false,
          hasAttachments: false,
        });
      }
      if (url.endsWith('/v1.0/me/messages') && init?.method === 'POST') {
        sawDraftEndpoint = true;
        return jsonResponse({ id: 'draft_ms_1', subject: 'Re: Lab Notice' }, 201);
      }
      if (url.endsWith('/v1.0/me/sendMail') && init?.method === 'POST') {
        sawSendEndpoint = true;
        return new Response(null, { status: 202 });
      }
      if (url.includes('/v1.0/me/calendars')) {
        return jsonResponse({
          value: [{ id: 'cal_1', name: 'Calendar', canEdit: true, isDefaultCalendar: true }],
        });
      }
      throw new Error(`Unexpected ${init?.method} ${url}`);
    });
    const f = fetchSpy as unknown as typeof fetch;

    const listed = await listMicrosoftMessagesLiveAsync({ accessToken: 'tok', limit: 5, fetchImpl: f });
    expect(listed.messages).toHaveLength(1);
    expect(listed.messages[0].subject).toBe('Lab Notice');

    const full = await readMicrosoftMessageLiveAsync({ accessToken: 'tok', messageId: 'msg_1', fetchImpl: f });
    expect(full.body).toContain('Friday 5pm');

    const draft = await createMicrosoftDraftAsync({
      accessToken: 'tok',
      to: ['prof@iitg.ac.in'],
      subject: 'Re: Lab Notice',
      body: 'Received, thank you!',
      fetchImpl: f,
    });
    expect(draft.id).toBe('draft_ms_1');
    expect(sawDraftEndpoint).toBe(true);
    expect(sawSendEndpoint).toBe(false);

    const sent = await sendMicrosoftConfirmedMessageAsync({
      accessToken: 'tok',
      to: ['prof@iitg.ac.in'],
      subject: 'Re: Lab Notice',
      body: 'Received, thank you!',
      fetchImpl: f,
    });
    expect(sent.ok).toBe(true);
    expect(sawSendEndpoint).toBe(true);

    const cals = await listMicrosoftCalendarsAsync({ accessToken: 'tok', connectionId: 'm_1', fetchImpl: f });
    expect(cals).toHaveLength(1);
    expect(cals[0].writable).toBe(true);
  });

  it('syncTenantAsync imports ms_* sources & Outlook calendars, executeConfirmedDraftSend marks pending then sent, and disconnect deletes grant:m_*', async () => {
    const { db, env, store, tenantId, sessionCookie } = await createTestContext();
    const { conn, vault } = await seedMicrosoftAccount(db, store, tenantId);

    let sendCalls = 0;
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1.0/me/messages?')) {
        return jsonResponse({
          value: [
            {
              id: 'msg-sync-1',
              subject: 'IITG Orientation',
              bodyPreview: 'Welcome to campus',
              from: { emailAddress: { name: 'Dean', address: 'dean@iitg.ac.in' } },
              receivedDateTime: fixedClock.iso(),
            },
          ],
        });
      }
      if (url.includes('/v1.0/me/calendars')) {
        return jsonResponse({
          value: [{ id: 'cal-out-1', name: 'IITG Schedule', canEdit: false, isDefaultCalendar: true }],
        });
      }
      if (url.endsWith('/v1.0/me/sendMail') && init?.method === 'POST') {
        sendCalls++;
        return new Response(null, { status: 202 });
      }
      throw new Error(`Unexpected ${init?.method} ${url}`);
    });
    const f = fetchSpy as unknown as typeof fetch;

    const synced = await syncTenantAsync(env, tenantId, store, fixedClock, testIds, {
      fetchImpl: f,
      now: fixedClock.now,
    });
    expect(synced.syncedAccounts).toBe(1);
    expect(synced.calendarsFound).toBe(1);
    const sources = store.list<{ id: string }>('sources').map(r => r.data.id);
    expect(sources.some(id => id.startsWith('ms_'))).toBe(true);

    const draft: ReplyDraft = {
      id: 'draft_ms_confirm_1',
      connectionId: conn.id,
      sourceId: `ms:msg-sync-1`,
      threadId: 'msg-sync-1',
      messageId: 'msg-sync-1',
      references: '',
      to: ['dean@iitg.ac.in'],
      subject: 'Re: IITG Orientation',
      userContent: 'Thank you for the notice.',
      body: 'Thank you for the notice.',
      rephrased: false,
      status: 'draft',
      version: 1,
      createdAt: fixedClock.iso(),
      updatedAt: fixedClock.iso(),
    };
    store.put('drafts', draft.id, draft, null);
    await store.flush();

    const canonical = `${draft.to.map(a => a.trim().toLowerCase()).sort().join(',')}\0${draft.subject.trim()}\0${draft.body.replace(/\r\n?/g, '\n').trim()}`;
    const bodyHash = await sha256Hex(canonical);

    const sent = await executeConfirmedDraftSend(
      env,
      store,
      { tenantId, email: 'owner@example.com', name: 'Owner', scopes: ['workenvoy:read', 'workenvoy:write'] },
      { id: draft.id, version: 1, instruction: 'send', bodyHash },
      fixedClock,
      testIds,
      { fetchImpl: f, now: fixedClock.now }
    );
    expect(sent.status).toBe('sent');
    expect(sendCalls).toBe(1);

    // Disconnect via /api/rpc removes encrypted grant:m_*
    const discReq = new Request('https://workenvoy.example.workers.dev/api/rpc', {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        Origin: 'https://workenvoy.example.workers.dev',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'account.disconnect', requestId: 'disc_ms_1', payload: { id: conn.id } }),
    });
    const discResp = await handleEdgeRequest(discReq, env, undefined, { now: fixedClock.now, fetchImpl: f });
    expect(discResp.status).toBe(200);
    const discJson = (await discResp.json()) as { ok?: boolean };
    expect(discJson.ok).toBe(true);
    expect(await vault.getJson<MicrosoftGrantRecord>(`grant:${conn.id}`)).toBeNull();
  });

  it('registers and executes all 3 Outlook tools on Remote MCP (48 total) with ZERO email-sending tools', async () => {
    expect(REMOTE_TOOLS).toHaveLength(48);
    const names = REMOTE_TOOLS.map(t => t.name);
    expect(names).toEqual(
      expect.arrayContaining(['outlook_list_messages_live', 'outlook_read_message_live', 'outlook_create_draft'])
    );
    expect(names.some(n => /send/i.test(n))).toBe(false);

    const { db, env, store, tenantId } = await createTestContext();
    await seedMicrosoftAccount(db, store, tenantId);
    const token = 'mcp_ms_test_token';
    await db
      .prepare(
        'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(
        await sha256Hex(token),
        'access',
        'fam_ms',
        'mcp_client_ms',
        tenantId,
        'workenvoy:read workenvoy:write',
        FIXED_NOW + 3_600_000,
        fixedClock.iso()
      )
      .run();

    let sawSendMail = false;
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1.0/me/sendMail')) {
        sawSendMail = true;
        return new Response(null, { status: 202 });
      }
      if (url.includes('/v1.0/me/messages?')) {
        return jsonResponse({
          value: [
            {
              id: 'ms_mcp_1',
              subject: 'Outlook MCP Subject',
              bodyPreview: 'Preview',
              from: { emailAddress: { name: 'Lab', address: 'lab@iitg.ac.in' } },
              receivedDateTime: fixedClock.iso(),
              isRead: false,
            },
          ],
        });
      }
      if (url.includes('/v1.0/me/messages/ms_mcp_1')) {
        return jsonResponse({
          id: 'ms_mcp_1',
          subject: 'Outlook MCP Subject',
          bodyPreview: 'Preview',
          body: { contentType: 'text', content: 'Hello from Outlook MCP body' },
          from: { emailAddress: { name: 'Lab', address: 'lab@iitg.ac.in' } },
          receivedDateTime: fixedClock.iso(),
          isRead: false,
          hasAttachments: false,
        });
      }
      if (init?.method === 'POST' && url.endsWith('/v1.0/me/messages')) {
        return jsonResponse({ id: 'ms_draft_mcp_1', subject: 'Re: Outlook MCP Subject' }, 201);
      }
      return jsonResponse({}, 404);
    });

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const resp = await handleRemoteMcp(
        new Request('https://workenvoy.example.workers.dev/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        }),
        env,
        { fetchImpl: fetchSpy as unknown as typeof fetch, now: fixedClock.now }
      );
      const body = (await resp.json()) as { result?: { content?: Array<{ text: string }> } };
      return JSON.parse(body.result?.content?.[0]?.text ?? '{}');
    };

    const listed = await callTool('outlook_list_messages_live', { limit: 5 });
    expect(listed.messages).toHaveLength(1);
    expect(listed.messages[0].messageId).toBe('ms_mcp_1');

    const read = await callTool('outlook_read_message_live', { messageId: 'ms_mcp_1' });
    expect(read.body).toContain('Hello from Outlook MCP body');

    const drafted = await callTool('outlook_create_draft', {
      to: ['lab@iitg.ac.in'],
      subject: 'Re: Outlook MCP Subject',
      body: 'Thanks, received.',
    });
    expect(drafted.draft.id).toBe('ms_draft_mcp_1');
    expect(sawSendMail).toBe(false);
  });

  it('includes strict request fidelity, one-draft, @WorkEnvoy mention routing, and self-reminder tone guardrails in system prompt', () => {
    expect(EDGE_AGENT_SYSTEM_PROMPT).toContain('STRICT REQUEST FIDELITY');
    expect(EDGE_AGENT_SYSTEM_PROMPT).toContain('NEVER invent extra drafts');
    expect(EDGE_AGENT_SYSTEM_PROMPT).toContain('@WorkEnvoy');
    expect(EDGE_AGENT_SYSTEM_PROMPT).toContain('@MENTION ROUTING');
    expect(EDGE_AGENT_SYSTEM_PROMPT).toContain('self-reminder');
  });
});
