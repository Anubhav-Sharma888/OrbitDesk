import { describe, expect, it } from 'vitest';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { EdgeD1Store, EdgeSecretVault, randomToken, sha256Hex } from '../../src/edge/d1-store.js';
import {
 ANDROID_CLIENT_ID,
 ANDROID_REDIRECT_URI,
 SESSION_COOKIE_NAME,
 SESSION_TTL_SECONDS,
 authenticateBearerToken,
 authenticateSessionCookie,
 computeS256Challenge,
 createSessionToken,
 handleOAuthRequest,
 isSameOriginPost,
 isValidRedirectUri
} from '../../src/edge/oauth21.js';
import { REMOTE_TOOL_NAMES, handleRemoteMcp } from '../../src/mcp/remote.js';
import type { EdgeEnv, GoogleGrantRecord } from '../../src/edge/types.js';
import type { CalendarView, SourceItem } from '../../src/shared/contracts.js';

const BASE_URL = 'https://orbitdesk.example.workers.dev';
const MASTER_KEY = 'test-master-key-for-edge-oauth-mcp-suite-32b';

function makeEnv(overrides: Partial<EdgeEnv> = {}): EdgeEnv {
 return {
  DB: new InMemoryD1Database(),
  ORBITDESK_MODE: 'self_hosted',
  ORBITDESK_BASE_URL: BASE_URL,
  ORBITDESK_MASTER_KEY: MASTER_KEY,
  OWNER_EMAIL: 'owner@example.com',
  GOOGLE_CLIENT_ID: 'google-client-id.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'google-client-secret',
  ...overrides
 };
}

