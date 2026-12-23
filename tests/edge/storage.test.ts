import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
 EdgeD1Store,
 EdgeSecretVault,
 base64UrlEncode,
 randomToken,
 sha256Hex
} from '../../src/edge/d1-store.js';
import {
 buildGoogleAuthUrl,
 callGeminiAsync,
 edgeOutboundUrlAllowed,
 exchangeGoogleCode,
 fetchGoogleIdentity,
 listCalendarsAsync,
 refreshGoogleToken,
 sendGmailReplyAsync,
 syncClassroomAsync,
 syncGmailAsync,
 upsertCalendarEventAsync
} from '../../src/edge/google-async.js';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { AppError, type Clock } from '../../src/shared/contracts.js';

const fixedClock: Clock = {
 now: () => Date.parse('2026-12-20T12:00:00.000Z'),
 iso: () => '2026-12-20T12:00:00.000Z'
};

const fixtureMasterKey = ['fixture', 'master', 'key', 'for', 'edge', 'tests'].join('-');
const fixtureOtherKey = ['fixture', 'other', 'wrong', 'key', 'for', 'tests'].join('-');
const fixtureGeminiKey = ['fixture', 'edge', 'gemini', 'key', '774'].join('-');

function toBase64Url(text: string): string {
 return Buffer.from(text, 'utf8').toString('base64url');
}

async function createInitializedDb(): Promise<InMemoryD1Database> {
 const db = new InMemoryD1Database();
 const sql = readFileSync(resolve('migrations/0001_init.sql'), 'utf8');
 await db.exec(sql);
 return db;
}

