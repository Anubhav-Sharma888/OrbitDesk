import { describe, expect, it } from 'vitest';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { EdgeD1Store, EdgeSecretVault, randomToken, sha256Hex } from '../../src/edge/d1-store.js';
import {
 ANDROID_CLIENT_ID,
 ANDROID_REDIRECT_URI,
 SESSION_COOKIE_NAME,
 computeS256Challenge,
 createSessionToken,
 handleOAuthRequest,
 isValidRedirectUri
} from '../../src/edge/oauth21.js';
import { handleEdgeRequest } from '../../src/edge/worker.js';
import type { EdgeEnv, GoogleGrantRecord } from '../../src/edge/types.js';
import type { ConnectionView } from '../../src/shared/contracts.js';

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
});