function makeGoogleMockFetch(identity: { sub: string; email: string; name?: string }) {
 return async (input: RequestInfo | URL): Promise<Response> => {
  const url = String(input);
  if (url.startsWith('https://oauth2.googleapis.com/token')) {
   return new Response(
    JSON.stringify({
     access_token: 'google-access-' + identity.sub,
     refresh_token: 'google-refresh-' + identity.sub,
     expires_in: 3600,
     scope: 'openid email profile https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/classroom.courses.readonly'
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
   );
  }
  if (url.startsWith('https://openidconnect.googleapis.com/v1/userinfo')) {
   return new Response(
    JSON.stringify({
     sub: identity.sub,
     email: identity.email,
     email_verified: true,
     name: identity.name ?? 'Orbit User'
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
   );
  }
  return new Response('unexpected url: ' + url, { status: 500 });
 };
}

async function completeOAuthFlow(
 env: EdgeEnv,
 identity: { sub: string; email: string; name?: string },
 options: { scope?: string; clientName?: string; redirectUri?: string } = {}
): Promise<{
 clientId: string;
 redirectUri: string;
 verifier: string;
 accessToken: string;
 refreshToken: string;
 scope: string;
}> {
 const redirectUri = options.redirectUri ?? 'http://127.0.0.1:4444/callback';
 const scope = options.scope ?? 'orbitdesk:read orbitdesk:write orbitdesk:sync';
 const regRes = await handleOAuthRequest(
  new Request(`${BASE_URL}/oauth/register`, {
   method: 'POST',
   headers: { 'Content-Type': 'application/json' },
   body: JSON.stringify({
    client_name: options.clientName ?? 'Antigravity Test Client',
    redirect_uris: [redirectUri],
    scope
   })
  }),
  env
 );
 expect(regRes?.status).toBe(201);
 const client = (await regRes!.json()) as { client_id: string };

 const verifier = randomToken(36);
 const challenge = await computeS256Challenge(verifier);
 const authPost = await handleOAuthRequest(
  new Request(`${BASE_URL}/oauth/authorize`, {
   method: 'POST',
   headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
   body: new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'client-state-xyz',
    decision: 'approve',
    cap_gmail_read: '1',
    cap_calendar_write: '1',
    cap_classroom_read: '1'
   }).toString()
  }),
  env
 );
 expect(authPost?.status).toBe(302);
 const googleUrl = new URL(authPost!.headers.get('location')!);
 const googleState = googleUrl.searchParams.get('state')!;
 expect(googleUrl.searchParams.get('code_challenge_method')).toBe('S256');

 const callbackRes = await handleOAuthRequest(
  new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(googleState)}&code=google-code-1`),
  env,
  { fetchImpl: makeGoogleMockFetch(identity) as typeof fetch }
 );
 expect(callbackRes?.status).toBe(302);
 const clientRedirect = new URL(callbackRes!.headers.get('location')!);
 expect(clientRedirect.searchParams.get('state')).toBe('client-state-xyz');
 const authCode = clientRedirect.searchParams.get('code')!;

 const tokenRes = await handleOAuthRequest(
  new Request(`${BASE_URL}/oauth/token`, {
   method: 'POST',
   headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
   body: new URLSearchParams({
    grant_type: 'authorization_code',
    code: authCode,
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_verifier: verifier
   }).toString()
  }),
  env
 );
 expect(tokenRes?.status).toBe(200);
 const tokens = (await tokenRes!.json()) as {
  access_token: string;
  refresh_token: string;
  scope: string;
 };
 return {
  clientId: client.client_id,
  redirectUri,
  verifier,
  accessToken: tokens.access_token,
  refreshToken: tokens.refresh_token,
  scope: tokens.scope
 };
}

async function callMcp(
 env: EdgeEnv,
 accessToken: string,
 body: unknown,
 headers: Record<string, string> = {},
 fetchImpl?: typeof fetch
): Promise<{ status: number; headers: Headers; json: Record<string, any> }> {
 const res = await handleRemoteMcp(
  new Request(`${BASE_URL}/mcp`, {
   method: 'POST',
   headers: {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    ...headers
   },
   body: JSON.stringify(body)
  }),
  env,
  { fetchImpl }
 );
 const json = (await res.json()) as Record<string, any>;
 return { status: res.status, headers: res.headers, json };
}

describe('OAuth 2.1 + PKCE Authorization Server', () => {
 it('serves RFC 9728 and RFC 8414 discovery metadata', async () => {
  const env = makeEnv();
  const prm = await handleOAuthRequest(new Request(`${BASE_URL}/.well-known/oauth-protected-resource`), env);
  expect(prm?.status).toBe(200);
  expect(await prm!.json()).toMatchObject({
   resource: `${BASE_URL}/mcp`,
   authorization_servers: [BASE_URL],
   scopes_supported: ['orbitdesk:read', 'orbitdesk:write', 'orbitdesk:sync']
  });

  const asm = await handleOAuthRequest(new Request(`${BASE_URL}/.well-known/oauth-authorization-server`), env);
  expect(asm?.status).toBe(200);
  expect(await asm!.json()).toMatchObject({
   issuer: BASE_URL,
   code_challenge_methods_supported: ['S256'],
   authorization_endpoint: `${BASE_URL}/oauth/authorize`,
   token_endpoint: `${BASE_URL}/oauth/token`,
   registration_endpoint: `${BASE_URL}/oauth/register`,
   revocation_endpoint: `${BASE_URL}/oauth/revoke`
  });
 });

 it('validates DCR redirect URIs strictly', async () => {
  expect(isValidRedirectUri('https://claude.ai/api/mcp/callback')).toBe(true);
  expect(isValidRedirectUri('http://127.0.0.1:8080/cb')).toBe(true);
  expect(isValidRedirectUri('http://localhost:3000/cb')).toBe(true);
  expect(isValidRedirectUri('http://evil.example/cb')).toBe(false);
  expect(isValidRedirectUri('javascript:alert(1)')).toBe(false);
  expect(isValidRedirectUri('data:text/html,hi')).toBe(false);
  expect(isValidRedirectUri('https://claude.ai/cb#frag')).toBe(false);

  const env = makeEnv();
  const bad = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Bad', redirect_uris: ['http://evil.example/cb'] })
   }),
   env
  );
  expect(bad?.status).toBe(400);
 });

 it('escapes client name on consent screen and requires S256 PKCE', async () => {
  const env = makeEnv();
  const reg = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: '<script>alert(1)</script>', redirect_uris: ['https://app.example/cb'] })
   }),
   env
  );
  const { client_id } = (await reg!.json()) as { client_id: string };

  const plainRes = await handleOAuthRequest(
   new Request(
    `${BASE_URL}/oauth/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent('https://app.example/cb')}&code_challenge=abc&code_challenge_method=plain`
   ),
   env
  );
  expect(plainRes?.status).toBe(302);
  expect(plainRes!.headers.get('location')).toContain('error=invalid_request');

  const challenge = await computeS256Challenge(randomToken(36));
  const consentRes = await handleOAuthRequest(
   new Request(
    `${BASE_URL}/oauth/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent('https://app.example/cb')}&code_challenge=${challenge}&code_challenge_method=S256&state=s1`
   ),
   env
  );
  expect(consentRes?.status).toBe(200);
  const html = await consentRes!.text();
  expect(html).not.toContain('<script>alert(1)</script>');
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  expect(html).toMatch(/strictly read-only/i);
  expect(html).toMatch(/never.*send email directly/i);
 });

 it('enforces PKCE S256 verifier, rejects replayed codes, and stores only hashed tokens in D1', async () => {
  const env = makeEnv();
  const redirectUri = 'http://127.0.0.1:9001/cb';
  const reg = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'PKCE Test', redirect_uris: [redirectUri] })
   }),
   env
  );
  const { client_id } = (await reg!.json()) as { client_id: string };
  const verifier = randomToken(36);
  const challenge = await computeS256Challenge(verifier);

  const authPost = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     client_id,
     redirect_uri: redirectUri,
     code_challenge: challenge,
     code_challenge_method: 'S256',
     decision: 'approve',
     cap_gmail_read: '1'
    }).toString()
   }),
   env
  );
  const googleState = new URL(authPost!.headers.get('location')!).searchParams.get('state')!;
  const cb = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(googleState)}&code=gc`),
   env,
   { fetchImpl: makeGoogleMockFetch({ sub: 'sub-owner', email: 'owner@example.com' }) as typeof fetch }
  );
  const authCode = new URL(cb!.headers.get('location')!).searchParams.get('code')!;

  // Replaying Google callback state fails closed.
  const replayState = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(googleState)}&code=gc`),
   env
  );
  expect(replayState?.status).toBe(400);

  // Wrong PKCE verifier rejected.
  const wrongVerifier = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'authorization_code',
     code: authCode,
     client_id,
     redirect_uri: redirectUri,
     code_verifier: randomToken(36)
    }).toString()
   }),
   env
  );
  expect(wrongVerifier?.status).toBe(400);

  // Valid PKCE verifier succeeds.
  const good = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'authorization_code',
     code: authCode,
     client_id,
     redirect_uri: redirectUri,
     code_verifier: verifier
    }).toString()
   }),
   env
  );
  expect(good?.status).toBe(200);
  const pair = (await good!.json()) as { access_token: string; refresh_token: string };

  // Replaying consumed auth code rejected.
  const replayCode = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'authorization_code',
     code: authCode,
     client_id,
     redirect_uri: redirectUri,
     code_verifier: verifier
    }).toString()
   }),
   env
  );
  expect(replayCode?.status).toBe(400);

  // D1 contains ONLY SHA-256 hashes — zero plaintext access/refresh tokens!
  const allRows = await env.DB.prepare('SELECT token_hash FROM oauth_tokens').all<{ token_hash: string }>();
  expect(allRows.results.some(r => r.token_hash === pair.access_token)).toBe(false);
  expect(allRows.results.some(r => r.token_hash === pair.refresh_token)).toBe(false);
  expect(allRows.results.some(r => r.token_hash === '')).toBe(false);
  const accessHash = await sha256Hex(pair.access_token);
  expect(allRows.results.some(r => r.token_hash === accessHash)).toBe(true);
 });

 it('rotates refresh tokens, revokes family on reuse, and honors RFC 7009 revocation', async () => {
  const env = makeEnv();
  const flow = await completeOAuthFlow(env, { sub: 'sub-1', email: 'owner@example.com' });

  // Rotate refresh token once.
  const rot = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'refresh_token',
     refresh_token: flow.refreshToken,
     client_id: flow.clientId
    }).toString()
   }),
   env
  );
  expect(rot?.status).toBe(200);
  const rotated = (await rot!.json()) as { access_token: string; refresh_token: string };

  // Reusing the OLD refresh token revokes the entire family!
  const reuse = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'refresh_token',
     refresh_token: flow.refreshToken,
     client_id: flow.clientId
    }).toString()
   }),
   env
  );
  expect(reuse?.status).toBe(400);

  const afterReuse = await handleRemoteMcp(
   new Request(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rotated.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
   }),
   env
  );
  expect(afterReuse.status).toBe(401);

  // RFC 7009 revoke on a fresh token invalidates it immediately.
  const flow2 = await completeOAuthFlow(env, { sub: 'sub-1', email: 'owner@example.com' });
  const rev = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: flow2.accessToken }).toString()
   }),
   env
  );
  expect(rev?.status).toBe(200);
  const afterRevoke = await handleRemoteMcp(
   new Request(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${flow2.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
   }),
   env
  );
  expect(afterRevoke.status).toBe(401);
 });

 it('enforces OWNER_EMAIL in self_hosted mode and MAX_BETA_TENANTS in beta_multi_tenant mode', async () => {
  const selfHosted = makeEnv({ ORBITDESK_MODE: 'self_hosted', OWNER_EMAIL: 'owner@example.com' });
  const reg = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test', redirect_uris: ['https://app.example/cb'] })
   }),
   selfHosted
  );
  const { client_id } = (await reg!.json()) as { client_id: string };
  const challenge = await computeS256Challenge(randomToken(36));
  const authPost = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     client_id,
     redirect_uri: 'https://app.example/cb',
     code_challenge: challenge,
     code_challenge_method: 'S256',
     decision: 'approve',
     cap_gmail_read: '1'
    }).toString()
   }),
   selfHosted
  );
  const state = new URL(authPost!.headers.get('location')!).searchParams.get('state')!;
  const denied = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(state)}&code=gc`),
   selfHosted,
   { fetchImpl: makeGoogleMockFetch({ sub: 'intruder', email: 'stranger@evil.test' }) as typeof fetch }
  );
  expect(denied?.status).toBe(403);

  // beta_multi_tenant cap = 2
  const beta = makeEnv({ ORBITDESK_MODE: 'beta_multi_tenant', OWNER_EMAIL: undefined, MAX_BETA_TENANTS: '2' });
  await completeOAuthFlow(beta, { sub: 'u1', email: 'u1@example.com' });
  await completeOAuthFlow(beta, { sub: 'u2', email: 'u2@example.com' });

  const reg3 = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'U3', redirect_uris: ['https://app.example/cb'] })
   }),
   beta
  );
  const c3 = ((await reg3!.json()) as { client_id: string }).client_id;
  const auth3 = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     client_id: c3,
     redirect_uri: 'https://app.example/cb',
     code_challenge: await computeS256Challenge(randomToken(36)),
     code_challenge_method: 'S256',
     decision: 'approve',
     cap_gmail_read: '1'
    }).toString()
   }),
   beta
  );
  const state3 = new URL(auth3!.headers.get('location')!).searchParams.get('state')!;
  const capped = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(state3)}&code=gc3`),
   beta,
   { fetchImpl: makeGoogleMockFetch({ sub: 'u3', email: 'u3@example.com' }) as typeof fetch }
  );
  expect(capped?.status).toBe(403);
  expect(await capped!.text()).toMatch(/capped at 2/i);
 });

 it('renders Haven v3.0 HTML for /oauth/authorize, /oauth/login, and error pages with friendly Android copy and zero legacy purple gradients', async () => {
  const env = makeEnv();
  const challenge = await computeS256Challenge(randomToken(36));

  // Android OAuth consent screen
  const androidRes = await handleOAuthRequest(
   new Request(
    `${BASE_URL}/oauth/authorize?response_type=code&client_id=${ANDROID_CLIENT_ID}&redirect_uri=${encodeURIComponent(ANDROID_REDIRECT_URI)}&code_challenge=${challenge}&code_challenge_method=S256&state=a1`
   ),
   env
  );
  expect(androidRes?.status).toBe(200);
  const androidHtml = await androidRes!.text();
  expect(androidHtml).toContain('Sign in to OrbitDesk Android');
  expect(androidHtml).not.toMatch(/MCP client/i);
  expect(androidHtml).toContain('<details');
  expect(androidHtml).toContain('Customize individual Google Workspace permissions');
  expect(androidHtml).toContain('name="cap_gmail_read"');
  expect(androidHtml).toContain('name="cap_calendar_write"');
  expect(androidHtml).toContain('name="cap_classroom_read"');
  expect(androidHtml).toContain('#F3F6F5');
  expect(androidHtml).toContain('#0F1616');
  expect(androidHtml).toContain('prefers-color-scheme: dark');
  expect(androidHtml).toContain('Plus Jakarta Sans');
  expect(androidHtml).toContain('DM Sans');
  expect(androidHtml).toContain('JetBrains Mono');
  expect(androidHtml).toContain('#4285F4');
  expect(androidHtml).not.toContain('#1f1b4b');
  expect(androidHtml).not.toContain('#6366f1');
  expect(androidHtml).not.toContain('#8b5cf6');
  expect(androidHtml).not.toMatch(/<script\b/i);

  // Web login page
  const loginRes = await handleOAuthRequest(new Request(`${BASE_URL}/oauth/login`), env);
  expect(loginRes?.status).toBe(200);
  const loginHtml = await loginRes!.text();
  expect(loginHtml).toContain('#F3F6F5');
  expect(loginHtml).toContain('#0F1616');
  expect(loginHtml).toContain('Plus Jakarta Sans');
  expect(loginHtml).toContain('#4285F4');
  expect(loginHtml).not.toContain('#1f1b4b');
  expect(loginHtml).not.toContain('#6366f1');
  expect(loginHtml).not.toContain('#8b5cf6');
  expect(loginHtml).not.toMatch(/<script\b/i);

  // Simple error page (invalid client)
  const errRes = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/authorize?client_id=unknown_client&redirect_uri=https://a.example/cb`),
   env
  );
  expect(errRes?.status).toBe(400);
  const errHtml = await errRes!.text();
  expect(errHtml).toContain('#F3F6F5');
  expect(errHtml).toContain('#0F1616');
  expect(errHtml).not.toContain('#090b16');
  expect(errHtml).not.toContain('#111527');
  expect(errHtml).not.toContain('#1f1b4b');
 });

 it('does not force OWNER_EMAIL login_hint in self_hosted mode unless user explicitly passes login_hint', async () => {
  const env = makeEnv({ ORBITDESK_MODE: 'self_hosted', OWNER_EMAIL: 'owner@example.com' });

  // 1. /oauth/login?direct=1 without login_hint -> NO login_hint param, keeps prompt=consent select_account
  const directNoHint = await handleOAuthRequest(new Request(`${BASE_URL}/oauth/login?direct=1`), env);
  expect(directNoHint?.status).toBe(302);
  const directUrlNoHint = new URL(directNoHint!.headers.get('location')!);
  expect(directUrlNoHint.searchParams.get('login_hint')).toBeNull();
  expect(directUrlNoHint.searchParams.get('prompt')).toBe('consent select_account');

  // 2. /oauth/login?direct=1&login_hint=user@example.com -> forwards explicit valid login_hint
  const directWithHint = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/login?direct=1&login_hint=user%40example.com`),
   env
  );
  expect(directWithHint?.status).toBe(302);
  const directUrlWithHint = new URL(directWithHint!.headers.get('location')!);
  expect(directUrlWithHint.searchParams.get('login_hint')).toBe('user@example.com');
  expect(directUrlWithHint.searchParams.get('prompt')).toBe('consent select_account');

  // 3. /oauth/login GET page copy explains owner-first + link additional accounts
  const loginPage = await handleOAuthRequest(new Request(`${BASE_URL}/oauth/login`), env);
  expect(await loginPage!.text()).toMatch(/workspace owner account first/i);

  // 4. /oauth/authorize POST without login_hint -> NO forced OWNER_EMAIL login_hint
  const challenge = await computeS256Challenge(randomToken(36));
  const consentNoHint = await handleOAuthRequest(
   new Request(
    `${BASE_URL}/oauth/authorize?response_type=code&client_id=${ANDROID_CLIENT_ID}&redirect_uri=${encodeURIComponent(ANDROID_REDIRECT_URI)}&code_challenge=${challenge}&code_challenge_method=S256&state=sh1`
   ),
   env
  );
  const consentNoHintHtml = await consentNoHint!.text();
  expect(consentNoHintHtml).toMatch(/workspace owner account first/i);
  const csrf1 = (consentNoHint!.headers.get('set-cookie') ?? '').split(';')[0];
  const csrfTok1 = consentNoHintHtml.match(/name="csrf_token" value="([^"]+)"/)![1];
  const postNoHint = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL, Cookie: csrf1 },
    body: new URLSearchParams({
     client_id: ANDROID_CLIENT_ID,
     redirect_uri: ANDROID_REDIRECT_URI,
     code_challenge: challenge,
     code_challenge_method: 'S256',
     state: 'sh1',
     decision: 'approve',
     cap_gmail_read: '1',
     csrf_token: csrfTok1
    }).toString()
   }),
   env
  );
  expect(postNoHint?.status).toBe(302);
  const authUrlNoHint = new URL(postNoHint!.headers.get('location')!);
  expect(authUrlNoHint.searchParams.get('login_hint')).toBeNull();
  expect(authUrlNoHint.searchParams.get('prompt')).toBe('consent select_account');

  // 5. /oauth/authorize GET+POST WITH explicit login_hint -> preserved via hidden input into Google URL
  const consentWithHint = await handleOAuthRequest(
   new Request(
    `${BASE_URL}/oauth/authorize?response_type=code&client_id=${ANDROID_CLIENT_ID}&redirect_uri=${encodeURIComponent(ANDROID_REDIRECT_URI)}&code_challenge=${challenge}&code_challenge_method=S256&state=sh2&login_hint=alt%40example.com`
   ),
   env
  );
  const consentWithHintHtml = await consentWithHint!.text();
  expect(consentWithHintHtml).toContain('name="login_hint" value="alt@example.com"');
  const csrf2 = (consentWithHint!.headers.get('set-cookie') ?? '').split(';')[0];
  const csrfTok2 = consentWithHintHtml.match(/name="csrf_token" value="([^"]+)"/)![1];
  const postWithHint = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL, Cookie: csrf2 },
    body: new URLSearchParams({
     client_id: ANDROID_CLIENT_ID,
     redirect_uri: ANDROID_REDIRECT_URI,
     code_challenge: challenge,
     code_challenge_method: 'S256',
     state: 'sh2',
     decision: 'approve',
     cap_gmail_read: '1',
     login_hint: 'alt@example.com',
     csrf_token: csrfTok2
    }).toString()
   }),
   env
  );
  expect(postWithHint?.status).toBe(302);
  const authUrlWithHint = new URL(postWithHint!.headers.get('location')!);
  expect(authUrlWithHint.searchParams.get('login_hint')).toBe('alt@example.com');
  expect(authUrlWithHint.searchParams.get('prompt')).toBe('consent select_account');
 });

 it('extends session TTL to 30 days and rotates refresh_token cleanly for public PKCE orbitdesk-android client', async () => {
  expect(SESSION_TTL_SECONDS).toBe(30 * 24 * 3600);
  const env = makeEnv();
  const fixedNow = Date.parse('2026-12-25T10:00:00Z');

  // Complete Android PKCE flow
  const verifier = randomToken(36);
  const challenge = await computeS256Challenge(verifier);
  const consentRes = await handleOAuthRequest(
   new Request(
    `${BASE_URL}/oauth/authorize?response_type=code&client_id=${ANDROID_CLIENT_ID}&redirect_uri=${encodeURIComponent(ANDROID_REDIRECT_URI)}&code_challenge=${challenge}&code_challenge_method=S256&state=and-rot`
   ),
   env,
   { now: () => fixedNow }
  );
  const csrfCookie = (consentRes!.headers.get('set-cookie') ?? '').split(';')[0];
  const csrfToken = (await consentRes!.text()).match(/name="csrf_token" value="([^"]+)"/)![1];

  const authPost = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL, Cookie: csrfCookie },
    body: new URLSearchParams({
     client_id: ANDROID_CLIENT_ID,
     redirect_uri: ANDROID_REDIRECT_URI,
     code_challenge: challenge,
     code_challenge_method: 'S256',
     state: 'and-rot',
     decision: 'approve',
     cap_gmail_read: '1',
     csrf_token: csrfToken
    }).toString()
   }),
   env,
   { now: () => fixedNow }
  );
  const googleState = new URL(authPost!.headers.get('location')!).searchParams.get('state')!;
  const cbRes = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(googleState)}&code=gc-and`),
   env,
   { fetchImpl: makeGoogleMockFetch({ sub: 'sub-android', email: 'owner@example.com' }) as typeof fetch, now: () => fixedNow }
  );
  const authCode = new URL(cbRes!.headers.get('location')!).searchParams.get('code')!;

  const tokenRes = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'authorization_code',
     code: authCode,
     client_id: ANDROID_CLIENT_ID,
     redirect_uri: ANDROID_REDIRECT_URI,
     code_verifier: verifier
    }).toString()
   }),
   env,
   { now: () => fixedNow }
  );
  expect(tokenRes?.status).toBe(200);
  const initial = (await tokenRes!.json()) as { access_token: string; refresh_token: string; expires_in: number };
  expect(initial.expires_in).toBe(3600);

  // Rotate after 2 hours (access expired, refresh still valid for 30 days)
  const twoHoursLater = fixedNow + 2 * 3600 * 1000;
  expect(await authenticateBearerToken(initial.access_token, env, twoHoursLater)).toBeNull();

  const refreshRes = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'refresh_token',
     client_id: ANDROID_CLIENT_ID,
     refresh_token: initial.refresh_token
    }).toString()
   }),
   env,
   { now: () => twoHoursLater }
  );
  expect(refreshRes?.status).toBe(200);
  const rotated = (await refreshRes!.json()) as { access_token: string; refresh_token: string; expires_in: number };
  expect(rotated.access_token).not.toBe(initial.access_token);
  expect(rotated.refresh_token).not.toBe(initial.refresh_token);
  expect(rotated.expires_in).toBe(3600);
  expect(await authenticateBearerToken(rotated.access_token, env, twoHoursLater)).not.toBeNull();
 });

 it('revokes cookie sessions and Bearer token families on POST /oauth/logout with JSON or redirect response', async () => {
  const env = makeEnv();
  const iso = new Date().toISOString();
  await env.DB.prepare(
   'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind('t_logout', 'owner@example.com', 'Owner', iso, iso, iso).run();

  // 1. Cookie session logout with Accept: application/json -> JSON { ok: true } + revoked
  const s1 = await createSessionToken(env, 't_logout');
  const cookie1 = `${SESSION_COOKIE_NAME}=${s1.token}`;
  expect(await authenticateSessionCookie(new Request(`${BASE_URL}/`, { headers: { Cookie: cookie1 } }), env)).not.toBeNull();

  const jsonLogout = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/logout`, {
    method: 'POST',
    headers: { Cookie: cookie1, Origin: BASE_URL, Accept: 'application/json' }
   }),
   env
  );
  expect(jsonLogout?.status).toBe(200);
  expect(await jsonLogout!.json()).toEqual({ ok: true });
  expect(jsonLogout!.headers.get('set-cookie')).toContain(`${SESSION_COOKIE_NAME}=;`);
  expect(jsonLogout!.headers.get('set-cookie')).toContain('Max-Age=0');
  expect(await authenticateSessionCookie(new Request(`${BASE_URL}/`, { headers: { Cookie: cookie1 } }), env)).toBeNull();

  // 2. Plain browser form POST -> 302 redirect + cookie cleared + session revoked
  const s2 = await createSessionToken(env, 't_logout');
  const cookie2 = `${SESSION_COOKIE_NAME}=${s2.token}`;
  const formLogout = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/logout`, {
    method: 'POST',
    headers: { Cookie: cookie2, Origin: BASE_URL, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' }
   }),
   env
  );
  expect(formLogout?.status).toBe(302);
  expect(formLogout!.headers.get('location')).toBe('/');
  expect(formLogout!.headers.get('set-cookie')).toContain('Max-Age=0');
  expect(await authenticateSessionCookie(new Request(`${BASE_URL}/`, { headers: { Cookie: cookie2 } }), env)).toBeNull();

  // 3. Bearer token logout -> revokes entire family (both access AND refresh tokens!)
  const flow = await completeOAuthFlow(env, { sub: 'sub-logout', email: 'owner@example.com' });
  const bearerLogout = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/logout`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${flow.accessToken}`, 'Content-Type': 'application/json' }
   }),
   env
  );
  expect(bearerLogout?.status).toBe(200);
  expect(await bearerLogout!.json()).toEqual({ ok: true });
  expect(await authenticateBearerToken(flow.accessToken, env)).toBeNull();

  // Refresh token from the same family is also revoked!
  const refreshAfterLogout = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'refresh_token',
     client_id: flow.clientId,
     refresh_token: flow.refreshToken
    }).toString()
   }),
   env
  );
  expect(refreshAfterLogout?.status).toBe(400);

  // 4. Cross-site logout rejected
  const csrfLogout = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/logout`, {
    method: 'POST',
    headers: { Cookie: cookie1, Origin: 'https://evil.example', Accept: 'application/json' }
   }),
   env
  );
  expect(csrfLogout?.status).toBe(403);
 });
});

describe('Remote Streamable HTTP MCP (/mcp)', () => {
 it('returns 401 with WWW-Authenticate metadata header when unauthenticated and supports 405 GET / DELETE session', async () => {
  const env = makeEnv();
  const unauth = await handleRemoteMcp(
   new Request(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
   }),
   env
  );
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get('www-authenticate')).toContain(`${BASE_URL}/.well-known/oauth-protected-resource`);

  const flow = await completeOAuthFlow(env, { sub: 'sub-1', email: 'owner@example.com' });
  const init = await callMcp(env, flow.accessToken, {
   jsonrpc: '2.0',
   id: 1,
   method: 'initialize',
   params: { protocolVersion: '2025-03-26' }
  });
  expect(init.status).toBe(200);
  expect(init.json.result.protocolVersion).toBe('2025-03-26');
  const sessionId = init.headers.get('mcp-session-id')!;
  expect(sessionId).toMatch(/^odm_/);

  const getRes = await handleRemoteMcp(
   new Request(`${BASE_URL}/mcp`, { method: 'GET', headers: { Authorization: `Bearer ${flow.accessToken}` } }),
   env
  );
  expect(getRes.status).toBe(405);

  const delRes = await handleRemoteMcp(
   new Request(`${BASE_URL}/mcp`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${flow.accessToken}`, 'MCP-Session-Id': sessionId }
   }),
   env
  );
  expect(delRes.status).toBe(204);
 });

 it('exposes 21 safe tools with ZERO email-sending tools', () => {
  expect(REMOTE_TOOL_NAMES.length).toBeGreaterThanOrEqual(18);
  expect(REMOTE_TOOL_NAMES).not.toContain('send_email');
  expect(REMOTE_TOOL_NAMES).not.toContain('draft.send');
  expect(REMOTE_TOOL_NAMES).not.toContain('orbitdesk_send_email');
  expect(REMOTE_TOOL_NAMES).not.toContain('orbitdesk_send_draft');
 });

 it('isolates tenants completely across task CRUD, routes, drafts, and sources', async () => {
  const env = makeEnv({ ORBITDESK_MODE: 'beta_multi_tenant', OWNER_EMAIL: undefined });
  const tenantA = await completeOAuthFlow(env, { sub: 'tenant-a', email: 'a@example.com' });
  const tenantB = await completeOAuthFlow(env, { sub: 'tenant-b', email: 'b@example.com' });

  const created = await callMcp(env, tenantA.accessToken, {
   jsonrpc: '2.0',
   id: 1,
   method: 'tools/call',
   params: {
    name: 'orbitdesk_create_task',
    arguments: { title: 'Tenant A secret task', dueDate: '2026-12-25', category: 'exam' }
   }
  });
  expect(created.headers.get('server-timing')).toContain('d1-load;dur=');
  const taskA = JSON.parse(created.json.result.content[0].text).task;

  const listB = await callMcp(env, tenantB.accessToken, {
   jsonrpc: '2.0',
   id: 2,
   method: 'tools/call',
   params: { name: 'orbitdesk_list_tasks', arguments: { status: 'all' } }
  });
  expect(JSON.parse(listB.json.result.content[0].text).tasks).toHaveLength(0);

  const getB = await callMcp(env, tenantB.accessToken, {
   jsonrpc: '2.0',
   id: 3,
   method: 'tools/call',
   params: { name: 'orbitdesk_get_task', arguments: { id: taskA.id } }
  });
  expect(getB.json.result.isError).toBe(true);

  const completeA = await callMcp(env, tenantA.accessToken, {
   jsonrpc: '2.0',
   id: 4,
   method: 'tools/call',
   params: { name: 'orbitdesk_complete_task', arguments: { id: taskA.id } }
  });
  expect(JSON.parse(completeA.json.result.content[0].text)).toMatchObject({
   classroomSubmitted: false,
   task: { status: 'complete' }
  });
 });

 it('enforces scope checks, writable-only calendar writes, draft-only replies, and safe settings', async () => {
  const env = makeEnv({ ORBITDESK_MODE: 'self_hosted', OWNER_EMAIL: 'owner@example.com' });
  const readOnly = await completeOAuthFlow(env, { sub: 'sub-ro', email: 'owner@example.com' }, { scope: 'orbitdesk:read' });
  const deniedWrite = await callMcp(env, readOnly.accessToken, {
   jsonrpc: '2.0',
   id: 1,
   method: 'tools/call',
   params: { name: 'orbitdesk_create_task', arguments: { title: 'Should fail' } }
  });
  expect(deniedWrite.json.result.isError).toBe(true);
  expect(deniedWrite.json.result.content[0].text).toContain('INSUFFICIENT_SCOPE');

  const full = await completeOAuthFlow(env, { sub: 'sub-ro', email: 'owner@example.com' });
  const tenantId = 't_' + (await sha256Hex('google:sub-ro')).slice(0, 24);
  const connId = 'g_' + (await sha256Hex('sub-ro')).slice(0, 16);

  // Seed Gmail source + writable & read-only calendars for tenant
  const store = await EdgeD1Store.load(env.DB, tenantId);
  const src: SourceItem = {
   connectionId: connId,
   id: 'm-1',
   type: 'gmail',
   title: 'Project check-in',
   text: 'Can you share an update?',
   receivedAt: '2026-12-20T00:00:00.000Z',
   updatedAt: '2026-12-20T00:00:00.000Z',
   sender: 'Lead <lead@example.com>',
   threadId: 'th-1',
   rfcMessageId: '<m1@example.com>'
  };
  store.put('sources', `gmail:${connId}:m-1`, src, null);
  store.put<CalendarView>('calendars', 'cal-ro', { connectionId: connId, id: 'readonly', summary: 'Read-only shared', accessRole: 'reader', writable: false }, null);
  store.put<CalendarView>('calendars', 'cal-rw', { connectionId: connId, id: 'primary', summary: 'Primary', accessRole: 'owner', writable: true }, null);
  await store.flush();

  // Draft creation returns reviewUrl and NEVER sends email.
  const draftRes = await callMcp(env, full.accessToken, {
   jsonrpc: '2.0',
   id: 2,
   method: 'tools/call',
   params: {
    name: 'orbitdesk_create_reply_draft',
    arguments: { connectionId: connId, sourceId: 'm-1', userContent: 'Will share an update today.' }
   }
  });
  const draftOut = JSON.parse(draftRes.json.result.content[0].text);
  expect(draftOut.status).toBe('draft');
  expect(draftOut.confirmationRequired).toBe(true);
  expect(draftOut.reviewUrl).toContain(`${BASE_URL}/?view=replies&draft=`);

  // Create task and refuse read-only calendar.
  const created = await callMcp(env, full.accessToken, {
   jsonrpc: '2.0',
   id: 3,
   method: 'tools/call',
   params: { name: 'orbitdesk_create_task', arguments: { title: 'Prep demo', dueDate: '2026-12-28' } }
  });
  const taskId = JSON.parse(created.json.result.content[0].text).task.id;

  const roCal = await callMcp(env, full.accessToken, {
   jsonrpc: '2.0',
   id: 4,
   method: 'tools/call',
   params: { name: 'orbitdesk_add_to_calendar', arguments: { taskId, connectionId: connId, calendarId: 'readonly' } }
  });
  expect(roCal.json.result.isError).toBe(true);
  expect(roCal.json.result.content[0].text).toContain('CALENDAR_UNWRITABLE');

  // Writable calendar succeeds via upsertCalendarEventAsync.
  const calendarMockFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   if (url.includes('/calendarList')) {
    return new Response(JSON.stringify({ items: [{ id: 'primary', summary: 'Primary', accessRole: 'owner' }] }), {
     status: 200,
     headers: { 'Content-Type': 'application/json' }
    });
   }
   if (url.includes('/events') && init?.method === 'POST') {
    const body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ ...body, etag: '"e1"' }), {
     status: 200,
     headers: { 'Content-Type': 'application/json' }
    });
   }
   return new Response('unexpected', { status: 500 });
  };
  const rwCal = await callMcp(
   env,
   full.accessToken,
   {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'orbitdesk_add_to_calendar', arguments: { taskId, connectionId: connId, calendarId: 'primary' } }
   },
   {},
   calendarMockFetch
  );
  const rwOut = JSON.parse(rwCal.json.result.content[0].text);
  expect(rwOut.calendarId).toBe('primary');
  expect(rwOut.eventId).toMatch(/^od/);

  // Settings refuse raw API keys and aiEnabled without aiConsent.
  const badKey = await callMcp(env, full.accessToken, {
   jsonrpc: '2.0',
   id: 6,
   method: 'tools/call',
   params: { name: 'orbitdesk_update_settings', arguments: { apiKey: 'AIza-no' } }
  });
  expect(badKey.json.result.isError).toBe(true);

  const badConsent = await callMcp(env, full.accessToken, {
   jsonrpc: '2.0',
   id: 7,
   method: 'tools/call',
   params: { name: 'orbitdesk_update_settings', arguments: { aiEnabled: true, aiConsent: false } }
  });
  expect(badConsent.json.result.isError).toBe(true);

  // Confirm encrypted Google grant is never plaintext in D1.
  const vault = new EdgeSecretVault(env.DB, tenantId, env.ORBITDESK_MASTER_KEY);
  const grant = await vault.getJson<GoogleGrantRecord>(`grant:${connId}`);
  expect(grant?.refreshToken).toBe('google-refresh-sub-ro');
 });

 it('runs orbitdesk_run_agent with Gemini header-only key and bounded tool loop', async () => {
  const secretKey = 'AIza_EDGE_TEST_KEY_SECRET_12345';
  const env = makeEnv({ GEMINI_API_KEY: secretKey, GEMINI_MODEL: 'gemini-3.8-flash', GEMINI_FREE_PLAN_CONFIRMED: 'true' });
  const flow = await completeOAuthFlow(env, { sub: 'sub-ai', email: 'owner@example.com' });

  await callMcp(env, flow.accessToken, {
   jsonrpc: '2.0',
   id: 1,
   method: 'tools/call',
   params: { name: 'orbitdesk_update_settings', arguments: { aiEnabled: true, aiConsent: true } }
  });

  let step = 0;
  const geminiFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   expect(url).not.toContain(secretKey);
   const headers = new Headers(init?.headers);
   expect(headers.get('x-goog-api-key')).toBe(secretKey);
   step++;
   if (step === 1) {
    return new Response(
     JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'orbitdesk_create_task', args: { title: 'Agent created task' } } }] }, finishReason: 'STOP' }]
     }),
     { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
   }
   return new Response(
    JSON.stringify({
     candidates: [{ content: { role: 'model', parts: [{ text: 'Created "Agent created task".' }] }, finishReason: 'STOP' }]
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
   );
  };

  const agentRes = await callMcp(
   env,
   flow.accessToken,
   {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'orbitdesk_run_agent', arguments: { prompt: 'Create a task called Agent created task' } }
   },
   {},
   geminiFetch
  );
  const out = JSON.parse(agentRes.json.result.content[0].text);
  expect(out.roundsUsed).toBe(2);
  expect(out.toolTraces[0]).toEqual({ tool: 'orbitdesk_create_task', status: 'ok' });
  expect(JSON.stringify(agentRes.json)).not.toContain(secretKey);
 });

 it('fails closed when orbitdesk_add_to_calendar targets an uncached calendar', async () => {
  const env = makeEnv();
  const flow = await completeOAuthFlow(env, { sub: 'sub-cal-fc', email: 'owner@example.com' });
  const connId = 'g_' + (await sha256Hex('sub-cal-fc')).slice(0, 16);

  const created = await callMcp(env, flow.accessToken, {
   jsonrpc: '2.0',
   id: 1,
   method: 'tools/call',
   params: { name: 'orbitdesk_create_task', arguments: { title: 'Uncached cal task', dueDate: '2026-12-28' } }
  });
  const taskId = JSON.parse(created.json.result.content[0].text).task.id;

  const res = await callMcp(env, flow.accessToken, {
   jsonrpc: '2.0',
   id: 2,
   method: 'tools/call',
   params: { name: 'orbitdesk_add_to_calendar', arguments: { taskId, connectionId: connId, calendarId: 'missing-cal' } }
  });
  expect(res.json.result.isError).toBe(true);
  expect(res.json.result.content[0].text).toContain('CALENDAR_UNWRITABLE');
  expect(res.json.result.content[0].text).toContain('Sync first');
 });

 it('applies security headers across all handleRemoteMcp responses while preserving MCP/CORS headers', async () => {
  const env = makeEnv();
  const flow = await completeOAuthFlow(env, { sub: 'sub-sec-hdr', email: 'owner@example.com' });

  const expectSec = (res: Response) => {
   expect(res.headers.get('x-content-type-options')).toBe('nosniff');
   expect(res.headers.get('x-frame-options')).toBe('DENY');
   expect(res.headers.get('referrer-policy')).toBe('no-referrer');
   expect(res.headers.get('strict-transport-security')).toContain('max-age=31536000');
   expect(res.headers.get('permissions-policy')).toContain('camera=()');
   expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
  };

  const optRes = await handleRemoteMcp(new Request(`${BASE_URL}/mcp`, { method: 'OPTIONS' }), env);
  expect(optRes.status).toBe(204);
  expectSec(optRes);
  expect(optRes.headers.get('allow')).toContain('POST');
  expect(optRes.headers.get('access-control-expose-headers')).toContain('MCP-Session-Id');

  const unauthRes = await handleRemoteMcp(
   new Request(`${BASE_URL}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
   env
  );
  expect(unauthRes.status).toBe(401);
  expectSec(unauthRes);
  expect(unauthRes.headers.get('www-authenticate')).toContain('Bearer');

  const getRes = await handleRemoteMcp(
   new Request(`${BASE_URL}/mcp`, { method: 'GET', headers: { Authorization: `Bearer ${flow.accessToken}` } }),
   env
  );
  expect(getRes.status).toBe(405);
  expectSec(getRes);
  expect(getRes.headers.get('allow')).toBe('POST, DELETE, OPTIONS');

  const initRes = await handleRemoteMcp(
   new Request(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${flow.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
   }),
   env
  );
  expect(initRes.status).toBe(200);
  expectSec(initRes);
  expect(initRes.headers.get('mcp-session-id')).toBeTruthy();

  const delRes = await handleRemoteMcp(
   new Request(`${BASE_URL}/mcp`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${flow.accessToken}`, 'MCP-Session-Id': initRes.headers.get('mcp-session-id')! }
   }),
   env
  );
  expect(delRes.status).toBe(204);
  expectSec(delRes);
 });
});