describe('InMemoryD1Database & schema', () => {
 it('executes 0001_init.sql and enforces unique constraints and atomic batch rollback', async () => {
  const db = await createInitializedDb();
  await db
   .prepare('INSERT INTO tenants (tenant_id, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
   .bind('t1', 'owner@example.com', 'Owner', fixedClock.iso(), fixedClock.iso())
   .run();

  await expect(
   db
    .prepare('INSERT INTO tenants (tenant_id, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .bind('t2', 'owner@example.com', 'Dup', fixedClock.iso(), fixedClock.iso())
    .run()
  ).rejects.toThrow(/UNIQUE constraint/);

  // Atomic batch rolls back earlier insert when second statement fails.
  await expect(
   db.batch([
    db
     .prepare('INSERT INTO tenants (tenant_id, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
     .bind('t3', 'third@example.com', 'Third', fixedClock.iso(), fixedClock.iso()),
    db
     .prepare('INSERT INTO tenants (tenant_id, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
     .bind('t4', 'owner@example.com', 'Conflict', fixedClock.iso(), fixedClock.iso())
   ])
  ).rejects.toThrow(/UNIQUE constraint/);

  const count = await db.prepare('SELECT COUNT(*) AS total FROM tenants').first<{ total: number }>();
  expect(count?.total).toBe(1);
 });
});

describe('EdgeD1Store', () => {
 it('isolates tenants completely and flushes only dirty/deleted rows', async () => {
  const db = await createInitializedDb();
  const aSeed = await EdgeD1Store.load(db, 'tenant-a', fixedClock);
  for (let i = 1; i <= 5; i++) {
   aSeed.put('tasks', `t${i}`, { title: `Task ${i}` }, null);
  }
  await aSeed.flush();

  const bSeed = await EdgeD1Store.load(db, 'tenant-b', fixedClock);
  bSeed.put('tasks', 't1', { title: 'Tenant B secret task' }, null);
  await bSeed.flush();

  // Track batch statement count on next flush for tenant A.
  let batchSize = 0;
  const wrappedDb = {
   prepare: db.prepare.bind(db),
   batch: async <T>(stmts: Parameters<typeof db.batch>[0]) => {
    batchSize = stmts.length;
    return db.batch<T>(stmts);
   }
  };

  const a = await EdgeD1Store.load(wrappedDb, 'tenant-a', fixedClock);
  expect(a.list('tasks')).toHaveLength(5);
  expect(a.get<{ title: string }>('tasks', 't1')?.data.title).toBe('Task 1');
  expect(a.metrics().loadedRows).toBe(5);

  a.put('tasks', 't1', { title: 'Task 1 updated' }, 1);
  a.put('tasks', 't6', { title: 'Task 6 new' }, null);
  a.remove('tasks', 't2', 1);
  // Insert then remove before flush -> net no-op!
  a.put('tasks', 'temp', { title: 'Ephemeral' }, null);
  a.remove('tasks', 'temp', 1);

  const metrics = await a.flush();
  expect(batchSize).toBe(3);
  expect(metrics.writtenRows).toBe(2);
  expect(metrics.deletedRows).toBe(1);
  expect(metrics.loadMs).toBeGreaterThanOrEqual(0);
  expect(metrics.flushMs).toBeGreaterThanOrEqual(0);
  expect(a.isDirty()).toBe(false);

  // Tenant B untouched and still cannot see tenant A's rows.
  const bReloaded = await EdgeD1Store.load(db, 'tenant-b', fixedClock);
  expect(bReloaded.list('tasks')).toHaveLength(1);
  expect(bReloaded.get<{ title: string }>('tasks', 't1')?.data.title).toBe('Tenant B secret task');
  expect(bReloaded.get('tasks', 't6')).toBeNull();
 });

 it('detects optimistic version conflicts on concurrent flush and rolls back atomic() cleanly', async () => {
  const db = await createInitializedDb();
  const s0 = await EdgeD1Store.load(db, 'tenant-a', fixedClock);
  s0.put('tasks', 't1', { title: 'v1' }, null);
  await s0.flush();

  const w1 = await EdgeD1Store.load(db, 'tenant-a', fixedClock);
  const w2 = await EdgeD1Store.load(db, 'tenant-a', fixedClock);

  w1.put('tasks', 't1', { title: 'from-w1' }, 1);
  await w1.flush();

  w2.put('tasks', 't1', { title: 'from-w2' }, 1);
  await expect(w2.flush()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

  // Verify insert collision across concurrent writers also raises VERSION_CONFLICT.
  const i1 = await EdgeD1Store.load(db, 'tenant-a', fixedClock);
  const i2 = await EdgeD1Store.load(db, 'tenant-a', fixedClock);
  i1.put('tasks', 'dup', { title: 'first' }, null);
  await i1.flush();
  i2.put('tasks', 'dup', { title: 'second' }, null);
  await expect(i2.flush()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

  // atomic() rolls back both in-memory rows and dirty set.
  const fresh = await EdgeD1Store.load(db, 'tenant-a', fixedClock);
  expect(() =>
   fresh.atomic(() => {
    fresh.put('tasks', 'rolled', { title: 'nope' }, null);
    throw new Error('boom');
   })
  ).toThrow('boom');
  expect(fresh.get('tasks', 'rolled')).toBeNull();
  expect(fresh.isDirty()).toBe(false);
 });
});

describe('EdgeSecretVault & crypto helpers', () => {
 it('encrypts/decrypts with AES-256-GCM using passphrase and 32-byte base64url key', async () => {
  const db = await createInitializedDb();
  const vault = new EdgeSecretVault(db, 'tenant-a', fixtureMasterKey, fixedClock);
  await vault.set('google:acct-1', 'super-secret-refresh-token');
  await vault.setJson('gemini:config', { apiKey: fixtureGeminiKey });

  const rawRow = await db
   .prepare('SELECT ciphertext, iv, alg FROM tenant_secrets WHERE tenant_id = ? AND key = ?')
   .bind('tenant-a', 'google:acct-1')
   .first<{ ciphertext: string; iv: string; alg: string }>();
  expect(rawRow?.alg).toBe('AES-256-GCM');
  expect(rawRow?.ciphertext).not.toContain('super-secret-refresh-token');

  expect(await vault.get('google:acct-1')).toBe('super-secret-refresh-token');
  expect(await vault.getJson<{ apiKey: string }>('gemini:config')).toEqual({ apiKey: fixtureGeminiKey });
  expect(await vault.listKeys('google:')).toEqual(['google:acct-1']);

  // Fresh 32-byte base64url master key also works directly.
  const raw32 = new Uint8Array(32);
  crypto.getRandomValues(raw32);
  const b64Key = base64UrlEncode(raw32);
  const v2 = new EdgeSecretVault(db, 'tenant-raw', b64Key, fixedClock);
  await v2.set('k1', 'value-raw');
  expect(await v2.get('k1')).toBe('value-raw');
 });

 it('fails closed on wrong key, tampered ciphertext, or cross-tenant row copy', async () => {
  const db = await createInitializedDb();
  const vaultA = new EdgeSecretVault(db, 'tenant-a', fixtureMasterKey, fixedClock);
  await vaultA.set('token', 'sensitive-value');

  // Wrong key rejected.
  const wrongKeyVault = new EdgeSecretVault(db, 'tenant-a', fixtureOtherKey, fixedClock);
  await expect(wrongKeyVault.get('token')).rejects.toMatchObject({ code: 'SECRET_DECRYPT_FAILED' });

  // Cross-tenant copied ciphertext rejected via AAD binding (tenantId + key).
  const copied = await db
   .prepare('SELECT ciphertext, iv, alg, updated_at FROM tenant_secrets WHERE tenant_id = ? AND key = ?')
   .bind('tenant-a', 'token')
   .first<{ ciphertext: string; iv: string; alg: string; updated_at: string }>();
  await db
   .prepare('INSERT INTO tenant_secrets (tenant_id, key, ciphertext, iv, alg, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
   .bind('tenant-b', 'token', copied!.ciphertext, copied!.iv, copied!.alg, copied!.updated_at)
   .run();
  const vaultB = new EdgeSecretVault(db, 'tenant-b', fixtureMasterKey, fixedClock);
  await expect(vaultB.get('token')).rejects.toMatchObject({ code: 'SECRET_DECRYPT_FAILED' });

  // Tampered ciphertext rejected.
  const flipped = copied!.ciphertext[0] === 'A' ? 'B' + copied!.ciphertext.slice(1) : 'A' + copied!.ciphertext.slice(1);
  await db
   .prepare('UPDATE tenant_secrets SET ciphertext = ? WHERE tenant_id = ? AND key = ?')
   .bind(flipped, 'tenant-a', 'token')
   .run();
  await expect(vaultA.get('token')).rejects.toMatchObject({ code: 'SECRET_DECRYPT_FAILED' });

  expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const t1 = randomToken(32);
  const t2 = randomToken(32);
  expect(t1).not.toBe(t2);
  expect(t1.length).toBeGreaterThanOrEqual(40);
 });

 it('chunks large batch flushes (<=50 per batch) and matches SQLite ASCII case-insensitive LIKE', async () => {
  const db = await createInitializedDb();
  const batchSizes: number[] = [];
  const wrappedDb = {
   prepare: db.prepare.bind(db),
   batch: async <T>(stmts: Parameters<typeof db.batch>[0]) => {
    batchSizes.push(stmts.length);
    return db.batch<T>(stmts);
   }
  };
  const store = await EdgeD1Store.load(wrappedDb, 'tenant-bulk', fixedClock);
  for (let i = 0; i < 120; i++) {
   store.put('tasks', `t${i}`, { title: `Task ${i}` }, null);
  }
  await store.flush();
  expect(batchSizes).toEqual([50, 50, 20]);

  const vault = new EdgeSecretVault(db, 'tenant-bulk', fixtureMasterKey, fixedClock);
  await vault.set('Google_Token', 'v1');
  const likeRes = await db
   .prepare('SELECT key FROM tenant_secrets WHERE tenant_id = ? AND key LIKE ?')
   .bind('tenant-bulk', 'google_%')
   .all<{ key: string }>();
  expect(likeRes.results).toEqual([{ key: 'Google_Token' }]);
 });
});

describe('google-async edge client', () => {
 it('enforces strict portless HTTPS host allowlist', () => {
  expect(edgeOutboundUrlAllowed('https://gmail.googleapis.com/gmail/v1/users/me/profile')).toBe(true);
  expect(edgeOutboundUrlAllowed('https://www.googleapis.com/calendar/v3/users/me/calendarList')).toBe(true);
  expect(edgeOutboundUrlAllowed('https://classroom.googleapis.com/v1/courses')).toBe(true);
  expect(edgeOutboundUrlAllowed('https://openidconnect.googleapis.com/v1/userinfo')).toBe(true);
  expect(edgeOutboundUrlAllowed('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent')).toBe(true);
  expect(edgeOutboundUrlAllowed('https://api.groq.com/openai/v1/chat/completions')).toBe(true);
  expect(edgeOutboundUrlAllowed('https://oauth2.googleapis.com/token')).toBe(true);

  expect(edgeOutboundUrlAllowed('http://gmail.googleapis.com/gmail/v1/users/me/profile')).toBe(false);
  expect(edgeOutboundUrlAllowed('https://gmail.googleapis.com:443/gmail/v1/users/me/profile')).toBe(false);
  expect(edgeOutboundUrlAllowed('https://oauth2.googleapis.com.evil.test/token')).toBe(false);
  expect(edgeOutboundUrlAllowed('https://evil.example.com/steal')).toBe(false);
 });

 it('builds PKCE auth URL and exchanges/refreshes Google tokens with manual redirects', async () => {
  const authUrl = buildGoogleAuthUrl({
   clientId: 'cid',
   redirectUri: 'https://edge.example/oauth/callback',
   state: 'st1',
   codeChallenge: 'cc1',
   scopes: ['openid', 'email'],
   loginHint: 'student@example.com'
  });
  const parsed = new URL(authUrl);
  expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
  expect(parsed.searchParams.get('access_type')).toBe('offline');
  expect(parsed.searchParams.get('include_granted_scopes')).toBe('false');
  expect(parsed.searchParams.get('login_hint')).toBe('student@example.com');

  const seen: { url: string; init?: RequestInit }[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   seen.push({ url, init });
   if (url === 'https://oauth2.googleapis.com/token') {
    return new Response(
     JSON.stringify({
      access_token: 'acc-1',
      refresh_token: 'ref-1',
      expires_in: 3600,
      scope: 'openid email'
     }),
     { status: 200 }
    );
   }
   return new Response(
    JSON.stringify({ sub: 'sub-1', email: 'Student@Example.com', email_verified: true, name: 'Student' }),
    { status: 200 }
   );
  }) as typeof fetch;

  const exchanged = await exchangeGoogleCode({
   clientId: 'cid',
   clientSecret: 'csec',
   code: 'code1',
   codeVerifier: 'ver1',
   redirectUri: 'https://edge.example/oauth/callback',
   fetchImpl: mockFetch
  });
  expect(exchanged.accessToken).toBe('acc-1');
  expect(exchanged.refreshToken).toBe('ref-1');
  expect(seen[0].init?.redirect).toBe('manual');

  const refreshed = await refreshGoogleToken({
   clientId: 'cid',
   clientSecret: 'csec',
   refreshToken: 'ref-1',
   fetchImpl: mockFetch
  });
  expect(refreshed.accessToken).toBe('acc-1');

  const identity = await fetchGoogleIdentity('acc-1', mockFetch);
  expect(identity).toEqual({
   sub: 'sub-1',
   email: 'student@example.com',
   emailVerified: true,
   name: 'Student'
  });
 });

 it('syncs Gmail in parallel with bounded concurrency and decodes nested UTF-8 MIME', async () => {
  let active = 0;
  let maxActive = 0;
  const msgIds = ['m1', 'm2', 'm3', 'm4', 'm5'];
  const mockFetch = (async (input: string | URL | Request) => {
   const url = String(input);
   if (url.endsWith('/profile')) {
    return new Response(JSON.stringify({ historyId: '99991' }), { status: 200 });
   }
   if (url.includes('/messages?')) {
    return new Response(JSON.stringify({ messages: msgIds.map(id => ({ id })) }), { status: 200 });
   }
   active++;
   maxActive = Math.max(maxActive, active);
   await new Promise(r => setTimeout(r, 15));
   active--;
   const id = url.match(/\/messages\/([^?]+)/)?.[1] ?? 'm0';
   return new Response(
    JSON.stringify({
     id,
     threadId: 't-' + id,
     internalDate: '1793232000000',
     payload: {
      mimeType: 'multipart/alternative',
      headers: [
       { name: 'Subject', value: `Assignment ${id}` },
       { name: 'From', value: 'prof@bmu.edu' }
      ],
      parts: [
       { mimeType: 'text/html', body: { data: toBase64Url('<p>HTML</p>') } },
       { mimeType: 'text/plain', body: { data: toBase64Url(`Submit résumé for ${id}`) } }
      ]
     }
    }),
    { status: 200 }
   );
  }) as typeof fetch;

  const synced = await syncGmailAsync({
   connectionId: 'acct-1',
   accessToken: 'tok',
   concurrency: 2,
   clock: fixedClock,
   fetchImpl: mockFetch
  });
  expect(synced.historyId).toBe('99991');
  expect(synced.items).toHaveLength(5);
  expect(synced.items[0].text).toBe('Submit résumé for m1');
  expect(maxActive).toBeLessThanOrEqual(2);
  expect(maxActive).toBeGreaterThanOrEqual(2);
 });

 it('keeps Classroom strictly read-only (GET only) and fetches own submission state', async () => {
  const methods: string[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   methods.push(init?.method ?? 'GET');
   if (url.includes('/v1/courses?')) {
    return new Response(JSON.stringify({ courses: [{ id: '123', courseState: 'ACTIVE' }] }), { status: 200 });
   }
   if (url.includes('/studentSubmissions')) {
    return new Response(
     JSON.stringify({ studentSubmissions: [{ courseId: '123', courseWorkId: '456', state: 'TURNED_IN' }] }),
     { status: 200 }
    );
   }
   return new Response(
    JSON.stringify({
     courseWork: [
      { id: 'draft', state: 'DRAFT', title: 'Hidden' },
      {
       id: '456',
       courseId: '123',
       state: 'PUBLISHED',
       title: 'Lab 4',
       description: 'Upload PDF',
       dueDate: { year: 2026, month: 12, day: 25 }
      }
     ]
    }),
    { status: 200 }
   );
  }) as typeof fetch;

  const result = await syncClassroomAsync({
   connectionId: 'edu-1',
   accessToken: 'tok',
   clock: fixedClock,
   fetchImpl: mockFetch
  });
  expect(methods.every(m => m === 'GET')).toBe(true);
  expect(result.items).toHaveLength(1);
  expect(result.items[0].submissionState).toBe('TURNED_IN');
  expect(result.items[0].officialDue).toEqual({ kind: 'date', date: '2026-12-25' });
 });

 it('refuses read-only calendars and succeeds on writable calendars with ownership check', async () => {
  const writes: { url: string; method: string }[] = [];
  const ownership = { orbitdesk: 'v1' as const, taskId: 'task-1', routeKey: 'route-1' };
  const event = {
   id: 'abcde12345',
   summary: 'Lab 4 deadline',
   description: 'From Classroom',
   start: { date: '2026-12-25' },
   end: { date: '2026-12-26' },
   extendedProperties: { private: ownership }
  };

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   const method = init?.method ?? 'GET';
   if (method !== 'GET') writes.push({ url, method });
   if (url.includes('/calendarList')) {
    return new Response(
     JSON.stringify({
      items: [
       { id: 'cal-ro', summary: 'University RO', accessRole: 'reader' },
       { id: 'cal-rw', summary: 'Personal RW', accessRole: 'owner' }
      ]
     }),
     { status: 200 }
    );
   }
   return new Response(
    JSON.stringify({ ...event, etag: '"1"' }),
    { status: 200 }
   );
  }) as typeof fetch;

  const cals = await listCalendarsAsync({ connectionId: 'a', accessToken: 'tok', fetchImpl: mockFetch });
  expect(cals.find(c => c.id === 'cal-ro')?.writable).toBe(false);
  expect(cals.find(c => c.id === 'cal-rw')?.writable).toBe(true);

  await expect(
   upsertCalendarEventAsync({
    connectionId: 'a',
    accessToken: 'tok',
    calendarId: 'cal-ro',
    event,
    fetchImpl: mockFetch
   })
  ).rejects.toMatchObject({ code: 'CALENDAR_UNWRITABLE' });
  expect(writes).toHaveLength(0);

  const saved = await upsertCalendarEventAsync({
   connectionId: 'a',
   accessToken: 'tok',
   calendarId: 'cal-rw',
   event,
   fetchImpl: mockFetch
  });
  expect(saved.etag).toBe('"1"');
  expect(writes).toHaveLength(1);
  expect(writes[0].url).toContain('sendUpdates=none');
 });

 it('validates headers and encodes UTF-8 reply MIME safely in sendGmailReplyAsync', async () => {
  let rawPayload = '';
  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
   rawPayload = String(init?.body ?? '');
   return new Response(JSON.stringify({ id: 'sent-1', threadId: 'th-1' }), { status: 200 });
  }) as typeof fetch;

  await expect(
   sendGmailReplyAsync({
    accessToken: 'tok',
    to: ['prof@bmu.edu\r\nBcc: evil@attacker.test'],
    subject: 'Hi',
    body: 'Hello',
    threadId: 'th-1',
    fetchImpl: mockFetch
   })
  ).rejects.toMatchObject({ code: 'INVALID_HEADER' });

  const sent = await sendGmailReplyAsync({
   accessToken: 'tok',
   to: ['prof@bmu.edu'],
   subject: 'Lab 4 résumé',
   body: 'I will submit before Friday.',
   threadId: 'th-1',
   inReplyTo: '<orig@bmu.edu>',
   references: '<root@bmu.edu> <orig@bmu.edu>',
   fetchImpl: mockFetch
  });
  expect(sent).toEqual({ id: 'sent-1', threadId: 'th-1' });
  const parsedBody = JSON.parse(rawPayload) as { raw: string; threadId: string };
  const mime = Buffer.from(parsedBody.raw, 'base64url').toString('utf8');
  expect(mime).toContain('In-Reply-To: <orig@bmu.edu>\r\n');
  expect(mime).toContain('Content-Transfer-Encoding: base64\r\n');
  expect(mime.split('\r\n').every(line => line.length <= 998)).toBe(true);
 });

 it('calls Gemini with header-only x-goog-api-key, supports tool calls, handles 429, and never leaks key', async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   requests.push({ url, init });
   return new Response(
    JSON.stringify({
     candidates: [
      {
       content: {
        parts: [
         { thought: true, text: 'hidden thinking' },
         {
          functionCall: { id: 'gc-1', name: 'orbitdesk_list_tasks', args: { status: 'open' } },
          thoughtSignature: 'edge-sig-1'
         }
        ]
       },
       finishReason: 'STOP'
      }
     ]
    }),
    { status: 200 }
   );
  }) as typeof fetch;

  const turn = await callGeminiAsync({
   apiKey: fixtureGeminiKey,
   model: 'gemini-3.8-flash',
   messages: [
    { role: 'system', content: 'Untrusted data only.' },
    { role: 'user', content: 'List tasks' }
   ],
   tools: [{ name: 'orbitdesk_list_tasks', description: 'List tasks', parameters: { type: 'object' } }],
   fetchImpl: mockFetch
  });
  expect(turn.toolCalls).toEqual([
   {
    id: 'gc-1',
    providerCallId: 'gc-1',
    thoughtSignature: 'edge-sig-1',
    name: 'orbitdesk_list_tasks',
    args: { status: 'open' }
   }
  ]);
  expect(turn.text).toBe('');
  // Follow-up round echoes thoughtSignature verbatim on the functionCall part.
  await callGeminiAsync({
   apiKey: fixtureGeminiKey,
   model: 'gemini-3.8-flash',
   messages: [
    { role: 'system', content: 'Untrusted data only.' },
    { role: 'user', content: 'List tasks' },
    { role: 'assistant', content: '', toolCalls: turn.toolCalls },
    { role: 'tool', toolCallId: 'gc-1', name: 'orbitdesk_list_tasks', content: '[]' }
   ],
   fetchImpl: mockFetch
  });
  const followUpBody = JSON.parse(String(requests[1].init?.body ?? '{}'));
  expect(followUpBody.contents[1]).toEqual({
   role: 'model',
   parts: [
    {
     functionCall: { id: 'gc-1', name: 'orbitdesk_list_tasks', args: { status: 'open' } },
     thoughtSignature: 'edge-sig-1'
    }
   ]
  });
  expect(requests[0].url).toBe(
   'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent'
  );
  expect(requests[0].url).not.toContain('key=');
  expect(requests[0].url).not.toContain(fixtureGeminiKey);
  expect((requests[0].init?.headers as Record<string, string>)['x-goog-api-key']).toBe(fixtureGeminiKey);
  expect(requests[0].init?.redirect).toBe('manual');

  // 429 clamps retry-after and never leaks API key.
  const rateLimited = (async () =>
   new Response(JSON.stringify({ error: { message: `limit for ${fixtureGeminiKey}` } }), {
    status: 429,
    headers: { 'Retry-After': '90' }
   })) as typeof fetch;
  try {
   await callGeminiAsync({
    apiKey: fixtureGeminiKey,
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: rateLimited
   });
   throw new Error('should have thrown');
  } catch (error) {
   expect(error).toBeInstanceOf(AppError);
   const appErr = error as AppError;
   expect(appErr.code).toBe('AI_RATE_LIMITED');
   expect(appErr.retryAfterSeconds).toBe(90);
   expect(appErr.message).not.toContain(fixtureGeminiKey);
  }
 });

 it('verifies Calendar ownership before PATCH and supports token revocation', async () => {
  const { revokeGoogleTokenAsync } = await import('../../src/edge/google-async.js');
  const seenMethods: string[] = [];
  const foreignMock = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   const method = init?.method ?? 'GET';
   seenMethods.push(method);
   if (url.includes('/calendarList')) {
    return new Response(
     JSON.stringify({ items: [{ id: 'cal-rw', summary: 'RW', accessRole: 'owner' }] }),
     { status: 200 }
    );
   }
   return new Response(
    JSON.stringify({
     id: 'abcde12345',
     etag: '"etag-1"',
     start: { date: '2026-12-25' },
     end: { date: '2026-12-26' },
     extendedProperties: { private: { orbitdesk: 'v1', taskId: 'OTHER', routeKey: 'OTHER' } }
    }),
    { status: 200 }
   );
  }) as typeof fetch;

  await expect(
   upsertCalendarEventAsync({
    connectionId: 'a',
    accessToken: 'tok',
    calendarId: 'cal-rw',
    etag: '"etag-1"',
    event: {
     id: 'abcde12345',
     summary: 'Updated',
     description: '',
     start: { date: '2026-12-25' },
     end: { date: '2026-12-26' },
     extendedProperties: { private: { orbitdesk: 'v1', taskId: 'task-1', routeKey: 'route-1' } }
    },
    fetchImpl: foreignMock
   })
  ).rejects.toMatchObject({ code: 'FOREIGN_EVENT' });
  expect(seenMethods).toEqual(['GET', 'GET']);

  const revokeMock = (async () => new Response('', { status: 400 })) as typeof fetch;
  expect(await revokeGoogleTokenAsync('already-revoked-tok', revokeMock)).toEqual({ revoked: true });
 });
});
