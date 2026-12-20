import { describe, expect, it } from 'vitest';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { EdgeD1Store, EdgeSecretVault, randomToken, sha256Hex } from '../../src/edge/d1-store.js';
import { computeS256Challenge, handleOAuthRequest } from '../../src/edge/oauth21.js';
import { REMOTE_TOOL_NAMES, handleRemoteMcp } from '../../src/mcp/remote.js';
import { appsFromCapabilities, capabilitiesFromApps, createDemoContext, handleMcpMessage } from '../../src/mcp/server.js';
import { AppService } from '../../src/app/service.js';
import { MemoryRecordStore } from '../../src/storage/record-store.js';
import { MemorySecrets } from '../../src/accounts/secret-store.js';
import { OAuthBroker } from '../../src/accounts/oauth.js';
import type { EdgeEnv, GoogleGrantRecord, TenantContext } from '../../src/edge/types.js';
import type { Capability, Codec, ConnectionView } from '../../src/shared/contracts.js';

const BASE_URL = 'https://orbitdesk.example.workers.dev';
const MASTER_KEY = 'workspace-apps-mcp-test-master-key-32b';

function makeEnv(overrides: Record<string, unknown> = {}): EdgeEnv {
 return {
  DB: new InMemoryD1Database(),
  ORBITDESK_MODE: 'self_hosted',
  ORBITDESK_BASE_URL: BASE_URL,
  ORBITDESK_MASTER_KEY: MASTER_KEY,
  OWNER_EMAIL: 'owner@example.com',
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  ...overrides
 } as EdgeEnv;
}

async function seedTenantGrant(
 env: EdgeEnv,
 tenantId: string,
 email: string,
 connectionId: string,
 capabilities: Capability[],
 accessToken = 'valid-google-token'
): Promise<TenantContext> {
 const iso = new Date().toISOString();
 await env.DB.prepare(
  'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id) DO UPDATE SET updated_at = excluded.updated_at'
 )
  .bind(tenantId, email, email, iso, iso, iso)
  .run();
 const vault = new EdgeSecretVault(env.DB, tenantId, env.ORBITDESK_MASTER_KEY);
 const grant: GoogleGrantRecord = {
  connectionId,
  email,
  sub: tenantId,
  accessToken,
  refreshToken: 'refresh-' + connectionId,
  expiresAt: Date.now() + 3600_000,
  scopes: [],
  capabilities,
  updatedAt: iso
 };
 await vault.setJson(`grant:${connectionId}`, grant);
 const store = await EdgeD1Store.load(env.DB, tenantId);
 const existing = store.get<ConnectionView>('edge_connections', connectionId);
 store.put(
  'edge_connections',
  connectionId,
  { id: connectionId, email, label: email, status: 'active', capabilities, paused: false, backgroundReady: true },
  existing?.version ?? null
 );
 await store.flush();
 return {
  tenantId,
  email,
  scopes: ['orbitdesk:read', 'orbitdesk:write', 'orbitdesk:sync']
 };
}

async function callTool(
 env: EdgeEnv,
 tenant: TenantContext,
 name: string,
 args: Record<string, unknown>,
 fetchImpl?: typeof fetch
): Promise<{ isError: boolean; text: string; data?: any }> {
 const res = await handleRemoteMcp(
  new Request(`${BASE_URL}/mcp`, {
   method: 'POST',
   headers: { 'Content-Type': 'application/json' },
   body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  }),
  env,
  { tenant, fetchImpl }
 );
 const json = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
 const text = json.result.content[0].text;
 const isError = json.result.isError === true;
 return { isError, text, data: isError ? undefined : JSON.parse(text) };
}