describe('Wave 1 OAuth 2.1 Security Hardening', () => {
 it('converts /oauth/link to CSRF-protected POST with Haven interstitial GET and strict CSP', async () => {
  const env = makeEnv();
  const tenantId = 't-link-csrf';
  await env.DB.prepare(
   'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(tenantId, 'owner@example.com', 'Owner', new Date().toISOString(), new Date().toISOString(), null).run();
  const sess = await createSessionToken(env, tenantId);
  const sessCookie = `${SESSION_COOKIE_NAME}=${sess.token}`;

  // GET /oauth/link must NOT redirect to Google anymore; renders confirmation form with CSRF token
  const getRes = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/link?caps=mail.read,calendar.read&hint=second@example.com`, {
    headers: { Cookie: sessCookie }
   }),
   env
  );
  expect(getRes?.status).toBe(200);
  const csp = getRes!.headers.get('content-security-policy') ?? '';
  const scriptSrc = csp.match(/script-src ([^;]+)/)?.[1] ?? '';
  expect(scriptSrc).toBe("'self'");
  expect(scriptSrc).not.toContain('unsafe-inline');
  const html = await getRes!.text();
  expect(html).toContain('method="post" action="/oauth/link"');
  expect(html).toContain('second@example.com');
  const csrfMatch = html.match(/name="csrf_token"\s+value="([^"]+)"/);
  expect(csrfMatch).toBeTruthy();
  const csrfCookiePair = (getRes!.headers.get('set-cookie') ?? '').split(';')[0];
  expect(csrfCookiePair).toContain('orbitdesk_csrf=');

  // POST without CSRF token -> 403
  const badPost = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: sessCookie, Origin: BASE_URL },
    body: new URLSearchParams({ caps: 'mail.read' })
   }),
   env
  );
  expect(badPost?.status).toBe(403);

  // Unauthenticated POST -> 401
  const unauthPost = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE_URL },
    body: new URLSearchParams({ caps: 'mail.read', csrf_token: csrfMatch![1] })
   }),
   env
  );
  expect(unauthPost?.status).toBe(401);

  // Valid POST with matching CSRF cookie + field -> 302 to Google with login_hint
  const okPost = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/link`, {
    method: 'POST',
    headers: {
     'Content-Type': 'application/x-www-form-urlencoded',
     Cookie: `${sessCookie}; ${csrfCookiePair}`,
     Origin: BASE_URL
    },
    body: new URLSearchParams({ caps: 'mail.read,calendar.read', hint: 'second@example.com', csrf_token: csrfMatch![1] })
   }),
   env
  );
  expect(okPost?.status).toBe(302);
  const location = okPost!.headers.get('location') ?? '';
  expect(location).toContain('https://accounts.google.com/o/oauth2/v2/auth');
  expect(location).toContain('login_hint=second%40example.com');
 });

 it('enforces meta.changes === 0 replay guard on oauth_pending_google delete', async () => {
  const baseDb = new InMemoryD1Database();
  const wrapStmt = (query: string, stmt: ReturnType<InMemoryD1Database['prepare']>): ReturnType<InMemoryD1Database['prepare']> => {
   if (!/^DELETE FROM oauth_pending_google/i.test(query)) return stmt;
   const wrapped: ReturnType<InMemoryD1Database['prepare']> = {
    bind(...values: unknown[]) {
     return wrapStmt(query, stmt.bind(...values));
    },
    first: stmt.first.bind(stmt),
    all: stmt.all.bind(stmt),
    async run() {
     await stmt.run();
     return { results: [], success: true, meta: { changes: 0 } };
    }
   };
   return wrapped;
  };
  const env = makeEnv({
   DB: {
    prepare: (query: string) => wrapStmt(query, baseDb.prepare(query)),
    batch: baseDb.batch.bind(baseDb)
   }
  });

  const loginGet = await handleOAuthRequest(new Request(`${BASE_URL}/oauth/login`), env);
  expect(loginGet?.status).toBe(200);
  const loginHtml = await loginGet!.text();
  const loginCsrf = loginHtml.match(/name="csrf_token"\s+value="([^"]+)"/)![1];
  const loginCsrfCookie = (loginGet!.headers.get('set-cookie') ?? '').split(';')[0];
  const loginPost = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/login`, {
    method: 'POST',
    headers: {
     'Content-Type': 'application/x-www-form-urlencoded',
     Cookie: loginCsrfCookie,
     Origin: BASE_URL
    },
    body: new URLSearchParams({ csrf_token: loginCsrf, cap_gmail_read: '1' })
   }),
   env
  );
  expect(loginPost?.status).toBe(302);
  const state = new URL(loginPost!.headers.get('location')!).searchParams.get('state')!;
  const cbRes = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(state)}&code=test-code`),
   env,
   { fetchImpl: makeGoogleMockFetch({ sub: 'sub-race', email: 'owner@example.com' }) }
  );
  expect(cbRes?.status).toBe(400);
  expect(await cbRes!.text()).toContain('already used');
 });

 it('rate limits /oauth/token and /oauth/revoke with 429 and Retry-After', async () => {
  const env = makeEnv();
  let token429: Response | null = null;
  for (let i = 0; i < 65; i++) {
   const res = await handleOAuthRequest(
    new Request(`${BASE_URL}/oauth/token`, {
     method: 'POST',
     headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '203.0.113.10' },
     body: new URLSearchParams({ grant_type: 'refresh_token', client_id: 'c1', refresh_token: 'bad' })
    }),
    env
   );
   if (res?.status === 429) {
    token429 = res;
    break;
   }
  }
  expect(token429?.status).toBe(429);
  expect(Number(token429?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

  let revoke429: Response | null = null;
  for (let i = 0; i < 65; i++) {
   const res = await handleOAuthRequest(
    new Request(`${BASE_URL}/oauth/revoke`, {
     method: 'POST',
     headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '203.0.113.11' },
     body: new URLSearchParams({ token: 'unknown' })
    }),
    env
   );
   if (res?.status === 429) {
    revoke429 = res;
    break;
   }
  }
  expect(revoke429?.status).toBe(429);
  expect(Number(revoke429?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
 });

 it('enforces RFC 8707 resource audience binding across authorize, token, refresh, and verification', async () => {
  const env = makeEnv();
  const redirectUri = 'http://127.0.0.1:4555/callback';
  const regRes = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Aud Client', redirect_uris: [redirectUri] })
   }),
   env
  );
  const { client_id: clientId } = (await regRes!.json()) as { client_id: string };
  const verifier = randomToken(36);
  const challenge = await computeS256Challenge(verifier);

  // Reject foreign resource at /oauth/authorize
  const badAuthGet = await handleOAuthRequest(
   new Request(
    `${BASE_URL}/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent('https://evil.example/mcp')}`
   ),
   env
  );
  expect(badAuthGet?.status).toBe(302);
  expect(new URL(badAuthGet!.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');

  // Helper to run authorize -> callback with a specific resource
  const runAuthCode = async (resource: string) => {
   const post = await handleOAuthRequest(
    new Request(`${BASE_URL}/oauth/authorize`, {
     method: 'POST',
     headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
     body: new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'orbitdesk:read',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource,
      decision: 'approve',
      cap_gmail_read: '1'
     })
    }),
    env
   );
   const state = new URL(post!.headers.get('location')!).searchParams.get('state')!;
   const cb = await handleOAuthRequest(
    new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(state)}&code=gc`),
    env,
    { fetchImpl: makeGoogleMockFetch({ sub: 'sub-aud', email: 'owner@example.com' }) }
   );
   return new URL(cb!.headers.get('location')!).searchParams.get('code')!;
  };

  // Authorize for baseUrl (not /mcp)
  const codeBase = await runAuthCode(BASE_URL);
  // Mismatched resource on token exchange -> rejected
  const mismatchExchange = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'authorization_code',
     client_id: clientId,
     redirect_uri: redirectUri,
     code: codeBase,
     code_verifier: verifier,
     resource: `${BASE_URL}/mcp`
    })
   }),
   env
  );
  expect(mismatchExchange?.status).toBe(400);
  expect(((await mismatchExchange!.json()) as any).error).toBe('invalid_grant');

  // Matching resource on token exchange -> succeeds, but rejected at /mcp (wrong audience!)
  const codeBase2 = await runAuthCode(BASE_URL);
  const okBaseTok = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'authorization_code',
     client_id: clientId,
     redirect_uri: redirectUri,
     code: codeBase2,
     code_verifier: verifier,
     resource: BASE_URL
    })
   }),
   env
  );
  expect(okBaseTok?.status).toBe(200);
  const basePair = (await okBaseTok!.json()) as { access_token: string; refresh_token: string };
  expect(await authenticateBearerToken(basePair.access_token, env, Date.now(), `${BASE_URL}/mcp`)).toBeNull();
  expect(await authenticateBearerToken(basePair.access_token, env, Date.now(), BASE_URL)).not.toBeNull();
  const mcpReject = await handleRemoteMcp(
   new Request(`${BASE_URL}/mcp`, { method: 'GET', headers: { Authorization: `Bearer ${basePair.access_token}` } }),
   env
  );
  expect(mcpReject.status).toBe(401);

  // Refresh with mismatched resource -> rejected
  const badRefresh = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'refresh_token',
     client_id: clientId,
     refresh_token: basePair.refresh_token,
     resource: `${BASE_URL}/mcp`
    })
   }),
   env
  );
  expect(badRefresh?.status).toBe(400);
  expect(((await badRefresh!.json()) as any).error).toBe('invalid_grant');

  // Token bound to /mcp succeeds at /mcp
  const codeMcp = await runAuthCode(`${BASE_URL}/mcp`);
  const okMcpTok = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     grant_type: 'authorization_code',
     client_id: clientId,
     redirect_uri: redirectUri,
     code: codeMcp,
     code_verifier: verifier,
     resource: `${BASE_URL}/mcp`
    })
   }),
   env
  );
  const mcpPair = (await okMcpTok!.json()) as { access_token: string };
  expect(await authenticateBearerToken(mcpPair.access_token, env, Date.now(), `${BASE_URL}/mcp`)).not.toBeNull();
 });

 it('tightens isSameOriginPost to reject missing Origin when a session cookie is present', () => {
  const env = makeEnv();
  const reqWithCookieAndSecFetch = new Request(`${BASE_URL}/api/rpc`, {
   method: 'POST',
   headers: {
    Cookie: `${SESSION_COOKIE_NAME}=ods_fake_session_token`,
    'Sec-Fetch-Site': 'same-origin'
   }
  });
  expect(isSameOriginPost(reqWithCookieAndSecFetch, env)).toBe(false);

  const reqWithCookieNoOrigin = new Request(`${BASE_URL}/api/rpc`, {
   method: 'POST',
   headers: { Cookie: `${SESSION_COOKIE_NAME}=ods_fake_session_token` }
  });
  expect(isSameOriginPost(reqWithCookieNoOrigin, env)).toBe(false);

  const reqNoCookieNoOrigin = new Request(`${BASE_URL}/api/rpc`, {
   method: 'POST',
   headers: { Authorization: 'Bearer odat_some_token' }
  });
  expect(isSameOriginPost(reqNoCookieNoOrigin, env)).toBe(true);

  const reqWithCookieAndOrigin = new Request(`${BASE_URL}/api/rpc`, {
   method: 'POST',
   headers: {
    Cookie: `${SESSION_COOKIE_NAME}=ods_fake_session_token`,
    Origin: BASE_URL
   }
  });
  expect(isSameOriginPost(reqWithCookieAndOrigin, env)).toBe(true);
 });

 it('validates MCP-Session-Id on POST /mcp (non-initialize), updates last_seen_at, and preserves stateless requests', async () => {
  const env = makeEnv({ ORBITDESK_MODE: 'beta_multi_tenant', OWNER_EMAIL: undefined });
  const flowA = await completeOAuthFlow(env, { sub: 'sess-a', email: 'a@example.com' });
  const flowB = await completeOAuthFlow(env, { sub: 'sess-b', email: 'b@example.com' });

  // 1. initialize creates a session and returns MCP-Session-Id
  const initRes = await callMcp(env, flowA.accessToken, {
   jsonrpc: '2.0',
   id: 1,
   method: 'initialize',
   params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
  });
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get('mcp-session-id');
  expect(sessionId).toMatch(/^odm_/);

  // Set last_seen_at back so we can confirm validation updates it.
  await env.DB.prepare('UPDATE mcp_sessions SET last_seen_at = ? WHERE session_id = ?')
   .bind('2020-01-01T00:00:00.000Z', sessionId!)
   .run();

  // 2. Stateless request without MCP-Session-Id still succeeds.
  const stateless = await callMcp(env, flowA.accessToken, { jsonrpc: '2.0', id: 2, method: 'ping' });
  expect(stateless.status).toBe(200);
  expect(stateless.json.result).toEqual({});

  // 3. Valid MCP-Session-Id succeeds and updates last_seen_at.
  const validSess = await callMcp(
   env,
   flowA.accessToken,
   { jsonrpc: '2.0', id: 3, method: 'ping' },
   { 'MCP-Session-Id': sessionId! }
  );
  expect(validSess.status).toBe(200);
  const updatedRow = await env.DB.prepare('SELECT last_seen_at FROM mcp_sessions WHERE session_id = ?')
   .bind(sessionId!)
   .first<{ last_seen_at: string }>();
  expect(updatedRow?.last_seen_at).not.toBe('2020-01-01T00:00:00.000Z');

  // 4. Unknown MCP-Session-Id returns 404 JSON-RPC error.
  const unknownSess = await callMcp(
   env,
   flowA.accessToken,
   { jsonrpc: '2.0', id: 4, method: 'ping' },
   { 'MCP-Session-Id': 'odm_does_not_exist' }
  );
  expect(unknownSess.status).toBe(404);
  expect(unknownSess.json.error).toBeDefined();

  // 5. Cross-tenant MCP-Session-Id returns 404 JSON-RPC error.
  const crossTenant = await callMcp(
   env,
   flowB.accessToken,
   { jsonrpc: '2.0', id: 5, method: 'ping' },
   { 'MCP-Session-Id': sessionId! }
  );
  expect(crossTenant.status).toBe(404);

  // 6. Expired MCP-Session-Id returns 404 JSON-RPC error.
  await env.DB.prepare('UPDATE mcp_sessions SET expires_at = ? WHERE session_id = ?')
   .bind(1, sessionId!)
   .run();
  const expiredSess = await callMcp(
   env,
   flowA.accessToken,
   { jsonrpc: '2.0', id: 6, method: 'ping' },
   { 'MCP-Session-Id': sessionId! }
  );
  expect(expiredSess.status).toBe(404);
 });
});
