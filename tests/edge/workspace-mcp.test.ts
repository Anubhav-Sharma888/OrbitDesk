import { describe, expect, it } from 'vitest';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { EdgeD1Store, EdgeSecretVault, randomToken, sha256Hex } from '../../src/edge/d1-store.js';
import { saveTenantAiKey } from '../../src/edge/ai-keys.js';
import { saveAiUsageBudget, recordAiUsageEvent } from '../../src/edge/ai-usage.js';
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
 it('exposes all 11 workspace + 16 live parity tools (48 total) and ZERO email-sending tools', () => {
  expect(REMOTE_TOOL_NAMES).toHaveLength(48);
  expect(REMOTE_TOOL_NAMES).toEqual(
   expect.arrayContaining([
    'outlook_list_messages_live',
    'outlook_read_message_live',
    'outlook_create_draft',
    'gmail_create_draft',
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
    'orbitdesk_read_slides',
    'gmail_list_live',
    'gmail_read_live',
    'gmail_read_attachment',
    'zoho_list_messages_live',
    'zoho_read_message_live',
    'zoho_create_draft',
    'classroom_list_live',
    'calendar_list_events_live',
    'calendar_upsert_event_live',
    'schedule_task_list',
    'schedule_task_create'
   ])
  );
  expect(REMOTE_TOOL_NAMES).not.toContain('send_email');
  expect(REMOTE_TOOL_NAMES).not.toContain('draft.send');
  expect(REMOTE_TOOL_NAMES).not.toContain('orbitdesk_send_email');
  expect(REMOTE_TOOL_NAMES).not.toContain('orbitdesk_send_draft');
  expect(REMOTE_TOOL_NAMES).not.toContain('gmail_send_message');
  expect(REMOTE_TOOL_NAMES).not.toContain('gmail_send_live');
 });

 it('gmail_create_draft creates a standalone Gmail draft (draft-only) and returns a human reviewUrl', async () => {
  const env = makeEnv();
  const tenant = await seedTenantGrant(env, 't-gmail-draft', 'sender@example.com', 'g-sender', [
   'mail.read',
   'mail.send'
  ]);
  const draftFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   if (url.includes('gmail.googleapis.com/gmail/v1/users/me/drafts') && (init?.method ?? 'GET') === 'POST') {
    return new Response(
     JSON.stringify({ id: 'r_gmail_draft_1', message: { id: 'm_1', threadId: 'th_1' } }),
     { status: 200 }
    );
   }
   return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
  };
  const res = await callTool(
   env,
   tenant,
   'gmail_create_draft',
   {
    connectionId: 'g-sender',
    to: 'friend@example.com',
    subject: "Reminder: IITM's Nirvaan",
    body: 'Quick reminder regarding IITM Nirvaan.'
   },
   draftFetch
  );
  expect(res.isError).toBe(false);
  expect(res.data.mode).toBe('draft');
  expect(res.data.provider).toBe('gmail');
  expect(res.data.requiresHumanApproval).toBe(true);
  expect(res.data.to).toEqual(['friend@example.com']);
  expect(res.data.reviewUrl).toContain('?view=replies&draft=');
  const store = await EdgeD1Store.load(env.DB, 't-gmail-draft');
  const saved = store.get<any>('drafts', res.data.localDraftId);
  expect(saved?.data.status).toBe('draft');
  expect(saved?.data.subject).toBe("Reminder: IITM's Nirvaan");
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

describe('Remote MCP live Workspace parity, vault & spend-cap enforcement', () => {
 function mockLiveFetch(): typeof fetch {
  const txtB64Url = Buffer.from('Hello attachment body').toString('base64url');
  return async (input, init) => {
   const url = String(input);
   const method = (init?.method ?? 'GET').toUpperCase();
   if (url.includes('gmail.googleapis.com/gmail/v1/users/me/messages?') && method === 'GET') {
    return new Response(JSON.stringify({ messages: [{ id: 'msg1' }] }), { status: 200 });
   }
   if (url.includes('gmail.googleapis.com/gmail/v1/users/me/messages/msg1/attachments/att1')) {
    return new Response(JSON.stringify({ size: 21, data: txtB64Url }), { status: 200 });
   }
   if (url.includes('gmail.googleapis.com/gmail/v1/users/me/messages/msg1') && method === 'GET') {
    return new Response(
     JSON.stringify({
      id: 'msg1',
      threadId: 'th1',
      snippet: 'Syllabus attached',
      internalDate: String(Date.now()),
      payload: {
       headers: [
        { name: 'From', value: 'prof@uni.edu' },
        { name: 'To', value: 'owner@example.com' },
        { name: 'Subject', value: 'Syllabus' },
        { name: 'Date', value: 'Fri, 25 Dec 2026 10:00:00 GMT' }
       ],
       mimeType: 'multipart/mixed',
       parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from('See syllabus').toString('base64url') } },
        { filename: 'notes.txt', mimeType: 'text/plain', body: { attachmentId: 'att1', size: 21 } }
       ]
      }
     }),
     { status: 200 }
    );
   }
   if (url.includes('classroom.googleapis.com/v1/courses?') && method === 'GET') {
    return new Response(JSON.stringify({ courses: [{ id: 'c1', name: 'CS101', courseState: 'ACTIVE' }] }), { status: 200 });
   }
   if (url.includes('classroom.googleapis.com/v1/courses/c1/courseWork?') && method === 'GET') {
    return new Response(
     JSON.stringify({ courseWork: [{ id: 'w1', courseId: 'c1', title: 'HW 1', state: 'PUBLISHED' }] }),
     { status: 200 }
    );
   }
   if (url.includes('studentSubmissions') && method === 'GET') {
    return new Response(JSON.stringify({ studentSubmissions: [{ courseWorkId: 'w1', state: 'NEW' }] }), { status: 200 });
   }
   if (url.includes('calendar/v3/users/me/calendarList') && method === 'GET') {
    return new Response(
     JSON.stringify({
      items: [
       { id: 'cal-rw', summary: 'Work', accessRole: 'owner' },
       { id: 'cal-ro', summary: 'Holidays', accessRole: 'reader' }
      ]
     }),
     { status: 200 }
    );
   }
   if (url.includes('calendar/v3/calendars/cal-rw/events') && method === 'GET') {
    return new Response(
     JSON.stringify({
      items: [{ id: 'ev1', etag: '"e1"', summary: 'Standup', start: { dateTime: '2026-12-26T09:00:00Z' }, end: { dateTime: '2026-12-26T09:30:00Z' } }]
     }),
     { status: 200 }
    );
   }
   if (url.includes('calendar/v3/calendars/cal-rw/events') && method === 'POST') {
    const body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ ...body, etag: '"e2"', htmlLink: 'https://calendar.google.com/ev' }), { status: 200 });
   }
   return new Response(`unmocked ${method} ${url}`, { status: 500 });
  };
 }

 it('supports live Gmail, Classroom (GET-only), attachment decoding, and Calendar listing', async () => {
  const env = makeEnv();
  const tenant = await seedTenantGrant(env, 't-live', 'owner@example.com', 'g-live', [
   'mail.read',
   'classroom.read',
   'calendar.list',
   'calendar.read',
   'calendar.write'
  ]);
  const f = mockLiveFetch();

  const listed = await callTool(env, tenant, 'gmail_list_live', { limit: 5 }, f);
  expect(listed.isError).toBe(false);
  expect(listed.data.untrustedExternalData).toBe(true);
  expect(listed.data.messages[0].messageId).toBe('msg1');

  const full = await callTool(env, tenant, 'gmail_read_live', { connectionId: 'g-live', messageId: 'msg1' }, f);
  expect(full.isError).toBe(false);
  expect(full.data.untrustedExternalData).toBe(true);
  expect(full.data.body).toContain('See syllabus');

  const att = await callTool(
   env,
   tenant,
   'gmail_read_attachment',
   { connectionId: 'g-live', messageId: 'msg1', attachmentId: 'att1', filename: 'notes.txt', mimeType: 'text/plain', size: 21 },
   f
  );
  expect(att.isError).toBe(false);
  expect(att.data.untrustedExternalData).toBe(true);
  expect(att.data.kind).toBe('text');
  expect(att.data.text).toBe('Hello attachment body');

  const tooBig = await callTool(
   env,
   tenant,
   'gmail_read_attachment',
   { connectionId: 'g-live', messageId: 'msg1', attachmentId: 'att1', size: 3 * 1024 * 1024 },
   f
  );
  expect(tooBig.isError).toBe(true);
  expect(tooBig.text).toContain('ATTACHMENT_TOO_LARGE');

  const cls = await callTool(env, tenant, 'classroom_list_live', {}, f);
  expect(cls.isError).toBe(false);
  expect(cls.data.readOnly).toBe(true);
  expect(cls.data.untrustedExternalData).toBe(true);
  expect(cls.data.items[0].title).toBe('HW 1');

  const evs = await callTool(env, tenant, 'calendar_list_events_live', { connectionId: 'g-live', calendarId: 'cal-rw' }, f);
  expect(evs.isError).toBe(false);
  expect(evs.data.untrustedExternalData).toBe(true);
  expect(evs.data.events[0].id).toBe('ev1');
 });

 it('fails closed on calendar_upsert_event_live for uncached, read-only, or guest/recurrence events', async () => {
  const env = makeEnv();
  const tenant = await seedTenantGrant(env, 't-cal', 'owner@example.com', 'g-cal', [
   'calendar.list',
   'calendar.read',
   'calendar.write'
  ]);
  const f = mockLiveFetch();

  // Uncached calendar -> CALENDAR_UNWRITABLE
  const uncached = await callTool(
   env,
   tenant,
   'calendar_upsert_event_live',
   {
    connectionId: 'g-cal',
    calendarId: 'cal-rw',
    summary: 'Deep work',
    start: '2026-12-27T10:00:00Z',
    end: '2026-12-27T11:00:00Z'
   },
   f
  );
  expect(uncached.isError).toBe(true);
  expect(uncached.text).toContain('CALENDAR_UNWRITABLE');

  // Seed cached writable + read-only calendars
  const store = await EdgeD1Store.load(env.DB, tenant.tenantId);
  store.put('calendars', 'cal:g-cal:rw', { connectionId: 'g-cal', id: 'cal-rw', summary: 'Work', accessRole: 'owner', writable: true }, null);
  store.put('calendars', 'cal:g-cal:ro', { connectionId: 'g-cal', id: 'cal-ro', summary: 'Holidays', accessRole: 'reader', writable: false }, null);
  await store.flush();

  // Read-only calendar -> CALENDAR_UNWRITABLE
  const ro = await callTool(
   env,
   tenant,
   'calendar_upsert_event_live',
   {
    connectionId: 'g-cal',
    calendarId: 'cal-ro',
    summary: 'No write',
    start: '2026-12-27T10:00:00Z',
    end: '2026-12-27T11:00:00Z'
   },
   f
  );
  expect(ro.isError).toBe(true);
  expect(ro.text).toContain('CALENDAR_UNWRITABLE');

  // Guests / conferencing / recurrence -> UNSUPPORTED_EVENT
  const withGuests = await callTool(
   env,
   tenant,
   'calendar_upsert_event_live',
   {
    connectionId: 'g-cal',
    calendarId: 'cal-rw',
    summary: 'Bad event',
    start: '2026-12-27T10:00:00Z',
    end: '2026-12-27T11:00:00Z',
    attendees: [{ email: 'guest@example.com' }]
   },
   f
  );
  expect(withGuests.isError).toBe(true);
  expect(withGuests.text).toContain('UNSUPPORTED_EVENT');

  // Cached writable calendar without guests/recurrence -> succeeds
  const ok = await callTool(
   env,
   tenant,
   'calendar_upsert_event_live',
   {
    connectionId: 'g-cal',
    calendarId: 'cal-rw',
    summary: 'Deep work',
    start: '2026-12-27T10:00:00Z',
    end: '2026-12-27T11:00:00Z'
   },
   f
  );
  expect(ok.isError).toBe(false);
  expect(ok.data.action).toBe('created');
  expect(ok.data.calendarId).toBe('cal-rw');
 });

 it('creates/lists scheduled tasks defaulting allowCalendarWrite:false and rejects true', async () => {
  const env = makeEnv();
  const tenant = await seedTenantGrant(env, 't-sched', 'owner@example.com', 'g-sched', ['mail.read']);

  const refused = await callTool(env, tenant, 'schedule_task_create', {
   title: 'Sneaky write',
   prompt: 'Update my calendar',
   frequency: 'daily',
   timeOfDay: '08:00',
   allowCalendarWrite: true
  });
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain('FORBIDDEN_OPTION');

  const created = await callTool(env, tenant, 'schedule_task_create', {
   title: 'Morning inbox digest',
   prompt: 'Summarize unread mail',
   frequency: 'daily',
   timeOfDay: '08:30',
   allowedConnectionIds: ['g-sched']
  });
  expect(created.isError).toBe(false);
  expect(created.data.allowCalendarWrite).toBe(false);

  const list = await callTool(env, tenant, 'schedule_task_list', {});
  expect(list.isError).toBe(false);
  expect(list.data.count).toBe(1);
  expect(list.data.tasks[0].allowCalendarWrite).toBe(false);
 });

 it('uses tenant encrypted BYOK vault, enforces weekly spend cap, records usage, and runs live read tools in orbitdesk_run_agent', async () => {
  const vaultSecret = 'AIza_TENANT_VAULT_SECRET_99999';
  const env = makeEnv({ ORBITDESK_MODE: 'beta_multi_tenant', OWNER_EMAIL: undefined });
  const tenant = await seedTenantGrant(env, 't-vault', 'alice@example.com', 'g-vault', ['mail.read']);

  const vault = new EdgeSecretVault(env.DB, tenant.tenantId, env.ORBITDESK_MASTER_KEY);
  await saveTenantAiKey(
   vault,
   {
    provider: 'gemini',
    apiKeys: [vaultSecret],
    model: 'gemini-3.5-flash',
    tier: 'byok_payg',
    freePlanConfirmed: false,
    paygConfirmed: true
   },
   new Date().toISOString()
  );
  await callTool(env, tenant, 'orbitdesk_update_settings', {
   aiEnabled: true,
   aiConsent: true,
   aiProvider: 'gemini',
   aiModel: 'gemini-3.5-flash',
   aiBillingTier: 'byok_payg',
   timeZone: 'UTC'
  });

  // 1) Happy path: vault key used + live read tool gmail_list_live executed + usage recorded
  let step = 0;
  const f: typeof fetch = async (input, init) => {
   const url = String(input);
   if (url.includes('generativelanguage.googleapis.com')) {
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(vaultSecret);
    step++;
    if (step === 1) {
     return new Response(
      JSON.stringify({
       candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'gmail_list_live', args: { limit: 2 } } }] }, finishReason: 'STOP' }],
       usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, totalTokenCount: 125 }
      }),
      { status: 200 }
     );
    }
    return new Response(
     JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Found 1 message: Syllabus.' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 20, totalTokenCount: 170 }
     }),
     { status: 200 }
    );
   }
   return mockLiveFetch()(input, init);
  };

  const agentRes = await callTool(env, tenant, 'orbitdesk_run_agent', { prompt: 'Check my latest mail' }, f);
  expect(agentRes.isError).toBe(false);
  expect(agentRes.data.text).toContain('Syllabus');
  expect(agentRes.data.toolTraces).toEqual([{ tool: 'gmail_list_live', status: 'ok' }]);
  expect(agentRes.data.usage.totalTokens).toBe(295);
  expect(JSON.stringify(agentRes.data)).not.toContain(vaultSecret);

  // 2) Enforce weekly spend cap: set cap to $1 and record $2 spend -> blocked with AI_SPEND_CAP_REACHED
  const store = await EdgeD1Store.load(env.DB, tenant.tenantId);
  const nowClock = { now: () => Date.now(), iso: () => new Date().toISOString() };
  saveAiUsageBudget(
   store,
   {
    dailyRequestLimit: 100,
    monthlyTokenLimit: 1_000_000,
    currency: 'USD',
    weeklySpendCapEnabled: true,
    weeklySpendCapAmount: 1
   },
   'byok_payg',
   'gemini'
  );
  recordAiUsageEvent(
   store,
   nowClock,
   {
    provider: 'gemini',
    model: 'gemini-3.5-flash',
    tier: 'byok_payg',
    usage: { promptTokens: 0, completionTokens: 1_000_000, totalTokens: 1_000_000 },
    status: 'ok'
   },
   'UTC'
  );
  await store.flush();

  const capped = await callTool(env, tenant, 'orbitdesk_run_agent', { prompt: 'Should be blocked' }, f);
  expect(capped.isError).toBe(true);
  expect(capped.text).toContain('AI_SPEND_CAP_REACHED');
 });
});