function mockWorkspaceFetch(): typeof fetch {
 return async (input, init) => {
  const url = String(input);
  const method = (init?.method ?? 'GET').toUpperCase();
  if (url === 'https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=50') {
   return new Response(JSON.stringify({ items: [{ id: 'tl-1', title: 'My Tasks' }] }), { status: 200 });
  }
  if (url.includes('tasks.googleapis.com/tasks/v1/lists/') && method === 'GET') {
   return new Response(JSON.stringify({ items: [{ id: 'tk-1', title: 'Read chapter 4', status: 'needsAction' }] }), { status: 200 });
  }
  if (url.includes('tasks.googleapis.com/tasks/v1/lists/') && method === 'POST') {
   const body = JSON.parse(String(init?.body));
   return new Response(JSON.stringify({ id: 'tk-new', title: body.title, status: 'needsAction' }), { status: 200 });
  }
  if (url.includes('tasks.googleapis.com/tasks/v1/lists/') && method === 'PATCH') {
   return new Response(JSON.stringify({ id: 'tk-1', title: 'Read chapter 4', status: 'completed' }), { status: 200 });
  }
  if (url.includes('www.googleapis.com/drive/v3/files')) {
   return new Response(
    JSON.stringify({ files: [{ id: 'f1', name: 'Syllabus.pdf', mimeType: 'application/pdf' }] }),
    { status: 200 }
   );
  }
  if (url.includes('docs.googleapis.com/v1/documents/') && method === 'GET') {
   return new Response(
    JSON.stringify({
     documentId: 'doc-1',
     title: 'Design Spec',
     body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Hello Docs\n' } }] } }] }
    }),
    { status: 200 }
   );
  }
  if (url === 'https://docs.googleapis.com/v1/documents' && method === 'POST') {
   const body = JSON.parse(String(init?.body));
   return new Response(JSON.stringify({ documentId: 'doc-new', title: body.title }), { status: 200 });
  }
  if (url.includes('docs.googleapis.com/v1/documents/doc-new:batchUpdate')) {
   return new Response(JSON.stringify({ replies: [] }), { status: 200 });
  }
  if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && url.includes(':append')) {
   return new Response(JSON.stringify({ updates: { updatedRange: 'Sheet1!A2:B2', updatedRows: 1 } }), { status: 200 });
  }
  if (url.includes('sheets.googleapis.com/v4/spreadsheets/') && method === 'GET') {
   return new Response(JSON.stringify({ range: 'Sheet1!A1:B2', values: [['Name', 'Score'], ['Alice', '98']] }), { status: 200 });
  }
  if (url.includes('people.googleapis.com/v1/people:searchContacts')) {
   return new Response(
    JSON.stringify({
     results: [{ person: { resourceName: 'people/c1', names: [{ displayName: 'Ada Lovelace' }], emailAddresses: [{ value: 'ada@example.com' }] } }]
    }),
    { status: 200 }
   );
  }
  if (url.includes('slides.googleapis.com/v1/presentations/')) {
   return new Response(
    JSON.stringify({
     presentationId: 'pres-1',
     title: 'Pitch Deck',
     slides: [{ objectId: 's1', pageElements: [{ shape: { text: { textElements: [{ textRun: { content: 'OrbitDesk Slide 1\n' } }] } } }] }]
    }),
    { status: 200 }
   );
  }
  return new Response('unmocked: ' + method + ' ' + url, { status: 500 });
 };
}

