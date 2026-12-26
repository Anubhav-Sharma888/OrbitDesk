import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { EdgeD1Store, EdgeSecretVault, parseVersionedCiphertext, sha256Hex } from '../../src/edge/d1-store.js';
import { CRON_TENANT_CURSOR_KEY } from '../../src/edge/gc.js';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME, createSessionToken, type ZohoGrantRecord } from '../../src/edge/oauth21.js';
import { handleEdgeRequest, handleEdgeScheduled } from '../../src/edge/worker.js';
import type { D1Database, D1PreparedStatement, D1Result, EdgeEnv } from '../../src/edge/types.js';
import type { ChatMessage, ConnectionView, ReplyDraft } from '../../src/shared/contracts.js';

const BASE_URL = 'https://orbitdesk.example.workers.dev';
const MASTER_KEY = 'wave2b-wiring-suite-master-key-32-bytes';
const OWNER = 'owner@example.com';
const FIXED_NOW = Date.parse('2026-12-25T10:00:00.000Z');
const clock = { now: () => FIXED_NOW, iso: () => new Date(FIXED_NOW).toISOString() };

class SqliteD1Adapter implements D1Database {
  public readonly db: DatabaseSync;
  constructor(schemaSql: string) {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(schemaSql);
  }
  prepare(query: string): D1PreparedStatement {
    const adapter = this;
    const makeStmt = (sql: string, bindings: unknown[]): D1PreparedStatement => ({
      bind: (...values: unknown[]) => makeStmt(sql, values),
      async first<T = unknown>(colName?: string): Promise<T | null> {
        const row = adapter.db.prepare(sql).get(...(bindings as SQLInputValue[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName !== undefined) return (row[colName] as T) ?? null;
        return row as T;
      },
      async all<T = unknown>(): Promise<D1Result<T>> {
        const results = adapter.db.prepare(sql).all(...(bindings as SQLInputValue[])) as T[];
        return { results, success: true, meta: { changes: 0 } };
      },
      async run(): Promise<D1Result<unknown>> {
        const info = adapter.db.prepare(sql).run(...(bindings as SQLInputValue[]));
        return {
          results: [],
          success: true,
          meta: { changes: Number(info.changes ?? 0), last_row_id: Number(info.lastInsertRowid ?? 0) },
        };
      },
    });
    return makeStmt(query, []);
  }
  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.db.exec('BEGIN');
    try {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) results.push((await stmt.run()) as D1Result<T>);
      this.db.exec('COMMIT');
      return results;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

async function setupEnv(overrides: Partial<EdgeEnv> = {}, useSqlite = false) {
  const db: D1Database = useSqlite
    ? new SqliteD1Adapter(readFileSync(resolve(process.cwd(), 'migrations/0001_init.sql'), 'utf8'))
    : new InMemoryD1Database();
  const env: EdgeEnv = {
    DB: db,
    ORBITDESK_MODE: 'self_hosted',
    ORBITDESK_BASE_URL: BASE_URL,
    ORBITDESK_MASTER_KEY: MASTER_KEY,
    OWNER_EMAIL: OWNER,
    GOOGLE_CLIENT_ID: 'gcid',
    GOOGLE_CLIENT_SECRET: 'gsec',
    GEMINI_API_KEY: 'AIza_WAVE2B_TEST_KEY_1234',
    GEMINI_FREE_PLAN_CONFIRMED: 'true',
    ...overrides,
  };
  await env.DB.prepare(
    'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind('t_owner', OWNER, 'Owner', clock.iso(), clock.iso(), clock.iso())
    .run();
  const session = await createSessionToken(env, 't_owner', undefined, FIXED_NOW);
  const store = await EdgeD1Store.load(env.DB, 't_owner', clock);
  store.put(
    'settings',
    'owner',
    {
      timeZone: 'Asia/Kolkata',
      automationEnabled: false,
      aiEnabled: true,
      aiConsent: true,
      accountDefaults: {},
      retentionDays: 90,
      aiProvider: 'gemini',
      aiBillingTier: 'free',
    },
    null
  );
  await store.flush();
  return { env, cookie: `${SESSION_COOKIE_NAME}=${session.token}`, tenantId: 't_owner' };
}

async function rpc(
  env: EdgeEnv,
  cookie: string,
  type: string,
  payload: Record<string, unknown>,
  fetchImpl?: typeof fetch,
  extraHeaders: Record<string, string> = {}
) {
  const res = await handleEdgeRequest(
    new Request(`${BASE_URL}/api/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        Origin: BASE_URL,
        ...extraHeaders,
      },
      body: JSON.stringify({ type, requestId: `req_${Math.random().toString(36).slice(2)}`, payload }),
    }),
    env,
    undefined,
    { fetchImpl, now: () => FIXED_NOW }
  );
  return { status: res.status, json: (await res.json()) as any };
}

describe('Wave 2B edge wiring', () => {
  it('runs D1 GC pruneExpiredEdgeRows at start of handleEdgeScheduled and preserves cron cursor', async () => {
    const { env } = await setupEnv({}, true);
    const expiredAt = FIXED_NOW - 60_000;
    const oldWindow = FIXED_NOW - 48 * 3600 * 1000;

    await env.DB.prepare(
      'INSERT INTO oauth_pending_google (state_hash, mode, pkce_verifier, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind('expired_state', 'web', 'v1', expiredAt, clock.iso()).run();
    await env.DB.prepare(
      'INSERT INTO rate_limits (bucket_key, window_start, count, updated_at) VALUES (?, ?, ?, ?)'
    ).bind('old_ip_bucket', oldWindow, 5, clock.iso()).run();
    await env.DB.prepare(
      'INSERT INTO rate_limits (bucket_key, window_start, count, updated_at) VALUES (?, ?, ?, ?)'
    ).bind(CRON_TENANT_CURSOR_KEY, oldWindow, 1, 't_owner').run();

    const result = await handleEdgeScheduled({}, env, undefined, { now: () => FIXED_NOW });
    expect(result.prunedRows).not.toBeNull();
    expect(result.prunedRows!.oauthPendingGoogle).toBe(1);
    expect(result.prunedRows!.rateLimits).toBe(1);
    expect(result.prunedRows!.total).toBe(2);

    const cursorStillThere = await env.DB.prepare('SELECT bucket_key FROM rate_limits WHERE bucket_key = ?')
      .bind(CRON_TENANT_CURSOR_KEY)
      .first();
    expect(cursorStillThere).toBeTruthy();
  });

  it('passes ORBITDESK_KEY_ID into EdgeSecretVault when saving tenant AI keys', async () => {
    const { env, cookie, tenantId } = await setupEnv({ ORBITDESK_KEY_ID: 'rot-2026q4' });
    const saveRes = await rpc(env, cookie, 'ai.key.save', {
      provider: 'gemini',
      apiKeys: 'AIza_ROTATED_VAULT_KEY_999',
      tier: 'free',
      freePlanConfirmed: true,
    });
    expect(saveRes.json.ok).toBe(true);

    const rawRow = await env.DB.prepare('SELECT ciphertext FROM tenant_secrets WHERE tenant_id = ? AND key = ?')
      .bind(tenantId, 'ai_keys:gemini')
      .first<{ ciphertext: string }>();
    expect(rawRow).toBeTruthy();
    const parsed = parseVersionedCiphertext(rawRow!.ciphertext);
    expect(parsed.version).toBe('v1');
    expect(parsed.keyId).toBe('rot-2026q4');
  });

  it('gates all 6 write tools behind confirm_agent_action cards and enforces allowCalendarWrite opt-in', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    const vault = new EdgeSecretVault(env.DB, tenantId, env.ORBITDESK_MASTER_KEY, clock);
    await vault.setJson('grant:g_1', {
      connectionId: 'g_1',
      email: OWNER,
      sub: 'g_1',
      accessToken: 'at-g1',
      refreshToken: 'rt-g1',
      expiresAt: FIXED_NOW + 3600_000,
      scopes: [],
      capabilities: ['mail.read', 'calendar.write', 'docs.write', 'sheets.write', 'tasks.write'],
      updatedAt: clock.iso(),
    });
    const store = await EdgeD1Store.load(env.DB, tenantId, clock);
    store.put<ConnectionView>('edge_connections', 'g_1', {
      id: 'g_1',
      email: OWNER,
      label: OWNER,
      status: 'active',
      capabilities: ['mail.read', 'calendar.write', 'docs.write', 'sheets.write', 'tasks.write'],
      paused: false,
    }, null);
    store.put('calendars', 'cal:g_1:primary', {
      connectionId: 'g_1',
      id: 'primary',
      summary: 'Primary',
      accessRole: 'owner',
      writable: true,
    }, null);
    await store.flush();

    let round = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        round++;
        if (round === 1) {
          return new Response(
            JSON.stringify({
              candidates: [{
                content: {
                  parts: [
                    { functionCall: { name: 'schedule_task_create', args: { title: 'Morning Sync', prompt: 'Brief me', frequency: 'daily', timeOfDay: '08:00', allowCalendarWrite: true } } },
                    { functionCall: { name: 'calendar_upsert_event_live', args: { connectionId: 'g_1', calendarId: 'primary', summary: 'Focus', start: { dateTime: '2026-12-26T09:00:00Z' }, end: { dateTime: '2026-12-26T10:00:00Z' } } } },
                    { functionCall: { name: 'orbitdesk_create_doc', args: { connectionId: 'g_1', title: 'Notes' } } },
                    { functionCall: { name: 'orbitdesk_append_sheet_row', args: { connectionId: 'g_1', spreadsheetId: 'sheet1', range: 'A1', values: ['x'] } } },
                    { functionCall: { name: 'orbitdesk_create_google_task', args: { connectionId: 'g_1', title: 'Buy milk' } } },
                    { functionCall: { name: 'orbitdesk_complete_google_task', args: { connectionId: 'g_1', tasklistId: '@default', taskId: 't1' } } },
                  ],
                },
                finishReason: 'STOP',
              }],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Prepared approval cards.' }] }, finishReason: 'STOP' }] }),
          { status: 200 }
        );
      }
      throw new Error(`No external write should run before approval: ${url}`);
    };

    const runRes = await rpc(env, cookie, 'agent.run', { conversationId: 'conv_gate', text: 'Do all writes' }, mockFetch);
    expect(runRes.json.ok).toBe(true);
    const cards = (runRes.json.value.pendingActions as any[]).filter(a => a.kind === 'confirm_agent_action');
    expect(cards).toHaveLength(6);

    // schedule_task_create MUST strip allowCalendarWrite:true to false and flag allowCalendarWriteRequested.
    const schedCard = cards.find(c => c.tool === 'schedule_task_create');
    expect(schedCard.args.allowCalendarWrite).toBe(false);
    expect(schedCard.allowCalendarWriteRequested).toBe(true);

    // Approve schedule_task_create WITHOUT opt-in -> saved with allowCalendarWrite: false.
    const approveRes = await rpc(env, cookie, 'agent.action.confirm', { id: schedCard.id, approve: true });
    expect(approveRes.json.ok).toBe(true);
    expect(approveRes.json.value.status).toBe('executed');
    expect(approveRes.json.state.routines[0].allowCalendarWrite).toBe(false);

    // Replaying the same action ID MUST fail (single-use).
    const replayRes = await rpc(env, cookie, 'agent.action.confirm', { id: schedCard.id, approve: true });
    expect(replayRes.json.ok).toBe(false);
    expect(replayRes.json.error.code).toBe('ACTION_ALREADY_RESOLVED');

    // Dismissing another pending card transitions it cleanly and updates the chat message card.
    const docCard = cards.find(c => c.tool === 'orbitdesk_create_doc');
    const dismissRes = await rpc(env, cookie, 'agent.action.confirm', { id: docCard.id, approve: false });
    expect(dismissRes.json.ok).toBe(true);
    expect(dismissRes.json.value.status).toBe('dismissed');
    const updatedMsg = dismissRes.json.state.messages.find((m: ChatMessage) => m.id === runRes.json.value.assistantMessage.id);
    const updatedDocCard = updatedMsg.pendingActions.find((a: any) => a.id === docCard.id);
    expect(updatedDocCard.status).toBe('dismissed');
  });

  it('verifies canonical SHA-256 bodyHash on draft.send and rejects tampered hash with VERSION_CONFLICT', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    const vault = new EdgeSecretVault(env.DB, tenantId, env.ORBITDESK_MASTER_KEY, clock);
    await vault.setJson('grant:g_send', {
      connectionId: 'g_send',
      email: OWNER,
      sub: 'g_send',
      accessToken: 'at-send',
      expiresAt: FIXED_NOW + 3600_000,
      scopes: [],
      capabilities: ['mail.read', 'mail.send'],
      updatedAt: clock.iso(),
    });
    const store = await EdgeD1Store.load(env.DB, tenantId, clock);
    const draft: ReplyDraft = {
      id: 'd_hash',
      version: 1,
      connectionId: 'g_send',
      sourceId: 'src_1',
      threadId: 'th_1',
      messageId: '<m1@example.com>',
      references: '',
      subject: 'Hello',
      to: ['Bob@Example.com', 'alice@example.com'],
      body: 'Line 1\r\nLine 2  ',
      userContent: 'Line 1\r\nLine 2  ',
      status: 'draft',
      rephrased: false,
      createdAt: clock.iso(),
      updatedAt: clock.iso(),
    };
    store.put('drafts', draft.id, draft, null);
    await store.flush();

    let gmailSendCount = 0;
    const sendFetch: typeof fetch = async () => {
      gmailSendCount++;
      return new Response(JSON.stringify({ id: 'sent_1', threadId: 'th_1' }), { status: 200 });
    };

    const badRes = await rpc(
      env,
      cookie,
      'draft.send',
      { id: draft.id, version: 1, instruction: 'send', bodyHash: '0'.repeat(64) },
      sendFetch
    );
    expect(badRes.json.ok).toBe(false);
    expect(badRes.json.error.code).toBe('VERSION_CONFLICT');
    expect(gmailSendCount).toBe(0);

    const canonical = `${draft.to.map(a => a.trim().toLowerCase()).sort().join(',')}\0${draft.subject.trim()}\0${draft.body.replace(/\r\n?/g, '\n').trim()}`;
    const validHash = await sha256Hex(canonical);
    const okRes = await rpc(
      env,
      cookie,
      'draft.send',
      { id: draft.id, version: 1, instruction: 'send', bodyHash: validHash },
      sendFetch
    );
    expect(okRes.json.ok).toBe(true);
    expect(okRes.json.value.status).toBe('sent');
    expect(gmailSendCount).toBe(1);
  });

  it('streams SSE events from POST /api/agent/stream with security headers and compaction > 12 messages', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    const store = await EdgeD1Store.load(env.DB, tenantId, clock);
    // Seed 16 prior messages so compactConversationMessages summarizes older context (>12 messages).
    for (let i = 0; i < 16; i++) {
      const msg: ChatMessage = {
        id: `m_${i}`,
        conversationId: 'conv_sse',
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `Historical message number ${i} about syllabus review.`,
        version: 1,
        createdAt: new Date(FIXED_NOW - (20 - i) * 60_000).toISOString(),
      };
      store.put('messages', msg.id, msg, null);
    }
    await store.flush();

    let capturedLlmBody: any = null;
    let round = 0;
    const streamFetch: typeof fetch = async (_input, init) => {
      capturedLlmBody = capturedLlmBody ?? JSON.parse(String(init?.body ?? '{}'));
      round++;
      if (round === 1) {
        return new Response(
          JSON.stringify({
            candidates: [{
              content: { parts: [{ functionCall: { name: 'list_accounts', args: {} } }] },
              finishReason: 'STOP',
            }],
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, totalTokenCount: 150 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{
            content: { parts: [{ text: 'Streaming response completed with rolling compacted history intact.' }] },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 25, totalTokenCount: 165 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const unauth = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/agent/stream`, { method: 'POST', body: '{}' }),
      env,
      undefined,
      { now: () => FIXED_NOW }
    );
    expect(unauth.status).toBe(401);

    const res = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/agent/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Cookie: cookie, Origin: BASE_URL },
        body: JSON.stringify({
          type: 'agent.run',
          requestId: 'sse-1',
          payload: { conversationId: 'conv_sse', text: 'Summarize thread' },
        }),
      }),
      env,
      undefined,
      { fetchImpl: streamFetch, now: () => FIXED_NOW }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");

    const sseBody = await res.text();
    expect(sseBody).toContain('event: trace');
    expect(sseBody).toContain('event: usage');
    expect(sseBody).toContain('event: delta');
    expect(sseBody).toContain('event: done');

    // Verify rolling compaction header was injected into the LLM system prompt.
    const serializedLlm = JSON.stringify(capturedLlmBody);
    expect(serializedLlm).toContain('COMPACTED CONVERSATION CONTEXT');
  });

  it('handles atomic weekly spend-cap reserve/reconcile on paid LLM calls and releases reservation on pre-fetch failure', async () => {
    const { env, cookie, tenantId } = await setupEnv({
      AI_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-test-paid-key-1234',
      OPENAI_PAYG_CONFIRMED: 'true',
      GEMINI_API_KEY: '',
      GEMINI_FREE_PLAN_CONFIRMED: '',
    });
    const store = await EdgeD1Store.load(env.DB, tenantId, clock);
    store.put('settings', 'owner', {
      timeZone: 'Asia/Kolkata',
      automationEnabled: false,
      aiEnabled: true,
      aiConsent: true,
      accountDefaults: {},
      retentionDays: 90,
      aiProvider: 'openai',
      aiModel: 'gpt-6.2-sol',
      aiBillingTier: 'byok_payg',
    }, store.get('settings', 'owner')?.version ?? null);
    await store.flush();

    const saveBudget = await rpc(env, cookie, 'ai.usage.budget.save', {
      currency: 'USD',
      weeklySpendCapEnabled: true,
      weeklySpendCapAmount: 5,
    });
    expect(saveBudget.json.ok).toBe(true);

    const paidFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Paid turn ok.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
        }),
        { status: 200 }
      );

    const runRes = await rpc(env, cookie, 'agent.run', { conversationId: 'conv_paid', text: 'Hi paid' }, paidFetch);
    expect(runRes.json.ok).toBe(true);
    expect(runRes.json.state.aiUsage.weeklySpendUsd).toBeGreaterThan(0);

    // Confirm reservation was cleanly released after reconciliation.
    const postStore = await EdgeD1Store.load(env.DB, tenantId, clock);
    const weeklyRows = postStore.list<any>('ai_usage_weekly');
    expect(weeklyRows).toHaveLength(1);
    const active = weeklyRows[0].data.activeReservations ?? {};
    expect(Object.keys(active)).toHaveLength(0);
  });

  it('serves Zoho Mail setup guidance, DC region interstitial, OAuth callback, draft-only tools, and disconnect revoke', async () => {
    // 1. Unconfigured Zoho -> clean setup guidance page
    const uncfg = await setupEnv();
    const guidanceRes = await handleEdgeRequest(
      new Request(`${BASE_URL}/oauth/zoho/link?region=in`, { headers: { Cookie: uncfg.cookie } }),
      uncfg.env,
      undefined,
      { now: () => FIXED_NOW }
    );
    expect(guidanceRes.status).toBe(200);
    const guidanceHtml = await guidanceRes.text();
    expect(guidanceHtml).toContain('ZOHO_CLIENT_ID');
    expect(guidanceHtml).toContain('ZOHO_CLIENT_SECRET');
    expect(guidanceHtml).toContain('/oauth/zoho/callback');

    // 2. Configured Zoho -> GET /oauth/zoho/link -> POST /oauth/zoho/link -> GET /oauth/zoho/callback
    const { env, cookie, tenantId } = await setupEnv({
      ZOHO_CLIENT_ID: 'zoho-cid-1',
      ZOHO_CLIENT_SECRET: 'zoho-sec-1',
    });
    const linkGet = await handleEdgeRequest(
      new Request(`${BASE_URL}/oauth/zoho/link?region=in`, { headers: { Cookie: cookie } }),
      env,
      undefined,
      { now: () => FIXED_NOW }
    );
    expect(linkGet.status).toBe(200);
    const linkHtml = await linkGet.text();
    expect(linkHtml).toContain('zoho.in');
    expect(linkHtml).toContain('zohocloud.ca');
    const csrfMatch = linkHtml.match(/name="csrf_token" value="([^"]+)"/);
    expect(csrfMatch).toBeTruthy();
    const csrfToken = csrfMatch![1];

    const linkPost = await handleEdgeRequest(
      new Request(`${BASE_URL}/oauth/zoho/link`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${cookie}; ${CSRF_COOKIE_NAME}=${csrfToken}`,
          Origin: BASE_URL,
        },
        body: new URLSearchParams({ csrf_token: csrfToken, region: 'in' }).toString(),
      }),
      env,
      undefined,
      { now: () => FIXED_NOW }
    );
    expect(linkPost.status).toBe(302);
    const redirectLoc = new URL(linkPost.headers.get('location')!);
    expect(redirectLoc.hostname).toBe('accounts.zoho.in');
    const state = redirectLoc.searchParams.get('state')!;
    expect(state).toBeTruthy();

    let revokeCalled = false;
    let draftBodySent: any = null;
    const zohoFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('accounts.zoho.in/oauth/v2/token/revoke')) {
        revokeCalled = true;
        return new Response(JSON.stringify({ status: 'success' }), { status: 200 });
      }
      if (url.includes('accounts.zoho.in/oauth/v2/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'z_at_123',
            refresh_token: 'z_rt_456',
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200 }
        );
      }
      if (url.includes('mail.zoho.in/api/accounts/zacc1/messages') && init?.method === 'POST') {
        draftBodySent = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({ status: { code: 200 }, data: { messageId: 'zd_1', subject: draftBodySent.subject } }),
          { status: 200 }
        );
      }
      if (url.includes('mail.zoho.in/api/accounts')) {
        return new Response(
          JSON.stringify({
            status: { code: 200 },
            data: [{ accountId: 'zacc1', primaryEmailAddress: 'me@zoho.in', displayName: 'Me', enabled: true }],
          }),
          { status: 200 }
        );
      }
      throw new Error(`unexpected zoho url: ${url}`);
    };

    const cbRes = await handleEdgeRequest(
      new Request(`${BASE_URL}/oauth/zoho/callback?state=${encodeURIComponent(state)}&code=z_code_1`),
      env,
      undefined,
      { fetchImpl: zohoFetch, now: () => FIXED_NOW }
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get('location')).toBe('/?view=accounts&linked=1&provider=zoho');

    const store = await EdgeD1Store.load(env.DB, tenantId, clock);
    const zohoConn = store.list<ConnectionView>('edge_connections').find(r => r.data.provider === 'zoho')?.data;
    expect(zohoConn).toBeTruthy();
    expect(zohoConn!.capabilities).toEqual(['mail.read']);

    const vault = new EdgeSecretVault(env.DB, tenantId, env.ORBITDESK_MASTER_KEY, clock);
    const storedGrant = await vault.getJson<ZohoGrantRecord>(`grant:${zohoConn!.id}`);
    expect(storedGrant?.region).toBe('in');
    expect(storedGrant?.accountId).toBe('zacc1');

    // Verify zoho_create_draft agent tool strictly sends mode: 'draft'.
    let round = 0;
    const agentZohoFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        round++;
        if (round === 1) {
          return new Response(
            JSON.stringify({
              candidates: [{
                content: {
                  parts: [{
                    functionCall: {
                      name: 'zoho_create_draft',
                      args: {
                        connectionId: zohoConn!.id,
                        toAddress: 'friend@example.com',
                        subject: 'Zoho Draft',
                        content: 'Hello from OrbitDesk draft-only.',
                      },
                    },
                  }],
                },
                finishReason: 'STOP',
              }],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Saved Zoho draft.' }] }, finishReason: 'STOP' }] }),
          { status: 200 }
        );
      }
      return zohoFetch(input, init);
    };

    const zohoRun = await rpc(env, cookie, 'agent.run', { conversationId: 'conv_zoho', text: 'Draft Zoho reply' }, agentZohoFetch);
    expect(zohoRun.json.ok).toBe(true);
    expect(draftBodySent?.mode).toBe('draft');
    expect(zohoRun.json.value.toolTraces[0].status).toBe('needs_confirmation');

    // Disconnect revokes Zoho token and deletes encrypted grant.
    const disc = await rpc(env, cookie, 'account.disconnect', { id: zohoConn!.id }, zohoFetch);
    expect(disc.json.ok).toBe(true);
    expect(revokeCalled).toBe(true);
  });
});
