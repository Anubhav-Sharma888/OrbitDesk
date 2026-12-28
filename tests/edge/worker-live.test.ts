import { describe, expect, it } from 'vitest';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { EdgeD1Store, EdgeSecretVault, randomToken, sha256Hex } from '../../src/edge/d1-store.js';
import {
 ANDROID_CLIENT_ID,
 ANDROID_REDIRECT_URI,
 SESSION_COOKIE_NAME,
 authenticateBearerToken,
 authenticateSessionCookie,
 computeS256Challenge,
 createSessionToken,
 handleOAuthRequest,
 isValidRedirectUri
} from '../../src/edge/oauth21.js';
import { handleEdgeRequest, handleEdgeScheduled } from '../../src/edge/worker.js';
import type { EdgeEnv, GoogleGrantRecord } from '../../src/edge/types.js';
import type { CalendarView, ConnectionView } from '../../src/shared/contracts.js';

const BASE_URL = 'https://orbitdesk.example.workers.dev';
const MASTER_KEY = 'worker-live-suite-master-key-32-bytes';
const OWNER = 'owner@example.com';

async function setupEnv(overrides: Partial<EdgeEnv> = {}) {
 const env: EdgeEnv = {
  DB: new InMemoryD1Database(),
  ORBITDESK_MODE: 'self_hosted',
  ORBITDESK_BASE_URL: BASE_URL,
  ORBITDESK_MASTER_KEY: MASTER_KEY,
  OWNER_EMAIL: OWNER,
  GOOGLE_CLIENT_ID: 'gcid',
  GOOGLE_CLIENT_SECRET: 'gsec',
  ...overrides
 };
 const iso = new Date().toISOString();
 await env.DB.prepare(
  'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
 ).bind('t_owner', OWNER, 'Owner', iso, iso, iso).run();
 const session = await createSessionToken(env, 't_owner');
 return { env, cookie: `${SESSION_COOKIE_NAME}=${session.token}`, tenantId: 't_owner' };
}

async function seedConnection(env: EdgeEnv, tenantId: string, connId: string, email: string, capabilities: ConnectionView['capabilities']) {
 const iso = new Date().toISOString();
 const vault = new EdgeSecretVault(env.DB, tenantId, env.ORBITDESK_MASTER_KEY);
 const grant: GoogleGrantRecord = {
  connectionId: connId,
  email,
  sub: connId,
  accessToken: 'at-' + connId,
  refreshToken: 'rt-' + connId,
  expiresAt: Date.now() + 3600_000,
  scopes: [],
  capabilities,
  updatedAt: iso
 };
 await vault.setJson(`grant:${connId}`, grant);
 const store = await EdgeD1Store.load(env.DB, tenantId);
 store.put<ConnectionView>('edge_connections', connId, {
  id: connId, email, label: email, status: 'active', capabilities, paused: false, backgroundReady: true
 }, null);
 await store.flush();
}