describe('Remote MCP 6 new Google Workspace apps', () => {
 it('exposes all 11 new tools (32 total) and ZERO email-sending tools', () => {
  expect(REMOTE_TOOL_NAMES).toHaveLength(32);
  expect(REMOTE_TOOL_NAMES).toEqual(
   expect.arrayContaining([
    'orbitdesk_list_google_tasklists',
    'orbitdesk_list_google_tasks',
    'orbitdesk_create_google_task',
    'orbitdesk_complete_google_task',
    'orbitdesk_search_drive',
    'orbitdesk_read_doc',
    'orbitdesk_create_doc',
    'orbitdesk_read_sheet',
    'orbitdesk_append_sheet_row',
    'orbitdesk_search_contacts',
    'orbitdesk_read_slides'
   ])
  );
  expect(REMOTE_TOOL_NAMES).not.toContain('send_email');
  expect(REMOTE_TOOL_NAMES).not.toContain('draft.send');
  expect(REMOTE_TOOL_NAMES).not.toContain('orbitdesk_send_email');
 });

 it('runs all 11 Workspace tools cleanly when authorized', async () => {
  const env = makeEnv({ STORAGE_SPREADSHEET_ID: 'internal-storage-sheet-id' });
  const tenant = await seedTenantGrant(env, 't-full', 'owner@example.com', 'g-full', [
   'tasks.read',
   'tasks.write',
   'drive.read',
   'docs.read',
   'docs.write',
   'sheets.read',
   'sheets.write',
   'contacts.read',
   'slides.read'
  ]);
  const f = mockWorkspaceFetch();

  expect((await callTool(env, tenant, 'orbitdesk_list_google_tasklists', {}, f)).data.tasklists[0].id).toBe('tl-1');
  expect((await callTool(env, tenant, 'orbitdesk_list_google_tasks', {}, f)).data.tasks[0].id).toBe('tk-1');
  expect((await callTool(env, tenant, 'orbitdesk_create_google_task', { title: 'Submit lab' }, f)).data.task.id).toBe('tk-new');
  expect((await callTool(env, tenant, 'orbitdesk_complete_google_task', { taskId: 'tk-1' }, f)).data.task.status).toBe('completed');
  expect((await callTool(env, tenant, 'orbitdesk_search_drive', { q: 'Syllabus' }, f)).data.files[0].name).toBe('Syllabus.pdf');
  expect((await callTool(env, tenant, 'orbitdesk_read_doc', { documentId: 'doc-1' }, f)).data.doc.text).toContain('Hello Docs');
  expect((await callTool(env, tenant, 'orbitdesk_create_doc', { title: 'Notes', bodyText: 'Init' }, f)).data.doc.documentId).toBe('doc-new');
  expect((await callTool(env, tenant, 'orbitdesk_read_sheet', { spreadsheetId: 'sheet-ok', range: 'Sheet1!A1:B2' }, f)).data.values).toHaveLength(2);
  expect((await callTool(env, tenant, 'orbitdesk_append_sheet_row', { spreadsheetId: 'sheet-ok', range: 'Sheet1!A1:B1', values: ['Bob', 95] }, f)).data.updatedRows).toBe(1);
  expect((await callTool(env, tenant, 'orbitdesk_search_contacts', { query: 'Ada' }, f)).data.contacts[0].emails).toContain('ada@example.com');
  expect((await callTool(env, tenant, 'orbitdesk_read_slides', { presentationId: 'pres-1' }, f)).data.slides.slides[0].text).toContain('OrbitDesk Slide 1');

  // Internal STORAGE_SPREADSHEET_ID is strictly blocked!
  const blocked = await callTool(
   env,
   tenant,
   'orbitdesk_append_sheet_row',
   { spreadsheetId: 'internal-storage-sheet-id', range: 'Sheet1!A1:B1', values: ['evil', 1] },
   f
  );
  expect(blocked.isError).toBe(true);
  expect(blocked.text).toContain('FORBIDDEN_SPREADSHEET');
 });

 it('enforces least-privilege CAPABILITY_REQUIRED and read-only vs read-write separation', async () => {
  const env = makeEnv();
  const readOnly = await seedTenantGrant(env, 't-ro', 'ro@example.com', 'g-ro', [
   'mail.read',
   'tasks.read',
   'docs.read',
   'sheets.read'
  ]);
  const f = mockWorkspaceFetch();

  // Read-only allowed
  expect((await callTool(env, readOnly, 'orbitdesk_list_google_tasks', {}, f)).isError).toBe(false);
  expect((await callTool(env, readOnly, 'orbitdesk_read_doc', { documentId: 'doc-1' }, f)).isError).toBe(false);
  expect((await callTool(env, readOnly, 'orbitdesk_read_sheet', { spreadsheetId: 'sheet-ok', range: 'Sheet1!A1:B2' }, f)).isError).toBe(false);

  // Writes rejected with CAPABILITY_REQUIRED
  for (const [tool, args] of [
   ['orbitdesk_create_google_task', { title: 'Nope' }],
   ['orbitdesk_complete_google_task', { taskId: 'tk-1' }],
   ['orbitdesk_create_doc', { title: 'Nope' }],
   ['orbitdesk_append_sheet_row', { spreadsheetId: 'sheet-ok', range: 'Sheet1!A1:B1', values: ['x'] }],
   ['orbitdesk_search_drive', {}],
   ['orbitdesk_search_contacts', { query: 'Ada' }],
   ['orbitdesk_read_slides', { presentationId: 'pres-1' }]
  ] as const) {
   const res = await callTool(env, readOnly, tool, args, f);
   expect(res.isError).toBe(true);
   expect(res.text).toContain('CAPABILITY_REQUIRED');
  }
 });

 it('isolates Workspace grants across tenants', async () => {
  const env = makeEnv({ ORBITDESK_MODE: 'beta_multi_tenant', OWNER_EMAIL: undefined });
  await seedTenantGrant(env, 'tenant-a', 'a@example.com', 'conn-a', ['drive.read']);
  const tenantB = await seedTenantGrant(env, 'tenant-b', 'b@example.com', 'conn-b', ['mail.read']);

  const cross = await callTool(env, tenantB, 'orbitdesk_search_drive', { connectionId: 'conn-a' }, mockWorkspaceFetch());
  expect(cross.isError).toBe(true);
  expect(cross.text).toContain('NO_CONNECTION');
 });

 it('renders all 9 apps on OAuth consent screen and fails closed in self_hosted mode when OWNER_EMAIL is blank', async () => {
  const env = makeEnv({ OWNER_EMAIL: '' });
  const redirectUri = 'http://127.0.0.1:4555/cb';
  const reg = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: '9-App Client', redirect_uris: [redirectUri] })
   }),
   env
  );
  const { client_id } = (await reg!.json()) as { client_id: string };
  const challenge = await computeS256Challenge(randomToken(36));

  const consent = await handleOAuthRequest(
   new Request(
    `${BASE_URL}/oauth/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256`
   ),
   env
  );
  const html = await consent!.text();
  for (const label of ['Gmail', 'Calendar', 'Classroom', 'Tasks', 'Drive', 'Docs', 'Sheets', 'Contacts', 'Slides']) {
   expect(html).toContain(label);
  }

  // Submit selective checkboxes
  const post = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
     client_id,
     redirect_uri: redirectUri,
     code_challenge: challenge,
     code_challenge_method: 'S256',
     decision: 'approve',
     cap_drive_read: '1',
     cap_contacts_read: '1',
     cap_slides_read: '1',
     cap_tasks_write: '1'
    }).toString()
   }),
   env
  );
  const googleUrl = new URL(post!.headers.get('location')!);
  const scopes = googleUrl.searchParams.get('scope') ?? '';
  expect(scopes).toContain('drive.readonly');
  expect(scopes).toContain('contacts.readonly');
  expect(scopes).toContain('presentations.readonly');
  expect(scopes).toContain('tasks');

  // Self-hosted with blank OWNER_EMAIL MUST fail closed (403)!
  const googleState = googleUrl.searchParams.get('state')!;
  const cb = await handleOAuthRequest(
   new Request(`${BASE_URL}/oauth/google/callback?state=${encodeURIComponent(googleState)}&code=gc1`),
   env,
   {
    fetchImpl: (async (input: RequestInfo | URL) => {
     const url = String(input);
     if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'at', expires_in: 3600 }), { status: 200 });
     }
     return new Response(
      JSON.stringify({ sub: 's1', email: 'anyone@example.com', email_verified: true }),
      { status: 200 }
     );
    }) as typeof fetch
   }
  );
  expect(cb?.status).toBe(403);
  expect(await cb!.text()).toMatch(/OWNER_EMAIL/i);
  const checkHash = await sha256Hex('google:s1');
  expect(checkHash).toHaveLength(64);
 });

 it('keeps stdio MCP helpers backwards-compatible and supports all 15 capabilities in AppService', () => {
  expect(capabilitiesFromApps({ gmail: 'read', calendar: 'read', classroom: 'read' })).toEqual([
   'mail.read',
   'calendar.list',
   'calendar.read',
   'classroom.read'
  ]);
  const fullApps = appsFromCapabilities([
   'mail.read', 'mail.send', 'calendar.list', 'calendar.read', 'calendar.write', 'classroom.read',
   'tasks.read', 'tasks.write', 'drive.read', 'docs.read', 'docs.write', 'sheets.read', 'sheets.write',
   'contacts.read', 'slides.read'
  ]);
  expect(fullApps).toMatchObject({
   gmail: 'read_send', calendar: 'read_write', classroom: 'read',
   tasks: 'read_write', drive: 'read', docs: 'read_write', sheets: 'read_write',
   contacts: 'read', slides: 'read'
  });

  const ctx = createDemoContext();
  const plan = handleMcpMessage(ctx, {
   jsonrpc: '2.0', id: 1, method: 'tools/call',
   params: {
    name: 'orbitdesk_plan_connection',
    arguments: { email: 'student@uni.edu', accountType: 'education', drive: 'read', docs: 'read', slides: 'read' }
   }
  });
  const text = (plan?.result as { content: { text: string }[] }).content[0].text;
  expect(JSON.parse(text).capabilities).toEqual(expect.arrayContaining(['drive.read', 'docs.read', 'slides.read', 'classroom.read']));

  // AppService account.connect accepts all 15 capabilities!
  const clock = { now: () => 1000, iso: () => '2026-12-20T00:00:00.000Z' };
  const codec: Codec = {
   encodeBase64: v => Buffer.from(v).toString('base64'),
   encodeBase64Url: v => Buffer.from(v).toString('base64url'),
   decodeBase64Url: v => Buffer.from(v, 'base64url').toString('utf8')
  };
  let n = 0;
  const ids = { next: () => 'id' + (++n), hash: (v: string) => Buffer.from(v).toString('hex') };
  const broker = new OAuthBroker({
   owner: 'owner@example.com',
   secrets: new MemorySecrets(),
   clock,
   ids,
   factory: {
    service: () => ({
     authorizationUrl: () => 'https://accounts.google.com/o/oauth2/v2/auth?ok=1',
     exchange: () => true,
     identity: () => ({ sub: 's', email: 'owner@example.com', emailVerified: true, scopes: [] }),
     accessToken: () => 'tok',
     reset: () => {}
    })
   }
  });
  const svc = new AppService({
   owner: 'owner@example.com',
   store: new MemoryRecordStore(clock),
   clock,
   ids,
   codec,
   http: { fetch: () => ({ status: 0, json: null }) },
   broker
  });
  const res = svc.handle(
   { kind: 'user', email: 'owner@example.com' },
   {
    type: 'account.connect',
    requestId: 'r-15',
    payload: {
     capabilities: [
      'mail.read', 'mail.send', 'calendar.list', 'calendar.read', 'calendar.write', 'classroom.read',
      'tasks.read', 'tasks.write', 'drive.read', 'docs.read', 'docs.write', 'sheets.read', 'sheets.write',
      'contacts.read', 'slides.read'
     ]
    }
   }
  );
  expect(res.ok).toBe(true);
 });
});