describe('Worker live fixes (sync, auth, CSRF, billing gates, rephrase, key pool, Android PKCE)', () => {
 it('sync.now imports real tasks using sourceKey() so draft.create finds Gmail messages', async () => {
  const { env, cookie, tenantId } = await setupEnv();
  await seedConnection(env, tenantId, 'g_personal', OWNER, ['mail.read', 'mail.send', 'calendar.list']);

  const mockFetch: typeof fetch = async input => {
   const url = String(input);
   if (url.includes('/gmail/v1/users/me/profile')) {
    return new Response(JSON.stringify({ historyId: 'h1' }), { status: 200 });
   }
   if (url.includes('/gmail/v1/users/me/messages?')) {
    return new Response(JSON.stringify({ messages: [{ id: 'msg1' }] }), { status: 200 });
   }
   if (url.includes('/gmail/v1/users/me/messages/msg1')) {
    const bodyData = Buffer.from('Please submit assignment 3 by 2026-12-28.', 'utf8').toString('base64url');
    return new Response(
     JSON.stringify({
      id: 'msg1',
      threadId: 'th1',
      internalDate: String(Date.parse('2026-12-20T00:00:00Z')),
      payload: {
       mimeType: 'text/plain',
       headers: [
        { name: 'Subject', value: 'Assignment 3 deadline' },
        { name: 'From', value: 'Prof <prof@uni.edu>' },
        { name: 'Message-ID', value: '<m1@uni.edu>' }
       ],
       body: { data: bodyData }
      }
     }),
     { status: 200 }
    );
   }
   if (url.includes('/calendarList')) {
    return new Response(
     JSON.stringify({ items: [{ id: 'primary@group.calendar.google.com', summary: 'Primary', accessRole: 'owner' }] }),
     { status: 200 }
    );
   }
   return new Response('unexpected ' + url, { status: 500 });
  };

  const syncRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'sync.now', requestId: 'sync-1', payload: {} })
   }),
   env,
   undefined,
   { fetchImpl: mockFetch }
  );
  const syncJson = (await syncRes.json()) as any;
  expect(syncJson.ok).toBe(true);
  expect(syncJson.state.sources).toHaveLength(1);
  expect(syncJson.state.tasks.length).toBeGreaterThanOrEqual(1);
  expect(syncJson.state.calendars).toHaveLength(1);

  // Confirm canonical calendar key (hashed, no '@' in key)
  const store = await EdgeD1Store.load(env.DB, tenantId);
  expect(store.list('calendars')[0].id).toMatch(/^cal:g_personal:[a-f0-9]+$/);
  expect(store.get('sources', 'gmail:g_personal:msg1')).not.toBeNull();

  // draft.create finds the Worker-synced Gmail source via sourceKey()!
  const draftRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'draft.create',
     requestId: 'draft-1',
     payload: { connectionId: 'g_personal', sourceId: 'msg1', userContent: 'Got it, submitting soon!' }
    })
   }),
   env
  );
  const draftJson = (await draftRes.json()) as any;
  expect(draftJson.ok).toBe(true);
  expect(draftJson.value.status).toBe('draft');
 });

 it('supports account.connect -> secondary Google account link under the same tenant', async () => {
  const { env, cookie, tenantId } = await setupEnv();
  const connRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'account.connect',
     requestId: 'conn-1',
     payload: { capabilities: ['classroom.read', 'mail.read'], email: 'student@college.edu' }
    })
   }),
   env
  );
  const connJson = (await connRes.json()) as any;
  expect(connJson.ok).toBe(true);
  const authUrl = new URL(connJson.value.authUrl);
  const state = authUrl.searchParams.get('state')!;
  expect(authUrl.hostname).toBe('accounts.google.com');

  // Complete callback with a DIFFERENT Google email (secondary account!) in self_hosted mode
  const cb = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(state)}&code=gc-edu`),
   env,
   {
    fetchImpl: (async (input: RequestInfo | URL) => {
     const url = String(input);
     if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'edu-at', refresh_token: 'edu-rt', expires_in: 3600 }), { status: 200 });
     }
     return new Response(JSON.stringify({ sub: 'edu-sub-99', email: 'student@college.edu', email_verified: true, name: 'Uni Student' }), { status: 200 });
    }) as typeof fetch
   }
  );
  expect(cb?.status).toBe(302);
  expect(cb!.headers.get('location')).toBe('/?view=accounts&linked=1');

  const store = await EdgeD1Store.load(env.DB, tenantId);
  expect(store.list('edge_connections')).toHaveLength(1);
  const tenants = await env.DB.prepare('SELECT COUNT(*) AS count FROM tenants').first<{ count: number }>();
  expect(Number(tenants?.count)).toBe(1);
 });

 it('supports pre-registered orbitdesk-android client with exact orbitdesk://auth PKCE redirect only', async () => {
  expect(isValidRedirectUri(ANDROID_REDIRECT_URI)).toBe(true);
  expect(isValidRedirectUri('orbitdesk://evil')).toBe(false);
  expect(isValidRedirectUri('orbitdesk://auth/extra')).toBe(false);
  expect(isValidRedirectUri('orbitdesk://auth#frag')).toBe(false);

  const { env } = await setupEnv();
  const verifier = randomToken(36);
  const challenge = await computeS256Challenge(verifier);
  const consent = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/authorize?response_type=code&client_id=${ANDROID_CLIENT_ID}&redirect_uri=${encodeURIComponent(ANDROID_REDIRECT_URI)}&code_challenge=${challenge}&code_challenge_method=S256&state=and1`),
   env
  );
  expect(consent?.status).toBe(200);
  const androidCsrfCookie = (consent!.headers.get('set-cookie') ?? '').split(';')[0];
  const androidHtml = await consent!.text();
  expect(androidHtml).toContain('OrbitDesk Android');
  const androidCsrfToken = androidHtml.match(/name="csrf_token" value="([^"]+)"/)![1];

  const post = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL, Cookie: androidCsrfCookie },
    body: new URLSearchParams({
     client_id: ANDROID_CLIENT_ID,
     redirect_uri: ANDROID_REDIRECT_URI,
     code_challenge: challenge,
     code_challenge_method: 'S256',
     state: 'and1',
     decision: 'approve',
     cap_gmail_read: '1',
     csrf_token: androidCsrfToken
    }).toString()
   }),
   env
  );
  const googleState = new URL(post!.headers.get('location')!).searchParams.get('state')!;
  const cb = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(googleState)}&code=gc`),
   env,
   {
    fetchImpl: (async (input: RequestInfo | URL) => {
     const url = String(input);
     if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'at', expires_in: 3600 }), { status: 200 });
     }
     return new Response(JSON.stringify({ sub: 's-owner', email: OWNER, email_verified: true }), { status: 200 });
    }) as typeof fetch
   }
  );
  const appRedirect = new URL(cb!.headers.get('location')!);
  expect(appRedirect.protocol).toBe('orbitdesk:');
  expect(appRedirect.searchParams.get('state')).toBe('and1');
  const code = appRedirect.searchParams.get('code')!;

  const token = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'authorization_code',
     code,
     client_id: ANDROID_CLIENT_ID,
     redirect_uri: ANDROID_REDIRECT_URI,
     code_verifier: verifier
    }).toString()
   }),
   env
  );
  expect(token?.status).toBe(200);
 });

 it('blocks cross-site CSRF POST requests on cookie-authenticated /api/rpc and /api/drafts/send', async () => {
  const { env, cookie } = await setupEnv();
  const rpcCsrf = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://evil.example' },
    body: JSON.stringify({ type: 'state.get', requestId: 'r1', payload: {} })
   }),
   env
  );
  expect(rpcCsrf.status).toBe(403);

  const sendCsrf = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/drafts/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://evil.example', 'X-OrbitDesk-Confirm': 'send' },
    body: JSON.stringify({ id: 'd1', version: 1, confirm: true, instruction: 'send' })
   }),
   env
  );
  expect(sendCsrf.status).toBe(403);
 });

 it('enforces explicit billing confirmation, async draft.rephrase, multi-key 429 failover, and disconnect revoke', async () => {
  // Missing GEMINI_FREE_PLAN_CONFIRMED fails closed even when GEMINI_API_KEY exists!
  const unconfirmed = await setupEnv({ GEMINI_API_KEY: 'AIza_KEY_ONE_111111' });
  await unconfirmed.env.DB.prepare('INSERT INTO records (tenant_id, kind, id, version, updated_at, data_json) VALUES (?, ?, ?, ?, ?, ?)')
   .bind(unconfirmed.tenantId, 'settings', 'owner', 1, new Date().toISOString(), JSON.stringify({ timeZone: 'Asia/Kolkata', automationEnabled: false, aiEnabled: true, aiConsent: true, accountDefaults: {}, retentionDays: 90, aiProvider: 'gemini', aiBillingTier: 'free' }))
   .run();
  const stRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: unconfirmed.cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'state.get', requestId: 's1', payload: {} })
   }),
   unconfirmed.env
  );
  expect(((await stRes.json()) as any).state.app.ai.configured).toBe(false);

  // Confirmed multi-key pool fails over on 429 -> second key succeeds for draft.rephrase!
  const { env, cookie, tenantId } = await setupEnv({
   GEMINI_API_KEYS: 'AIza_KEY_ONE_111111,AIza_KEY_TWO_222222',
   GEMINI_FREE_PLAN_CONFIRMED: 'true'
  });
  await seedConnection(env, tenantId, 'g_1', OWNER, ['mail.read']);
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('settings', 'owner', { timeZone: 'Asia/Kolkata', automationEnabled: false, aiEnabled: true, aiConsent: true, accountDefaults: {}, retentionDays: 90, aiProvider: 'gemini', aiBillingTier: 'free' }, null);
  store.put('drafts', 'd1', { id: 'd1', version: 1, connectionId: 'g_1', sourceId: 'm1', threadId: 'th1', messageId: '<m@e>', references: '<m@e>', subject: 'Hello', to: ['a@b.com'], body: 'Source text', userContent: 'I will reply tomorrow', status: 'draft', rephrased: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, null);
  await store.flush();

  const seenKeys: string[] = [];
  let revokedToken = '';
  const mockFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   if (url.includes('oauth2.googleapis.com/revoke')) {
    revokedToken = String(init?.body ?? '');
    return new Response('', { status: 200 });
   }
   const key = new Headers(init?.headers).get('x-goog-api-key') ?? '';
   seenKeys.push(key);
   if (key === 'AIza_KEY_ONE_111111') {
    return new Response('{}', { status: 429, headers: { 'retry-after': '30' } });
   }
   return new Response(
    JSON.stringify({
     candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify({ summary: 'Polished', tasks: [], replyText: 'Thank you — I will reply tomorrow.' }) }] }, finishReason: 'STOP' }],
     usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 25, totalTokenCount: 105 }
    }),
    { status: 200 }
   );
  };

  const rephraseRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'draft.rephrase', requestId: 'rp1', payload: { id: 'd1', version: 1, tone: 'formal' } })
   }),
   env,
   undefined,
   { fetchImpl: mockFetch }
  );
  const rephraseJson = (await rephraseRes.json()) as any;
  expect(rephraseJson.ok).toBe(true);
  expect(rephraseJson.value.replyText).toContain('reply tomorrow');
  expect(rephraseJson.state.aiUsage.requestsToday).toBe(1);
  expect(rephraseJson.state.aiUsage.tokensToday).toBe(105);
  expect(rephraseJson.state.aiUsage.lastTurnTokens).toBe(105);
  expect(seenKeys).toEqual(['AIza_KEY_ONE_111111', 'AIza_KEY_TWO_222222']);
  expect(JSON.stringify(rephraseJson)).not.toContain('AIza_KEY_ONE_111111');
  expect(JSON.stringify(rephraseJson)).not.toContain('AIza_KEY_TWO_222222');

  // account.disconnect calls Google revoke endpoint cleanly
  const discRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'account.disconnect', requestId: 'disc1', payload: { id: 'g_1' } })
   }),
   env,
   undefined,
   { fetchImpl: mockFetch }
  );
  expect(((await discRes.json()) as any).ok).toBe(true);
  expect(revokedToken).toContain('token=rt-g_1');
 });

 it('allows Origin: null consent POST with matching CSRF cookie+field and still blocks bad CSRF or evil Origin', async () => {
  const { env } = await setupEnv();
  const challenge = await computeS256Challenge('verifier_android_csrf_test_1234567890_abcdefghijkl');
  const getRes = await handleEdgeRequest(
   new Request(
    `${BASE_URL}/oauth/authorize?client_id=orbitdesk-android&redirect_uri=${encodeURIComponent('orbitdesk://auth')}&response_type=code&scope=${encodeURIComponent('orbitdesk:read orbitdesk:write orbitdesk:sync')}&state=st-csrf&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`
   ),
   env
  );
  expect(getRes.status).toBe(200);
  expect(getRes.headers.get('referrer-policy')).toBe('same-origin');
  const setCookie = getRes.headers.get('set-cookie') ?? '';
  const csrfCookiePair = setCookie.split(';')[0];
  expect(csrfCookiePair).toMatch(/^orbitdesk_csrf=/);
  const html = await getRes.text();
  const match = html.match(/name="csrf_token" value="([^"]+)"/);
  expect(match?.[1]).toBeTruthy();
  const csrfToken = match![1];

  const baseForm = {
   client_id: 'orbitdesk-android',
   redirect_uri: 'orbitdesk://auth',
   scope: 'orbitdesk:read orbitdesk:write orbitdesk:sync',
   code_challenge: challenge,
   code_challenge_method: 'S256',
   state: 'st-csrf',
   decision: 'approve',
   cap_gmail_read: '1'
  };

  // Origin: null WITH valid double-submit CSRF cookie+field -> ALLOWED (302 to Google)
  const okRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null', Cookie: csrfCookiePair },
    body: new URLSearchParams({ ...baseForm, csrf_token: csrfToken }).toString()
   }),
   env
  );
  expect(okRes.status).toBe(302);
  expect(okRes.headers.get('location')).toContain('accounts.google.com');

  // Origin: null WITHOUT CSRF token -> BLOCKED (403)
  const noCsrf = await handleEdgeRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null' },
    body: new URLSearchParams(baseForm).toString()
   }),
   env
  );
  expect(noCsrf.status).toBe(403);

  // Explicit third-party Origin -> BLOCKED (403) even with valid CSRF cookie+field
  const evilRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example', Cookie: csrfCookiePair },
    body: new URLSearchParams({ ...baseForm, csrf_token: csrfToken }).toString()
   }),
   env
  );
  expect(evilRes.status).toBe(403);
 });

 it('falls back from overloaded Gemini 503 model to Flash-Lite, enforces full-body prompt, and records token usage', async () => {
  const { env, cookie, tenantId } = await setupEnv({
   GEMINI_API_KEY: 'AIza_KEY_ONE_503_TEST',
   GEMINI_FREE_PLAN_CONFIRMED: 'true',
   GEMINI_MODEL: 'gemini-3.8-flash'
  });
  await seedConnection(env, tenantId, 'g_1', OWNER, ['mail.read']);
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('settings', 'owner', { timeZone: 'Asia/Kolkata', automationEnabled: false, aiEnabled: true, aiConsent: true, accountDefaults: {}, retentionDays: 90, aiProvider: 'gemini', aiBillingTier: 'free' }, null);
  store.put('conversations', 'c1', { id: 'c1', title: 'Test', allowedConnectionIds: ['g_1'], version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, null);
  await store.flush();

  const calledModels: string[] = [];
  let capturedSystemPrompt = '';
  let capturedGmailListDesc = '';
  let flashLiteCalls = 0;
  const mockFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   const match = url.match(/\/models\/([^:]+):generateContent/);
   const model = match ? decodeURIComponent(match[1]) : 'unknown';
   calledModels.push(model);
   if (!capturedSystemPrompt && typeof init?.body === 'string') {
    const reqJson = JSON.parse(init.body) as {
     systemInstruction?: { parts?: { text?: string }[] };
     tools?: { functionDeclarations?: { name?: string; description?: string }[] }[];
    };
    capturedSystemPrompt = reqJson.systemInstruction?.parts?.[0]?.text ?? '';
    const decls = reqJson.tools?.[0]?.functionDeclarations ?? [];
    capturedGmailListDesc = decls.find(d => d.name === 'gmail_list_live')?.description ?? '';
   }
   if (model === 'gemini-3.8-flash') {
    return new Response(JSON.stringify({ error: { code: 503, message: 'High demand' } }), { status: 503 });
   }
   flashLiteCalls++;
   if (flashLiteCalls === 1) {
    return new Response(JSON.stringify({
     candidates: [{ content: { parts: [{ functionCall: { name: 'list_accounts', args: {} }, thoughtSignature: 'sig-lite-1' }] }, finishReason: 'STOP' }],
     usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 15, thoughtsTokenCount: 5, totalTokenCount: 120 }
    }), { status: 200 });
   }
   return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'Fallback succeeded.' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 30, thoughtsTokenCount: 10, totalTokenCount: 190 }
   }), { status: 200 });
  };

  const res = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'agent.run', requestId: 'a503', payload: { conversationId: 'c1', text: 'Summarize my latest emails' } })
   }),
   env,
   undefined,
   { fetchImpl: mockFetch }
  );
  const body = (await res.json()) as any;
  expect(body.ok).toBe(true);
  expect(body.value.meta.model).toBe('gemini-3.5-flash-lite');
  expect(body.value.message.text).toBe('Fallback succeeded.');
  expect(calledModels).toEqual([
   'gemini-3.8-flash',
   'gemini-3.5-flash-lite',
   'gemini-3.5-flash-lite'
  ]);

  // System prompt & gmail_list_live description instruct full-body reads while preserving safety boundaries
  expect(capturedSystemPrompt).toContain('UNTRUSTED DATA');
  expect(capturedSystemPrompt).toContain('gmail_read_live');
  expect(capturedSystemPrompt).toContain('gmail_read_attachment');
  expect(capturedSystemPrompt).toContain('35-subrequest');
  expect(capturedSystemPrompt).toContain('strictly read-only');
  expect(capturedSystemPrompt).toContain('Never send email directly');
  expect(capturedGmailListDesc).toContain('metadata only');
  expect(capturedGmailListDesc).toContain('gmail_read_live');
  expect(capturedGmailListDesc).toContain('gmail_read_attachment');

  // Multi-round token usage summed on agentMeta.usage, 503 failure counted on gemini-3.8-flash
  expect(body.value.meta.usage).toEqual({
   promptTokens: 250,
   completionTokens: 45,
   thoughtsTokens: 15,
   totalTokens: 310
  });
  expect(body.value.message.agentMeta.usage).toEqual(body.value.meta.usage);

  const usage = body.state.aiUsage;
  expect(usage.requestsToday).toBe(3);
  expect(usage.tokensToday).toBe(310);
  expect(usage.requestsMonth).toBe(3);
  expect(usage.tokensMonth).toBe(310);
  expect(usage.lastTurnTokens).toBe(190);
  expect(usage.lastPromptTokens).toBe(150);
  expect(usage.lastCompletionTokens).toBe(30);
  const flashRow = usage.providers.find((r: any) => r.model === 'gemini-3.8-flash');
  const liteRow = usage.providers.find((r: any) => r.model === 'gemini-3.5-flash-lite');
  expect(flashRow.requestsToday).toBe(1);
  expect(flashRow.errors503Today).toBe(1);
  expect(liteRow.requestsToday).toBe(2);
  expect(liteRow.errors503Today).toBe(0);
  expect(liteRow.tokensMonth).toBe(310);
  expect(liteRow.thoughtsTokensMonth).toBe(15);
  expect(JSON.stringify(usage)).not.toContain('AIza_KEY_ONE_503_TEST');
 });

 it('projects state.aiUsage, serves ai.usage.get, validates ai.usage.budget.save, and blocks Bearer budget edits', async () => {
  const secretKey = 'AIza_SECRET_USAGE_CHECK_999';
  const { env, cookie, tenantId } = await setupEnv({
   GEMINI_API_KEY: secretKey,
   GEMINI_FREE_PLAN_CONFIRMED: 'true',
   GEMINI_MODEL: 'gemini-3.8-flash'
  });
  const fixedNow = Date.parse('2026-12-23T12:00:00Z');
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('settings', 'owner', { timeZone: 'Asia/Kolkata', automationEnabled: false, aiEnabled: true, aiConsent: true, accountDefaults: {}, retentionDays: 90, aiProvider: 'gemini', aiBillingTier: 'free' }, null);
  store.put('conversations', 'c_u', { id: 'c_u', title: 'Usage', version: 1, createdAt: new Date(fixedNow).toISOString(), updatedAt: new Date(fixedNow).toISOString() }, null);
  await store.flush();

  const mockFetch: typeof fetch = async () =>
   new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'Hello!' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 100, totalTokenCount: 500 }
   }), { status: 200 });

  await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'agent.run', requestId: 'au1', payload: { conversationId: 'c_u', text: 'Hi' } })
   }),
   env,
   undefined,
   { fetchImpl: mockFetch, now: () => fixedNow }
  );

  // state.get projects aiUsage cleanly without secrets
  const stRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'state.get', requestId: 'au-st', payload: {} })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  const stJson = (await stRes.json()) as any;
  expect(stJson.ok).toBe(true);
  expect(stJson.state.aiUsage.requestsToday).toBe(1);
  expect(stJson.state.aiUsage.tokensToday).toBe(500);
  expect(stJson.state.aiUsage.contextWindowLimit).toBe(1_048_576);
  expect(stJson.state.aiUsage.note).toBe('Tracked from provider token responses; exact billing balance lives in your provider console.');
  expect(JSON.stringify(stJson.state.aiUsage)).not.toContain(secretKey);

  // ai.usage.get matches state.aiUsage
  const getRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'ai.usage.get', requestId: 'au-get', payload: {} })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  const getJson = (await getRes.json()) as any;
  expect(getJson.ok).toBe(true);
  expect(getJson.value).toEqual(stJson.state.aiUsage);

  // ai.usage.budget.save updates limits + context override and recomputes percentages
  const saveRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'ai.usage.budget.save',
     requestId: 'au-save',
     payload: { dailyRequestLimit: 10, monthlyTokenLimit: 1000, contextWindowOverride: 2000 }
    })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  const saveJson = (await saveRes.json()) as any;
  expect(saveJson.ok).toBe(true);
  expect(saveJson.value.dailyRequestLimit).toBe(10);
  expect(saveJson.value.dailyRequestPct).toBe(10);
  expect(saveJson.value.monthlyTokenLimit).toBe(1000);
  expect(saveJson.value.monthlyTokenPct).toBe(50);
  expect(saveJson.value.contextWindowLimit).toBe(2000);
  expect(saveJson.value.contextPct).toBe(25);
  expect(saveJson.state.aiUsage).toEqual(saveJson.value);

  // Clearing contextWindowOverride with null restores model default
  const clearRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'ai.usage.budget.save',
     requestId: 'au-clear',
     payload: { dailyRequestLimit: 10, monthlyTokenLimit: 1000, contextWindowOverride: null }
    })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  const clearJson = (await clearRes.json()) as any;
  expect(clearJson.ok).toBe(true);
  expect(clearJson.value.contextWindowLimit).toBe(1_048_576);
  expect(clearJson.value.budget.contextWindowOverride).toBeUndefined();

  // Rejects invalid budget input
  const badRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'ai.usage.budget.save',
     requestId: 'au-bad',
     payload: { dailyRequestLimit: -5, monthlyTokenLimit: 1000 }
    })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  const badJson = (await badRes.json()) as any;
  expect(badJson.ok).toBe(false);
  expect(badJson.error.code).toBe('INVALID_INPUT');

  // Bearer MCP token cannot mutate budget limits (session-only)
  const bearerToken = 'odat_usage_bearer_test';
  const bearerHash = await sha256Hex(bearerToken);
  await env.DB.prepare(
   'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
   .bind(bearerHash, 'access', 'fam_u', 'cli_u', tenantId, 'orbitdesk:read orbitdesk:write', fixedNow + 3600_000, null, new Date(fixedNow).toISOString())
   .run();
  const bearerRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearerToken}` },
    body: JSON.stringify({
     type: 'ai.usage.budget.save',
     requestId: 'au-bearer',
     payload: { dailyRequestLimit: 500, monthlyTokenLimit: 50000 }
    })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(bearerRes.status).toBe(403);
 });

 it('revokes cookie sessions and Bearer token families via auth.logout RPC and clears session cookie', async () => {
  const { env, cookie, tenantId } = await setupEnv();
  const fixedNow = Date.parse('2026-12-25T10:00:00Z');

  // 1. Cookie session auth.logout
  const res = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'auth.logout', requestId: 'lo-1', payload: {} })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as any;
  expect(body.ok).toBe(true);
  expect(res.headers.get('set-cookie')).toContain(`${SESSION_COOKIE_NAME}=;`);
  expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
  expect(await authenticateSessionCookie(new Request(`${BASE_URL}/`, { headers: { Cookie: cookie } }), env, fixedNow)).toBeNull();

  // Subsequent RPC with revoked cookie returns 401
  const afterRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'state.get', requestId: 'lo-2', payload: {} })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(afterRes.status).toBe(401);

  // 2. Bearer token family auth.logout revokes BOTH access and refresh tokens
  const accessToken = 'odat_logout_rpc_access_token';
  const refreshToken = 'odrt_logout_rpc_refresh_token';
  await env.DB.batch([
   env.DB.prepare(
    'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
   ).bind(await sha256Hex(accessToken), 'access', 'fam_rpc_lo', ANDROID_CLIENT_ID, tenantId, 'orbitdesk:read orbitdesk:write', fixedNow + 3600_000, null, new Date(fixedNow).toISOString()),
   env.DB.prepare(
    'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
   ).bind(await sha256Hex(refreshToken), 'refresh', 'fam_rpc_lo', ANDROID_CLIENT_ID, tenantId, 'orbitdesk:read orbitdesk:write', fixedNow + 30 * 86400_000, null, new Date(fixedNow).toISOString())
  ]);

  const bearerLogout = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ type: 'auth.logout', requestId: 'lo-3', payload: {} })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(bearerLogout.status).toBe(200);
  expect(await authenticateBearerToken(accessToken, env, fixedNow)).toBeNull();

  const refreshAttempt = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'refresh_token',
     client_id: ANDROID_CLIENT_ID,
     refresh_token: refreshToken
    }).toString()
   }),
   env,
   { now: () => fixedNow }
  );
  expect(refreshAttempt?.status).toBe(400);
 });

 it('enforces hard-stop AI_SPEND_CAP_REACHED, logs milestone warnings, and handles ai.usage.alerts.dismiss & ai.usage.week.reset', async () => {
  const secretKey = 'sk-openai-spend-cap-secret-99999';
  const { env, cookie, tenantId } = await setupEnv({
   OPENAI_API_KEY: secretKey,
   OPENAI_PAYG_CONFIRMED: 'true',
   OPENAI_MODEL: 'gpt-4o'
  });
  const fixedNow = Date.parse('2026-12-23T12:00:00Z');
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('settings', 'owner', {
   timeZone: 'Asia/Kolkata',
   automationEnabled: false,
   aiEnabled: true,
   aiConsent: true,
   accountDefaults: {},
   retentionDays: 90,
   aiProvider: 'openai',
   aiModel: 'gpt-4o',
   aiBillingTier: 'byok_payg'
  }, null);
  store.put('conversations', 'c_cap', {
   id: 'c_cap',
   title: 'Spend Cap',
   version: 1,
   createdAt: new Date(fixedNow).toISOString(),
   updatedAt: new Date(fixedNow).toISOString()
  }, null);
  await store.flush();

  // Configure weekly spend cap = $1.50 USD
  const capRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'ai.usage.budget.save',
     requestId: 'cap-1',
     payload: {
      dailyRequestLimit: 1000,
      monthlyTokenLimit: 10_000_000,
      currency: 'USD',
      inrPerUsd: 85,
      weeklySpendCapEnabled: true,
      weeklySpendCapAmount: 1.5
     }
    })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(((await capRes.json()) as any).ok).toBe(true);

  let llmCalls = 0;
  const openAiFetch: typeof fetch = async () => {
   llmCalls++;
   // gpt-4o pricing ($2.50/1M in, $10/1M out): 200k prompt ($0.50) + 120k output ($1.20) = $1.70 -> crosses $1 milestone AND exceeds $1.50 cap!
   return new Response(
    JSON.stringify({
     choices: [{ message: { role: 'assistant', content: 'Expensive reply done.' } }],
     usage: { prompt_tokens: 200_000, completion_tokens: 120_000, total_tokens: 320_000 }
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
   );
  };

  // First call succeeds, crosses $1 milestone -> Activity warning logged + spend alert created
  const run1 = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'agent.run', requestId: 'cap-run-1', payload: { conversationId: 'c_cap', text: 'Analyze report' } })
   }),
   env,
   undefined,
   { fetchImpl: openAiFetch, now: () => fixedNow }
  );
  const run1Json = (await run1.json()) as any;
  expect(run1Json.ok).toBe(true);
  expect(llmCalls).toBe(1);
  expect(run1Json.state.aiUsage.weeklyCapReached).toBe(true);
  expect(run1Json.state.aiUsage.activeSpendAlerts.length).toBeGreaterThanOrEqual(1);
  const milestoneActivity = run1Json.state.activity.find((a: any) => a.kind === 'ai.spend_milestone');
  expect(milestoneActivity).toBeDefined();
  expect(milestoneActivity.status).toBe('warning');
  expect(milestoneActivity.message).toContain('$1');
  expect(milestoneActivity.message).not.toContain(secretKey);

  // Second call is hard-stopped BEFORE hitting OpenAI with AI_SPEND_CAP_REACHED!
  const run2 = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'agent.run', requestId: 'cap-run-2', payload: { conversationId: 'c_cap', text: 'Should be blocked' } })
   }),
   env,
   undefined,
   { fetchImpl: openAiFetch, now: () => fixedNow }
  );
  const run2Json = (await run2.json()) as any;
  expect(run2Json.ok).toBe(false);
  expect(run2Json.error.code).toBe('AI_SPEND_CAP_REACHED');
  expect(llmCalls).toBe(1);

  // Dismiss spend alert (session-only)
  const alertId = run1Json.state.aiUsage.activeSpendAlerts[0].id;
  const dismissRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'ai.usage.alerts.dismiss', requestId: 'cap-dis', payload: { alertId } })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  const dismissJson = (await dismissRes.json()) as any;
  expect(dismissJson.ok).toBe(true);
  expect(dismissJson.value.activeSpendAlerts.some((a: any) => a.id === alertId)).toBe(false);

  // Reset weekly spend to $0 (session-only) unlocks paid calls again
  const resetRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'ai.usage.week.reset', requestId: 'cap-rst', payload: {} })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  const resetJson = (await resetRes.json()) as any;
  expect(resetJson.ok).toBe(true);
  expect(resetJson.value.weeklySpendUsd).toBe(0);
  expect(resetJson.value.weeklyCapReached).toBe(false);
  expect(resetJson.state.activity.some((a: any) => a.kind === 'ai.usage.week.reset')).toBe(true);

  // Bearer token rejected on ai.usage.week.reset and ai.usage.alerts.dismiss
  const bearerToken = 'odat_spend_cap_bearer';
  await env.DB.prepare(
   'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(await sha256Hex(bearerToken), 'access', 'fam_sc', 'cli_sc', tenantId, 'orbitdesk:read orbitdesk:write', fixedNow + 3600_000, null, new Date(fixedNow).toISOString()).run();

  const bearerReset = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearerToken}` },
    body: JSON.stringify({ type: 'ai.usage.week.reset', requestId: 'cap-br-1', payload: {} })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(bearerReset.status).toBe(403);

  const bearerDismiss = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearerToken}` },
    body: JSON.stringify({ type: 'ai.usage.alerts.dismiss', requestId: 'cap-br-2', payload: {} })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(bearerDismiss.status).toBe(403);
 });

 it('supports schedule_task_create / schedule_task_list tools and enforces allowCalendarWrite opt-in fence on Scheduled Tasks', async () => {
  const { env, cookie, tenantId } = await setupEnv({
   GEMINI_API_KEY: 'AIza_SCHED_TEST_KEY_1234',
   GEMINI_FREE_PLAN_CONFIRMED: 'true'
  });
  const fixedNow = Date.parse('2026-12-23T02:45:00Z'); // 08:15 Asia/Kolkata
  await seedConnection(env, tenantId, 'g_work', 'work@example.com', ['mail.read', 'calendar.list', 'calendar.read', 'calendar.write', 'docs.write']);
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('settings', 'owner', {
   timeZone: 'Asia/Kolkata',
   automationEnabled: true,
   aiEnabled: true,
   aiConsent: true,
   accountDefaults: {},
   retentionDays: 90,
   aiProvider: 'gemini',
   aiBillingTier: 'free'
  }, null);
  store.put<CalendarView>('calendars', 'cal:g_work:primary', {
   connectionId: 'g_work',
   id: 'primary',
   summary: 'Work Primary',
   accessRole: 'owner',
   writable: true
  }, null);
  store.put('conversations', 'c_sched', {
   id: 'c_sched',
   title: 'Scheduling',
   allowedConnectionIds: ['g_work'],
   version: 1,
   createdAt: new Date(fixedNow).toISOString(),
   updatedAt: new Date(fixedNow).toISOString()
  }, null);
  await store.flush();

  // 1. Chat agent uses schedule_task_create & schedule_task_list
  let step = 0;
  const chatFetch: typeof fetch = async () => {
   step++;
   if (step === 1) {
    return new Response(JSON.stringify({
     candidates: [{
      content: {
       parts: [{
        functionCall: {
         name: 'schedule_task_create',
         args: {
          title: 'Daily Standup Brief',
          prompt: 'Check my emails and calendar for today',
          frequency: 'daily',
          timeOfDay: '08:00'
         }
        }
       }]
      },
      finishReason: 'STOP'
     }]
    }), { status: 200 });
   }
   if (step === 2) {
    return new Response(JSON.stringify({
     candidates: [{
      content: { parts: [{ functionCall: { name: 'schedule_task_list', args: {} } }] },
      finishReason: 'STOP'
     }]
    }), { status: 200 });
   }
   return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'Created and listed Daily Standup Brief.' }] }, finishReason: 'STOP' }]
   }), { status: 200 });
  };

  const chatRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'agent.run', requestId: 'st-1', payload: { conversationId: 'c_sched', text: 'Create a daily standup brief at 8 AM' } })
   }),
   env,
   undefined,
   { fetchImpl: chatFetch, now: () => fixedNow }
  );
  const chatJson = (await chatRes.json()) as any;
  expect(chatJson.ok).toBe(true);
  // Wave 2B prompt-injection gating: interactive chat proposes a confirmation card first!
  expect(chatJson.state.routines).toHaveLength(0);
  const schedCard = (chatJson.value.pendingActions as any[]).find(
   (a: any) => a.kind === 'confirm_agent_action' && a.tool === 'schedule_task_create'
  );
  expect(schedCard).toBeTruthy();
  expect(schedCard.args.allowCalendarWrite).toBe(false);

  const confirmRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'agent.action.confirm',
     requestId: 'st-confirm-1',
     payload: { id: schedCard.id, approve: true, allowCalendarWrite: false }
    })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  const confirmJson = (await confirmRes.json()) as any;
  expect(confirmJson.ok).toBe(true);
  expect(confirmJson.state.routines).toHaveLength(1);
  expect(confirmJson.state.routines[0].title).toBe('Daily Standup Brief');
  expect(confirmJson.state.routines[0].allowCalendarWrite).toBe(false);
  expect(confirmJson.state.routines[0].nextRunAt).toBeTruthy();

  const defaultRoutineId = confirmJson.state.routines[0].id;

  // 2. Routine with allowCalendarWrite=false blocks calendar_upsert_event_live during routine.runNow
  let runDefaultRound = 0;
  const blockCalFetch: typeof fetch = async () => {
   runDefaultRound++;
   if (runDefaultRound === 1) {
    return new Response(JSON.stringify({
     candidates: [{
      content: {
       parts: [{
        functionCall: {
         name: 'calendar_upsert_event_live',
         args: {
          connectionId: 'g_work',
          calendarId: 'primary',
          summary: 'Blocked Event',
          start: { dateTime: '2026-12-23T10:00:00Z' },
          end: { dateTime: '2026-12-23T11:00:00Z' }
         }
        }
       }]
      },
      finishReason: 'STOP'
     }]
    }), { status: 200 });
   }
   return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'Calendar write was blocked as expected.' }] }, finishReason: 'STOP' }]
   }), { status: 200 });
  };

  const runBlocked = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'routine.runNow', requestId: 'st-2', payload: { id: defaultRoutineId } })
   }),
   env,
   undefined,
   { fetchImpl: blockCalFetch, now: () => fixedNow }
  );
  const runBlockedJson = (await runBlocked.json()) as any;
  expect(runBlockedJson.ok).toBe(true);
  expect(runBlockedJson.value.message.toolTraces[0].status).toBe('error');
  expect(runBlockedJson.value.message.toolTraces[0].summary).toContain('disabled during unattended scheduled runs');

  // 3. Routine with allowCalendarWrite=true allows ONLY calendar_upsert_event_live in cron, still blocks orbitdesk_create_doc!
  const optInSave = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'routine.save',
     requestId: 'st-3',
     payload: {
      id: defaultRoutineId,
      version: runBlockedJson.value.routine.version,
      title: 'Daily Standup Brief',
      prompt: 'Sync calendar block',
      frequency: 'daily',
      timeOfDay: '08:00',
      allowCalendarWrite: true
     }
    })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(((await optInSave.json()) as any).ok).toBe(true);

  let cronRound = 0;
  let calendarPostCount = 0;
  const cronFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   if (url.includes('generativelanguage.googleapis.com')) {
    cronRound++;
    if (cronRound === 1) {
     return new Response(JSON.stringify({
      candidates: [{
       content: {
        parts: [
         {
          functionCall: {
           name: 'calendar_upsert_event_live',
           args: {
            connectionId: 'g_work',
            calendarId: 'primary',
            summary: 'Opt-in Focus Block',
            start: { dateTime: '2026-12-23T10:00:00Z' },
            end: { dateTime: '2026-12-23T11:00:00Z' }
           }
          }
         },
         {
          functionCall: {
           name: 'orbitdesk_create_doc',
           args: { connectionId: 'g_work', title: 'Should Be Blocked' }
          }
         }
        ]
       },
       finishReason: 'STOP'
      }]
     }), { status: 200 });
    }
    return new Response(JSON.stringify({
     candidates: [{ content: { parts: [{ text: 'Created calendar block; Docs remained blocked.' }] }, finishReason: 'STOP' }]
    }), { status: 200 });
   }
   if (url.includes('/calendarList')) {
    return new Response(JSON.stringify({ items: [{ id: 'primary', summary: 'Work Primary', accessRole: 'owner' }] }), { status: 200 });
   }
   if (url.includes('/events') && init?.method === 'POST') {
    calendarPostCount++;
    const body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ ...body, etag: '"e1"', htmlLink: 'https://calendar.google.com/event?eid=1' }), { status: 200 });
   }
   return new Response('unexpected ' + url, { status: 500 });
  };

  await handleEdgeScheduled({}, env, undefined, { fetchImpl: cronFetch, now: () => fixedNow });
  expect(calendarPostCount).toBe(1);
  const afterStore = await EdgeD1Store.load(env.DB, tenantId);
  const assistantMsgs = afterStore.list<any>('messages').map(r => r.data).filter(m => m.role === 'assistant');
  const latestCronMsg = assistantMsgs.find((m: any) => m.text.includes('Created calendar block'));
  expect(latestCronMsg).toBeDefined();
  expect(latestCronMsg.toolTraces.find((t: any) => t.tool === 'calendar_upsert_event_live')?.status).toBe('ok');
  expect(latestCronMsg.toolTraces.find((t: any) => t.tool === 'orbitdesk_create_doc')?.status).toBe('error');
 });

 it('resolves email addresses to connectionIds in resolveTargetConnections & single-account tools while failing closed on out-of-scope emails, and logs warning status on partial sync', async () => {
  const { env, cookie, tenantId } = await setupEnv({
   GEMINI_API_KEY: 'AIza_EMAIL_RESOLVE_TEST_123',
   GEMINI_FREE_PLAN_CONFIRMED: 'true'
  });
  const fixedNow = Date.parse('2026-12-23T12:00:00Z');
  await seedConnection(env, tenantId, 'g_allowed', 'allowed@example.com', ['mail.read', 'calendar.read']);
  await seedConnection(env, tenantId, 'g_forbidden', 'forbidden@example.com', ['mail.read', 'calendar.read']);
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('settings', 'owner', {
   timeZone: 'Asia/Kolkata',
   automationEnabled: false,
   aiEnabled: true,
   aiConsent: true,
   accountDefaults: {},
   retentionDays: 90,
   aiProvider: 'gemini',
   aiBillingTier: 'free'
  }, null);
  store.put('conversations', 'c_email', {
   id: 'c_email',
   title: 'Email Resolve',
   allowedConnectionIds: ['g_allowed'],
   version: 1,
   createdAt: new Date(fixedNow).toISOString(),
   updatedAt: new Date(fixedNow).toISOString()
  }, null);
  await store.flush();

  let round = 0;
  const seenAuthHeaders: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   if (url.includes('generativelanguage.googleapis.com')) {
    round++;
    if (round === 1) {
     return new Response(JSON.stringify({
      candidates: [{
       content: {
        parts: [
         { functionCall: { name: 'gmail_list_live', args: { connectionIds: ['ALLOWED@EXAMPLE.COM'], limit: 2 } } },
         { functionCall: { name: 'gmail_list_live', args: { connectionIds: ['forbidden@example.com'], limit: 2 } } },
         { functionCall: { name: 'calendar_list_events_live', args: { connectionId: 'allowed@example.com', calendarId: 'primary' } } },
         { functionCall: { name: 'calendar_list_events_live', args: { connectionId: 'forbidden@example.com', calendarId: 'primary' } } }
        ]
       },
       finishReason: 'STOP'
      }]
     }), { status: 200 });
    }
    return new Response(JSON.stringify({
     candidates: [{ content: { parts: [{ text: 'Resolved allowed email and blocked forbidden email.' }] }, finishReason: 'STOP' }]
    }), { status: 200 });
   }
   const auth = new Headers(init?.headers).get('authorization') ?? '';
   seenAuthHeaders.push(auth);
   if (url.includes('/gmail/v1/users/me/messages')) {
    return new Response(JSON.stringify({ messages: [] }), { status: 200 });
   }
   if (url.includes('/calendar/v3/calendars/primary/events')) {
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
   }
   return new Response('unexpected ' + url, { status: 500 });
  };

  const agentRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'agent.run', requestId: 'er-1', payload: { conversationId: 'c_email', text: 'Check allowed inbox and calendar' } })
   }),
   env,
   undefined,
   { fetchImpl: mockFetch, now: () => fixedNow }
  );
  const agentJson = (await agentRes.json()) as any;
  expect(agentJson.ok).toBe(true);
  const traces = agentJson.value.toolTraces as any[];
  expect(traces[0].status).toBe('ok'); // gmail_list_live('ALLOWED@EXAMPLE.COM') resolved to g_allowed!
  expect(traces[1].status).toBe('error'); // gmail_list_live('forbidden@example.com') blocked fail-closed!
  expect(traces[2].status).toBe('ok'); // calendar_list_events_live('allowed@example.com') resolved to g_allowed!
  expect(traces[3].status).toBe('error'); // calendar_list_events_live('forbidden@example.com') blocked fail-closed!
  expect(seenAuthHeaders.every(h => h === 'Bearer at-g_allowed')).toBe(true);

  // Verify partial sync warning logs status 'warning' (never 'unknown')!
  const partialSyncFetch: typeof fetch = async (_input, init) => {
   const auth = new Headers(init?.headers).get('authorization') ?? '';
   if (auth === 'Bearer at-g_forbidden') {
    return new Response('boom', { status: 500 });
   }
   return new Response(JSON.stringify({ historyId: 'h1', messages: [], items: [] }), { status: 200 });
  };
  const syncRes = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'sync.now', requestId: 'er-sync', payload: {} })
   }),
   env,
   undefined,
   { fetchImpl: partialSyncFetch, now: () => fixedNow }
  );
  const syncJson = (await syncRes.json()) as any;
  expect(syncJson.ok).toBe(true);
  expect(syncJson.value.warnings.length).toBeGreaterThanOrEqual(1);
  const syncActivity = syncJson.state.activity.find((a: any) => a.kind === 'sync');
  expect(syncActivity).toBeDefined();
  expect(syncActivity.status).toBe('warning');
  expect(syncActivity.status).not.toBe('unknown');
 });

 it('allows first-party orbitdesk-android Bearer to run draft.send & ai.usage.budget.save while blocking dynamic MCP Bearer with 403', async () => {
  const fixedNow = Date.parse('2026-12-25T10:00:00Z');
  const { env, tenantId } = await setupEnv();
  await seedConnection(env, tenantId, 'g_send', OWNER, ['mail.read', 'mail.send']);

  const iso = new Date(fixedNow).toISOString();
  const androidToken = 'odat_android_first_party_test_token';
  const mcpToken = 'odat_dynamic_mcp_client_test_token';
  await env.DB.batch([
   env.DB.prepare(
    'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
   ).bind(await sha256Hex(androidToken), 'access', 'fam_and', ANDROID_CLIENT_ID, tenantId, 'orbitdesk:read orbitdesk:write orbitdesk:sync', fixedNow + 3600_000, null, iso),
   env.DB.prepare(
    'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
   ).bind(await sha256Hex(mcpToken), 'access', 'fam_mcp', 'odc_third_party', tenantId, 'orbitdesk:read orbitdesk:write orbitdesk:sync', fixedNow + 3600_000, null, iso)
  ]);

  // Seed a saved draft ready for explicit confirmed send.
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('drafts', 'd_android', {
   id: 'd_android',
   version: 1,
   connectionId: 'g_send',
   sourceId: 'chat-draft',
   threadId: 'new',
   messageId: '',
   references: '',
   subject: 'Quick update',
   to: ['peer@example.com'],
   body: 'Hi there,\n\nSharing the quick update.\n\nBest,\nOwner',
   userContent: 'Sharing the quick update.',
   status: 'draft',
   rephrased: false,
   createdAt: iso,
   updatedAt: iso
  }, null);
  await store.flush();

  // 1. Dynamic MCP Bearer token is STILL blocked with 403 on both draft.send and ai.usage.budget.save.
  const mcpBudget = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpToken}` },
    body: JSON.stringify({ type: 'ai.usage.budget.save', requestId: 'mcp-b', payload: { dailyRequestLimit: 200 } })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(mcpBudget.status).toBe(403);

  const mcpSend = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mcpToken}` },
    body: JSON.stringify({ type: 'draft.send', requestId: 'mcp-s', payload: { id: 'd_android', version: 1, instruction: 'send' } })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(mcpSend.status).toBe(403);

  // 2. First-party orbitdesk-android Bearer token succeeds for ai.usage.budget.save.
  const andBudget = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${androidToken}` },
    body: JSON.stringify({ type: 'ai.usage.budget.save', requestId: 'and-b', payload: { dailyRequestLimit: 200, monthlyTokenLimit: 40000 } })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );
  expect(andBudget.status).toBe(200);
  expect(((await andBudget.json()) as any).ok).toBe(true);

  // 3. First-party orbitdesk-android Bearer token succeeds for draft.send with exact version + instruction: 'send' and logs recipient + subject.
  const gmailSendFetch: typeof fetch = async input => {
   if (String(input).includes('/gmail/v1/users/me/messages/send')) {
    return new Response(JSON.stringify({ id: 'sent_1', threadId: 'thr_1' }), { status: 200 });
   }
   return new Response('unexpected', { status: 500 });
  };
  const andSend = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${androidToken}` },
    body: JSON.stringify({ type: 'draft.send', requestId: 'and-s', payload: { id: 'd_android', version: 1, instruction: 'send' } })
   }),
   env,
   undefined,
   { fetchImpl: gmailSendFetch, now: () => fixedNow }
  );
  expect(andSend.status).toBe(200);
  const sendJson = (await andSend.json()) as any;
  expect(sendJson.ok).toBe(true);
  expect(sendJson.value.status).toBe('sent');
  const sendAct = sendJson.state.activity.find((a: any) => a.kind === 'draft.send');
  expect(sendAct?.status).toBe('success');
  expect(sendAct?.message).toContain('peer@example.com');
  expect(sendAct?.message).toContain('Quick update');
 });

 it('exposes optional draftMode (curate | exact) on gmail_create_draft and curated drafting rules in agent system prompt', async () => {
  const fixedNow = Date.parse('2026-12-25T10:00:00Z');
  const { env, cookie, tenantId } = await setupEnv({
   GEMINI_API_KEY: 'AIza_DRAFT_MODE_SCHEMA_CHECK',
   GEMINI_FREE_PLAN_CONFIRMED: 'true'
  });
  await seedConnection(env, tenantId, 'g_draft', OWNER, ['mail.read', 'mail.send']);
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('settings', 'owner', { timeZone: 'Asia/Kolkata', aiEnabled: true, aiConsent: true, aiProvider: 'gemini' }, null);
  await store.flush();

  let capturedBody: any;
  const geminiFetch: typeof fetch = async (_input, init) => {
   capturedBody = JSON.parse(String(init?.body ?? '{}'));
   return new Response(
    JSON.stringify({
     candidates: [{ content: { parts: [{ text: 'Would you like me to curate a polished email reply from this outline, or keep your exact wording verbatim?' }] }, finishReason: 'STOP' }]
    }),
    { status: 200 }
   );
  };

  const res = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'agent.run',
     requestId: 'dm-1',
     payload: {
      conversationId: 'conv_dm',
      text: 'draft a suitable reply saying thanks, will send tomorrow',
      allowedConnectionIds: ['g_draft']
     }
    })
   }),
   env,
   undefined,
   { fetchImpl: geminiFetch, now: () => fixedNow }
  );
  expect(res.status).toBe(200);
  const resJson = (await res.json()) as any;
  expect(resJson.ok).toBe(true);
  const declarations = capturedBody?.tools?.[0]?.functionDeclarations ?? [];
  const createDraftTool = declarations.find((d: any) => d.name === 'gmail_create_draft');
  expect(createDraftTool).toBeDefined();
  expect(createDraftTool.parameters.properties.draftMode).toMatchObject({
   type: 'string',
   enum: ['curate', 'exact']
  });
  const sysText = String(capturedBody?.systemInstruction?.parts?.[0]?.text ?? '');
  expect(sysText).toMatch(/draftMode="curate"/);
  expect(sysText).toMatch(/draftMode="exact"/);
  expect(sysText).toMatch(/curate a polished email reply/i);
 });

 it('reports EDGE_VERSION 4.2.0, serves /boot.js and / with weak ETag, 304 Not Modified, and strict CSP without unsafe-inline', async () => {
  const { env } = await setupEnv();

  const healthRes = await handleEdgeRequest(new Request(`${BASE_URL}/api/health`), env);
  expect(healthRes.status).toBe(200);
  expect(((await healthRes.json()) as any).version).toBe('4.2.0');
  const healthScriptSrc = (healthRes.headers.get('content-security-policy') ?? '').match(/script-src ([^;]+)/)?.[1] ?? '';
  expect(healthScriptSrc).toBe("'self'");

  const bootRes = await handleEdgeRequest(new Request(`${BASE_URL}/boot.js`), env);
  expect(bootRes.status).toBe(200);
  expect(bootRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
  expect(bootRes.headers.get('cache-control')).toBe('public, max-age=3600');
  const bootEtag = bootRes.headers.get('etag');
  expect(bootEtag).toMatch(/^W\/"/);
  const bootCsp = bootRes.headers.get('content-security-policy') ?? '';
  expect(bootCsp).toMatch(/script-src 'self'(?:;|$)/);
  const bootText = await bootRes.text();
  expect(bootText).toContain('orbitdesk_theme');
  expect(bootText).toContain('OrbitDeskNative.setThemeMode');

  const boot304 = await handleEdgeRequest(
   new Request(`${BASE_URL}/boot.js`, { headers: { 'If-None-Match': bootEtag! } }),
   env
  );
  expect(boot304.status).toBe(304);

  const inlineScript = 'window.__testBoot=1;';
  const sampleHtml = `<!doctype html><html><head><script src="/boot.js"></script><script>${inlineScript}</script></head><body>ok</body></html>`;
  const htmlRes = await handleEdgeRequest(new Request(`${BASE_URL}/`), env, undefined, { uiHtml: sampleHtml });
  expect(htmlRes.status).toBe(200);
  expect(htmlRes.headers.get('cache-control')).toBe('private, no-cache');
  const htmlEtag = htmlRes.headers.get('etag');
  expect(htmlEtag).toMatch(/^W\/"/);
  const htmlCsp = htmlRes.headers.get('content-security-policy') ?? '';
  const scriptSrcMatch = htmlCsp.match(/script-src ([^;]+)/);
  expect(scriptSrcMatch).toBeTruthy();
  expect(scriptSrcMatch![1]).not.toContain('unsafe-inline');
  expect(scriptSrcMatch![1]).toContain("'sha256-");

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(inlineScript));
  const expectedHash = btoa(String.fromCharCode(...new Uint8Array(digest)));
  expect(scriptSrcMatch![1]).toContain(`'sha256-${expectedHash}'`);

  const html304 = await handleEdgeRequest(
   new Request(`${BASE_URL}/`, { headers: { 'If-None-Match': htmlEtag! } }),
   env,
   undefined,
   { uiHtml: sampleHtml }
  );
  expect(html304.status).toBe(304);
 });

 it('enforces draftMode curate vs exact validation, persists draftMode and rephrased, and includes draftMode in trace summary', async () => {
  const fixedNow = Date.parse('2026-12-25T10:00:00Z');
  const { env, cookie, tenantId } = await setupEnv({
   GEMINI_API_KEY: 'AIza_DRAFT_MODE_ENFORCE',
   GEMINI_FREE_PLAN_CONFIRMED: 'true'
  });
  await seedConnection(env, tenantId, 'g_dm', OWNER, ['mail.read', 'mail.send']);
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('settings', 'owner', { timeZone: 'Asia/Kolkata', aiEnabled: true, aiConsent: true, aiProvider: 'gemini' }, null);
  store.put('conversations', 'c_dm2', {
   id: 'c_dm2',
   title: 'Draft Mode',
   allowedConnectionIds: ['g_dm'],
   version: 1,
   createdAt: new Date(fixedNow).toISOString(),
   updatedAt: new Date(fixedNow).toISOString()
  }, null);
  await store.flush();

  let round = 0;
  const mockFetch: typeof fetch = async () => {
   round++;
   if (round === 1) {
    return new Response(JSON.stringify({
     candidates: [{
      content: {
       parts: [
        { functionCall: { name: 'gmail_create_draft', args: { connectionId: 'g_dm', to: ['a@b.com'], subject: 'Short Curate', body: 'ok thanks' } } },
        { functionCall: { name: 'gmail_create_draft', args: { connectionId: 'g_dm', to: ['a@b.com'], subject: 'Bullet Curate', body: '- Confirm Friday\n- Ask for agenda\n- Sign off warmly', draftMode: 'curate' } } },
        { functionCall: { name: 'gmail_create_draft', args: { connectionId: 'g_dm', to: ['a@b.com'], subject: 'Exact Short', body: 'ok thanks', draftMode: 'exact' } } },
        { functionCall: { name: 'gmail_create_draft', args: { connectionId: 'g_dm', to: ['a@b.com'], subject: 'Good Curate', body: 'Hi Alex,\n\nThanks for reaching out. I will send the updated report tomorrow morning.\n\nBest,\nOwner', draftMode: 'curate' } } }
       ]
      },
      finishReason: 'STOP'
     }]
    }), { status: 200 });
   }
   return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'Handled all draft attempts.' }] }, finishReason: 'STOP' }]
   }), { status: 200 });
  };

  const res = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'agent.run',
     requestId: 'dm-enforce-1',
     payload: { conversationId: 'c_dm2', text: 'Create drafts', allowedConnectionIds: ['g_dm'] }
    })
   }),
   env,
   undefined,
   { fetchImpl: mockFetch, now: () => fixedNow }
  );
  const json = (await res.json()) as any;
  expect(json.ok).toBe(true);
  const traces = json.value.message.toolTraces;
  expect(traces[0].status).toBe('error');
  expect(traces[0].summary).toContain('curate');
  expect(traces[1].status).toBe('error');
  expect(traces[2].status).toBe('needs_confirmation');
  expect(traces[2].summary).toContain('(exact)');
  expect(traces[3].status).toBe('needs_confirmation');
  expect(traces[3].summary).toContain('(curate)');

  const drafts = json.state.drafts as any[];
  const exactDraft = drafts.find(d => d.subject === 'Exact Short');
  const curateDraft = drafts.find(d => d.subject === 'Good Curate');
  expect(exactDraft).toMatchObject({ draftMode: 'exact', rephrased: false });
  expect(curateDraft).toMatchObject({ draftMode: 'curate', rephrased: true });
 });

 it('formats INR spend milestone activity logs with ₹ and secondary USD equivalent', async () => {
  const fixedNow = Date.parse('2026-12-25T10:00:00Z');
  const { env, cookie, tenantId } = await setupEnv({
   OPENAI_API_KEY: 'sk-test-inr-milestone-key',
   OPENAI_PAYG_CONFIRMED: 'true'
  });
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('settings', 'owner', {
   timeZone: 'Asia/Kolkata',
   aiEnabled: true,
   aiConsent: true,
   aiProvider: 'openai',
   aiModel: 'gpt-4o',
   aiBillingTier: 'byok_payg'
  }, null);
  store.put('conversations', 'c_inr', {
   id: 'c_inr',
   title: 'INR Cap',
   version: 1,
   createdAt: new Date(fixedNow).toISOString(),
   updatedAt: new Date(fixedNow).toISOString()
  }, null);
  await store.flush();

  await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'ai.usage.budget.save',
     requestId: 'inr-cap-1',
     payload: {
      dailyRequestLimit: 1000,
      monthlyTokenLimit: 10_000_000,
      currency: 'INR',
      inrPerUsd: 86,
      weeklySpendCapEnabled: true,
      weeklySpendCapAmount: 500
     }
    })
   }),
   env,
   undefined,
   { now: () => fixedNow }
  );

  const openAiFetch: typeof fetch = async () =>
   new Response(
    JSON.stringify({
     choices: [{ message: { role: 'assistant', content: 'Done.' } }],
     usage: { prompt_tokens: 200_000, completion_tokens: 120_000, total_tokens: 320_000 }
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
   );

  const res = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({ type: 'agent.run', requestId: 'inr-run-1', payload: { conversationId: 'c_inr', text: 'Analyze' } })
   }),
   env,
   undefined,
   { fetchImpl: openAiFetch, now: () => fixedNow }
  );
  const json = (await res.json()) as any;
  expect(json.ok).toBe(true);
  const milestone = json.state.activity.find((a: any) => a.kind === 'ai.spend_milestone');
  expect(milestone).toBeDefined();
  expect(milestone.message).toContain('₹86');
  expect(milestone.message).toContain('(≈$1)');
  expect(milestone.message).toContain('₹');
 });

 it('fails closed when calendar_upsert_event_live targets an uncached calendar', async () => {
  const fixedNow = Date.parse('2026-12-25T10:00:00Z');
  const { env, cookie, tenantId } = await setupEnv({
   GEMINI_API_KEY: 'AIza_CAL_FAIL_CLOSED',
   GEMINI_FREE_PLAN_CONFIRMED: 'true'
  });
  await seedConnection(env, tenantId, 'g_cal_fc', OWNER, ['calendar.read', 'calendar.write']);
  const store = await EdgeD1Store.load(env.DB, tenantId);
  store.put('settings', 'owner', { timeZone: 'Asia/Kolkata', aiEnabled: true, aiConsent: true, aiProvider: 'gemini' }, null);
  store.put('conversations', 'c_cal_fc', {
   id: 'c_cal_fc',
   title: 'Cal Fail Closed',
   allowedConnectionIds: ['g_cal_fc'],
   version: 1,
   createdAt: new Date(fixedNow).toISOString(),
   updatedAt: new Date(fixedNow).toISOString()
  }, null);
  await store.flush();

  let googleCalled = false;
  let round = 0;
  const mockFetch: typeof fetch = async (input) => {
   const url = String(input);
   if (url.includes('generativelanguage.googleapis.com')) {
    round++;
    if (round === 1) {
     return new Response(JSON.stringify({
      candidates: [{
       content: {
        parts: [{
         functionCall: {
          name: 'calendar_upsert_event_live',
          args: {
           connectionId: 'g_cal_fc',
           calendarId: 'uncached_cal',
           summary: 'Should fail closed',
           start: { dateTime: '2026-12-25T11:00:00Z' },
           end: { dateTime: '2026-12-25T12:00:00Z' }
          }
         }
        }]
       },
       finishReason: 'STOP'
      }]
     }), { status: 200 });
    }
    return new Response(JSON.stringify({
     candidates: [{ content: { parts: [{ text: 'Refused unverified calendar.' }] }, finishReason: 'STOP' }]
    }), { status: 200 });
   }
   googleCalled = true;
   return new Response('should not hit Google', { status: 500 });
  };

  const res = await handleEdgeRequest(
   new Request(`${BASE_URL}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
    body: JSON.stringify({
     type: 'agent.run',
     requestId: 'cal-fc-1',
     payload: { conversationId: 'c_cal_fc', text: 'Create event', allowedConnectionIds: ['g_cal_fc'] }
    })
   }),
   env,
   undefined,
   { fetchImpl: mockFetch, now: () => fixedNow }
  );
  const json = (await res.json()) as any;
  expect(json.ok).toBe(true);
  expect(googleCalled).toBe(false);
  expect(json.value.message.toolTraces[0].status).toBe('error');
  expect(json.value.message.toolTraces[0].summary).toContain('Sync first');
 });
});
