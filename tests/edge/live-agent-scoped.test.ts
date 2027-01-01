import { describe, expect, it } from 'vitest';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { EdgeD1Store, EdgeSecretVault } from '../../src/edge/d1-store.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../../src/edge/oauth21.js';
import { handleEdgeRequest } from '../../src/edge/worker.js';
import { ExportService } from '../../src/storage/exports.js';
import { MAX_RAW_ATTACHMENT_BYTES } from '../../src/edge/attachments.js';
import { callUniversalAiSingleKeyAsync } from '../../src/edge/google-async.js';
import { AppError } from '../../src/shared/contracts.js';
import type { EdgeEnv, GoogleGrantRecord } from '../../src/edge/types.js';
import type {
  AgentPendingAction,
  CalendarView,
  ChatMessage,
  ConnectionView,
  Conversation,
  ReplyDraft,
  Task,
} from '../../src/shared/contracts.js';

const BASE_URL = 'https://workenvoy.example.workers.dev';
const MASTER_KEY = 'live-agent-scoped-suite-master-key-32b';
const OWNER = 'owner@example.com';
const COMPOSE_SCOPE = 'https://www.googleapis.com/auth/gmail.compose';
const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const READ_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const FIXED_NOW = Date.parse('2026-12-22T12:00:00.000Z');

const clock = { now: () => FIXED_NOW, iso: () => new Date(FIXED_NOW).toISOString() };

async function setupEnv(overrides: Partial<EdgeEnv> = {}) {
  const env: EdgeEnv = {
    DB: new InMemoryD1Database(),
    WORKENVOY_MODE: 'self_hosted',
    WORKENVOY_BASE_URL: BASE_URL,
    WORKENVOY_MASTER_KEY: MASTER_KEY,
    OWNER_EMAIL: OWNER,
    GOOGLE_CLIENT_ID: 'gcid',
    GOOGLE_CLIENT_SECRET: 'gsec',
    GEMINI_API_KEY: 'AIza_TEST_KEY_GEMINI_123456',
    GEMINI_FREE_PLAN_CONFIRMED: 'true',
    ...overrides,
  };
  const iso = new Date(FIXED_NOW).toISOString();
  await env.DB.prepare(
    'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind('t_owner', OWNER, 'Owner', iso, iso, iso)
    .run();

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

  const session = await createSessionToken(env, 't_owner', undefined, FIXED_NOW);
  return { env, cookie: `${SESSION_COOKIE_NAME}=${session.token}`, tenantId: 't_owner' };
}

async function seedConnection(
  env: EdgeEnv,
  tenantId: string,
  connId: string,
  email: string,
  capabilities: ConnectionView['capabilities'],
  options: { scopes?: string[]; expiresAt?: number; paused?: boolean; status?: ConnectionView['status'] } = {}
) {
  const iso = new Date(FIXED_NOW).toISOString();
  const vault = new EdgeSecretVault(env.DB, tenantId, env.WORKENVOY_MASTER_KEY);
  const grant: GoogleGrantRecord = {
    connectionId: connId,
    email,
    sub: connId,
    accessToken: `at-${connId}`,
    refreshToken: `rt-${connId}`,
    expiresAt: options.expiresAt ?? FIXED_NOW + 3600_000,
    scopes: options.scopes ?? [READ_SCOPE],
    capabilities,
    updatedAt: iso,
  };
  await vault.setJson(`grant:${connId}`, grant);
  const store = await EdgeD1Store.load(env.DB, tenantId, clock);
  store.put<ConnectionView>(
    'edge_connections',
    connId,
    {
      id: connId,
      email,
      label: email,
      status: options.status ?? 'active',
      capabilities,
      paused: options.paused ?? false,
      backgroundReady: true,
    },
    null
  );
  await store.flush();
}

async function seedCalendar(env: EdgeEnv, tenantId: string, cal: CalendarView) {
  const store = await EdgeD1Store.load(env.DB, tenantId, clock);
  store.put<CalendarView>('calendars', `cal:${cal.connectionId}:${cal.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`, cal, null);
  await store.flush();
}

async function seedTask(env: EdgeEnv, tenantId: string, task: Task) {
  const store = await EdgeD1Store.load(env.DB, tenantId, clock);
  store.put<Task>('tasks', task.id, task, null);
  await store.flush();
}

async function rpcCall(
  env: EdgeEnv,
  cookie: string,
  type: string,
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch
): Promise<any> {
  const res = await handleEdgeRequest(
    new Request(`${BASE_URL}/api/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
      body: JSON.stringify({ type, requestId: `req_${Math.random().toString(36).slice(2)}`, payload }),
    }),
    env,
    undefined,
    { fetchImpl, now: () => FIXED_NOW }
  );
  return res.json();
}

function geminiTextResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

function geminiToolCallsResponse(calls: { name: string; args: Record<string, unknown> }[]): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            role: 'model',
            parts: calls.map(c => ({ functionCall: { name: c.name, args: c.args } })),
          },
          finishReason: 'STOP',
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

describe('Scoped live edge agent loop, subrequest budget & draft divergence guard', () => {
  it('enforcesFailClosedAccountScopingAcrossAllTools', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    await seedConnection(env, tenantId, 'accA', 'a@example.com', ['mail.read', 'drive.read', 'calendar.read', 'calendar.write']);
    await seedConnection(env, tenantId, 'accB', 'b@example.com', ['mail.read', 'drive.read', 'calendar.read', 'calendar.write']);
    await seedCalendar(env, tenantId, {
      connectionId: 'accA',
      id: 'cal_a',
      summary: 'Calendar A',
      accessRole: 'owner',
      writable: true,
    });
    await seedCalendar(env, tenantId, {
      connectionId: 'accB',
      id: 'cal_b',
      summary: 'Calendar B',
      accessRole: 'owner',
      writable: true,
    });
    await seedTask(env, tenantId, {
      id: 'task_a',
      version: 1,
      title: 'Task from A',
      notes: '',
      status: 'open',
      kind: 'gmail',
      officialDue: { kind: 'unknown' },
      sourceRefs: [{ connectionId: 'accA', type: 'gmail', id: 'm_a' }],
      confidence: 'clear',
      createdAt: clock.iso(),
      updatedAt: clock.iso(),
    });
    await seedTask(env, tenantId, {
      id: 'task_b',
      version: 1,
      title: 'Secret Task from B',
      notes: '',
      status: 'open',
      kind: 'gmail',
      officialDue: { kind: 'unknown' },
      sourceRefs: [{ connectionId: 'accB', type: 'gmail', id: 'm_b' }],
      confidence: 'clear',
      createdAt: clock.iso(),
      updatedAt: clock.iso(),
    });

    const llmRequests: any[] = [];
    const googleRequests: { url: string; auth: string }[] = [];
    let llmRound = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        llmRequests.push(JSON.parse(String(init?.body ?? '{}')));
        llmRound++;
        if (llmRound === 1) {
          return geminiToolCallsResponse([
            { name: 'gmail_read_live', args: { connectionId: 'accB', messageId: 'secret_msg' } },
            { name: 'workenvoy_search_drive', args: { connectionId: 'accB', q: 'secret' } },
            { name: 'workenvoy_search_drive', args: { q: 'allowed' } },
            {
              name: 'calendar_upsert_event_live',
              args: {
                connectionId: 'accB',
                calendarId: 'cal_b',
                summary: 'Forbidden',
                start: { dateTime: '2026-12-23T10:00:00Z' },
                end: { dateTime: '2026-12-23T11:00:00Z' },
              },
            },
            { name: 'list_accounts', args: {} },
            { name: 'list_calendars', args: {} },
            { name: 'list_tasks', args: {} },
          ]);
        }
        return geminiTextResponse('Scoped check complete.');
      }
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      googleRequests.push({ url, auth });
      if (url.includes('googleapis.com/drive/v3/files')) {
        return new Response(JSON.stringify({ files: [{ id: 'f1', name: 'A Notes' }] }), { status: 200 });
      }
      return new Response(`unexpected ${url}`, { status: 500 });
    };

    const res = await rpcCall(
      env,
      cookie,
      'agent.run',
      { conversationId: 'conv_scope_1', text: 'Check everything', allowedConnectionIds: ['accA'] },
      mockFetch
    );
    expect(res.ok).toBe(true);

    // Tool declarations must remove old D1-only tools and expose the 7 new live tools.
    const declNames = llmRequests[0].tools[0].functionDeclarations.map((d: any) => d.name);
    expect(declNames).not.toContain('list_sources');
    expect(declNames).not.toContain('create_reply_draft');
    expect(declNames).not.toContain('add_to_calendar');
    for (const toolName of [
      'gmail_list_live',
      'gmail_read_live',
      'gmail_read_attachment',
      'gmail_create_draft',
      'classroom_list_live',
      'calendar_list_events_live',
      'calendar_upsert_event_live',
    ]) {
      expect(declNames).toContain(toolName);
    }

    // Zero Google requests may ever use accB token.
    expect(googleRequests.some(r => r.auth.includes('at-accB'))).toBe(false);
    // Drive search with omitted connectionId must strictly pick accA.
    expect(googleRequests.some(r => r.url.includes('/drive/v3/files') && r.auth === 'Bearer at-accA')).toBe(true);

    const traces = res.value.toolTraces as any[];
    expect(traces[0].status).toBe('error'); // gmail_read_live(accB)
    expect(traces[1].status).toBe('error'); // workenvoy_search_drive(accB)
    expect(traces[2].status).toBe('ok'); // workenvoy_search_drive(omitted -> accA)
    expect(traces[3].status).toBe('error'); // calendar_upsert_event_live(accB)

    // Verify tool response payloads sent back to Gemini contain zero accB records.
    const round2FnResponses = llmRequests[1].contents
      .flatMap((c: any) => c.parts ?? [])
      .filter((p: any) => p.functionResponse)
      .map((p: any) => p.functionResponse);
    const listAccountsResp = JSON.stringify(round2FnResponses.find((r: any) => r.name === 'list_accounts').response);
    const listCalendarsResp = JSON.stringify(round2FnResponses.find((r: any) => r.name === 'list_calendars').response);
    const listTasksResp = JSON.stringify(round2FnResponses.find((r: any) => r.name === 'list_tasks').response);
    expect(listAccountsResp).toContain('accA');
    expect(listAccountsResp).not.toContain('accB');
    expect(listCalendarsResp).toContain('cal_a');
    expect(listCalendarsResp).not.toContain('cal_b');
    expect(listTasksResp).toContain('task_a');
    expect(listTasksResp).not.toContain('task_b');

    // Now pass allowedConnectionIds: [] and verify persistence + zero data from any Google account.
    googleRequests.length = 0;
    llmRound = 0;
    const emptyFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        llmRequests.push(JSON.parse(String(init?.body ?? '{}')));
        llmRound++;
        if (llmRound === 1) {
          return geminiToolCallsResponse([
            { name: 'list_accounts', args: {} },
            { name: 'list_calendars', args: {} },
            { name: 'list_tasks', args: {} },
            { name: 'gmail_list_live', args: { limit: 5 } },
            { name: 'workenvoy_search_drive', args: { q: 'anything' } },
          ]);
        }
        return geminiTextResponse('No accounts in scope.');
      }
      googleRequests.push({ url, auth: new Headers(init?.headers).get('authorization') ?? '' });
      return new Response('should not be called', { status: 500 });
    };

    const emptyRes = await rpcCall(
      env,
      cookie,
      'agent.run',
      { conversationId: 'conv_scope_empty', text: 'Check nothing', allowedConnectionIds: [] },
      emptyFetch
    );
    expect(emptyRes.ok).toBe(true);
    expect(googleRequests).toHaveLength(0);

    const store = await EdgeD1Store.load(env.DB, tenantId, clock);
    const conv = store.get<Conversation>('conversations', 'conv_scope_empty');
    expect(conv?.data.allowedConnectionIds).toEqual([]);

    const emptyFnResponses = llmRequests[llmRequests.length - 1].contents
      .flatMap((c: any) => c.parts ?? [])
      .filter((p: any) => p.functionResponse)
      .map((p: any) => p.functionResponse);
    expect(emptyFnResponses.find((r: any) => r.name === 'list_accounts').response.result.accounts).toEqual([]);
    expect(emptyFnResponses.find((r: any) => r.name === 'list_calendars').response.result).toEqual([]);
    expect(emptyFnResponses.find((r: any) => r.name === 'list_tasks').response.result).toEqual([]);
    expect(emptyFnResponses.find((r: any) => r.name === 'gmail_list_live').response.result.messages).toEqual([]);
    expect(emptyFnResponses.find((r: any) => r.name === 'workenvoy_search_drive').response.result.error).toBeTruthy();

    // Omitting allowedConnectionIds on the same conversation inherits persisted [].
    llmRound = 0;
    const inheritRes = await rpcCall(
      env,
      cookie,
      'agent.run',
      { conversationId: 'conv_scope_empty', text: 'Still empty?' },
      emptyFetch
    );
    expect(inheritRes.ok).toBe(true);
    expect(googleRequests).toHaveLength(0);
  });

  it('mergesFiveAccountsWithinAgentSubrequestBudget', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    const accounts = ['acc1', 'acc2', 'acc3', 'acc4', 'acc5'];
    for (const id of accounts) {
      // Expired access token forces refresh so we can verify tokenCache caches 1 refresh per account.
      await seedConnection(env, tenantId, id, `${id}@example.com`, ['mail.read'], {
        expiresAt: FIXED_NOW - 1000,
      });
    }

    const tokenRefreshCounts = new Map<string, number>();
    const listMaxResults: number[] = [];
    const listFormats: string[] = [];
    let totalFetchCalls = 0;
    let llmRound = 0;
    const llmRequests: any[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      totalFetchCalls++;
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        llmRequests.push(JSON.parse(String(init?.body ?? '{}')));
        llmRound++;
        if (llmRound === 1) {
          return geminiToolCallsResponse([
            { name: 'gmail_list_live', args: { limit: 5 } },
            { name: 'gmail_read_live', args: { connectionId: 'acc1', messageId: 'acc1_m0' } },
          ]);
        }
        return geminiTextResponse('Merged 5 accounts.');
      }
      if (url.includes('oauth2.googleapis.com/token')) {
        const body = new URLSearchParams(String(init?.body ?? ''));
        const rt = body.get('refresh_token') ?? '';
        const accId = rt.replace(/^rt-/, '');
        tokenRefreshCounts.set(accId, (tokenRefreshCounts.get(accId) ?? 0) + 1);
        return new Response(JSON.stringify({ access_token: `fresh-${accId}`, expires_in: 3600 }), { status: 200 });
      }
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const accId = auth.replace(/^Bearer fresh-/, '');
      if (url.includes('/gmail/v1/users/me/messages?')) {
        const u = new URL(url);
        listMaxResults.push(Number(u.searchParams.get('maxResults')));
        return new Response(
          JSON.stringify({ messages: [{ id: `${accId}_m0` }, { id: `${accId}_m1` }, { id: `${accId}_m2` }] }),
          { status: 200 }
        );
      }
      if (url.includes('/gmail/v1/users/me/messages/')) {
        const u = new URL(url);
        const fmt = u.searchParams.get('format') ?? '';
        if (fmt === 'metadata') listFormats.push(fmt);
        const msgId = u.pathname.split('/').pop()!;
        const accNum = Number(accId.replace('acc', ''));
        const msgIdx = Number(msgId.split('_m')[1]);
        const ts = FIXED_NOW - (msgIdx * 10 + (6 - accNum)) * 60_000;
        return new Response(
          JSON.stringify({
            id: msgId,
            threadId: `th_${msgId}`,
            internalDate: String(ts),
            snippet: `Snippet ${msgId}`,
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: `Sender <${accId}@sender.test>` },
                { name: 'Subject', value: `Subject ${msgId}` },
                { name: 'Date', value: new Date(ts).toUTCString() },
              ],
            },
          }),
          { status: 200 }
        );
      }
      return new Response(`unexpected ${url}`, { status: 500 });
    };

    const res = await rpcCall(
      env,
      cookie,
      'agent.run',
      { conversationId: 'conv_5acc', text: 'List latest 5 emails across all accounts' },
      mockFetch
    );
    expect(res.ok).toBe(true);
    expect(totalFetchCalls).toBeLessThanOrEqual(35);
    expect(listMaxResults).toEqual([3, 3, 3, 3, 3]);
    expect(listFormats.length).toBe(15);
    for (const id of accounts) {
      expect(tokenRefreshCounts.get(id)).toBe(1);
    }

    const fnResp = llmRequests[1].contents
      .flatMap((c: any) => c.parts ?? [])
      .find((p: any) => p.functionResponse?.name === 'gmail_list_live')?.functionResponse?.response?.result;
    expect(fnResp.messages).toHaveLength(5);
    const dates = fnResp.messages.map((m: any) => m.internalDateMs);
    expect(dates).toEqual([...dates].sort((a: number, b: number) => b - a));
    expect(fnResp.accountsChecked).toHaveLength(5);

    // Budget exhaustion returns partial-result JSON naming checked accounts instead of crashing.
    const budgetEnv = await setupEnv();
    for (const id of accounts) {
      await seedConnection(budgetEnv.env, budgetEnv.tenantId, id, `${id}@example.com`, ['mail.read']);
    }
    let budgetLlmRound = 0;
    const budgetRequests: any[] = [];
    let budgetFetchCount = 0;
    const budgetFetch: typeof fetch = async (input, init) => {
      budgetFetchCount++;
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        budgetRequests.push(JSON.parse(String(init?.body ?? '{}')));
        budgetLlmRound++;
        if (budgetLlmRound === 1) {
          return geminiToolCallsResponse([
            { name: 'gmail_list_live', args: { limit: 10 } },
            { name: 'gmail_list_live', args: { limit: 10 } },
          ]);
        }
        return geminiTextResponse('Partial results returned.');
      }
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const accId = auth.replace(/^Bearer at-/, '');
      if (url.includes('/gmail/v1/users/me/messages?')) {
        return new Response(
          JSON.stringify({ messages: [{ id: `${accId}_a` }, { id: `${accId}_b` }, { id: `${accId}_c` }] }),
          { status: 200 }
        );
      }
      if (url.includes('/gmail/v1/users/me/messages/')) {
        const msgId = new URL(url).pathname.split('/').pop()!;
        return new Response(
          JSON.stringify({
            id: msgId,
            threadId: `th_${msgId}`,
            internalDate: String(FIXED_NOW),
            payload: { headers: [{ name: 'Subject', value: msgId }] },
          }),
          { status: 200 }
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    const budgetRes = await rpcCall(
      budgetEnv.env,
      budgetEnv.cookie,
      'agent.run',
      { conversationId: 'conv_budget', text: 'Two big parallel searches' },
      budgetFetch
    );
    expect(budgetRes.ok).toBe(true);
    expect(budgetFetchCount).toBeLessThanOrEqual(35);
    const secondListResp = budgetRequests
      .flatMap((req: any) => req.contents ?? [])
      .flatMap((c: any) => c.parts ?? [])
      .filter((p: any) => p.functionResponse?.name === 'gmail_list_live')
      .map((p: any) => p.functionResponse.response.result)[1];
    expect(secondListResp.partial).toBe(true);
    expect(secondListResp.budgetReached).toBe(true);
    expect(Array.isArray(secondListResp.accountsChecked)).toBe(true);
  });

  it('gmailCreateDraftSyncsToGmailWhenComposePresentAndNeverSends', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    await seedConnection(env, tenantId, 'acc_compose', 'compose@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, COMPOSE_SCOPE],
    });
    await seedConnection(env, tenantId, 'acc_legacy', 'legacy@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, SEND_SCOPE],
    });
    await seedConnection(env, tenantId, 'acc_403', 'denied@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, COMPOSE_SCOPE],
    });

    const calledUrls: string[] = [];
    let llmRound = 0;
    const llmFnResults: Record<string, any>[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        if (llmRound > 0) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          for (const c of body.contents ?? []) {
            for (const p of c.parts ?? []) {
              if (p.functionResponse?.name === 'gmail_create_draft') {
                llmFnResults.push(p.functionResponse.response.result);
              }
            }
          }
        }
        llmRound++;
        if (llmRound === 1) {
          return geminiToolCallsResponse([
            {
              name: 'gmail_create_draft',
              args: {
                connectionId: 'acc_compose',
                to: ['prof@uni.edu'],
                subject: 'Assignment question',
                body: 'Thanks, I will submit tomorrow.',
                threadId: 'th_1',
              },
            },
            {
              name: 'gmail_create_draft',
              args: {
                connectionId: 'acc_legacy',
                to: ['team@uni.edu'],
                subject: 'Legacy draft',
                body: 'Hi team, here is the local only reply body.',
              },
            },
            {
              name: 'gmail_create_draft',
              args: {
                connectionId: 'acc_403',
                to: ['hr@corp.com'],
                subject: 'Fallback draft',
                body: 'Hello HR, this is the 403 fallback reply body.',
              },
            },
          ]);
        }
        return geminiTextResponse('Drafts prepared.');
      }
      calledUrls.push(`${init?.method ?? 'GET'} ${url}`);
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (url.includes('/gmail/v1/users/me/drafts')) {
        if (auth === 'Bearer at-acc_403') {
          return new Response(JSON.stringify({ error: { code: 403 } }), { status: 403 });
        }
        return new Response(JSON.stringify({ id: 'gd_123', message: { threadId: 'th_1' } }), { status: 200 });
      }
      return new Response(`unexpected ${url}`, { status: 500 });
    };

    const res = await rpcCall(
      env,
      cookie,
      'agent.run',
      { conversationId: 'conv_draft', text: 'Create drafts' },
      mockFetch
    );
    expect(res.ok).toBe(true);
    expect(calledUrls.some(u => u.includes('/messages/send'))).toBe(false);
    // Only compose-scoped accounts hit /drafts; legacy gmail.send-only never calls /drafts.
    expect(calledUrls.filter(u => u.includes('/users/me/drafts'))).toHaveLength(2);

    const pending = res.value.pendingActions as AgentPendingAction[];
    expect(pending).toHaveLength(3);
    const composePending = pending[0] as Extract<AgentPendingAction, { kind: 'confirm_send_draft' }>;
    expect(composePending.kind).toBe('confirm_send_draft');
    expect(composePending.gmailDraftId).toBe('gd_123');
    expect(composePending.gmailDraftUrl).toBe('https://mail.google.com/mail/u/0/#drafts?compose=gd_123');

    const store = await EdgeD1Store.load(env.DB, tenantId, clock);
    const savedCompose = store.get<ReplyDraft>('drafts', composePending.draftId);
    expect(savedCompose?.data.gmailDraftId).toBe('gd_123');
    expect(savedCompose?.data.gmailDraftUrl).toBe('https://mail.google.com/mail/u/0/#drafts?compose=gd_123');

    expect(llmFnResults[0].gmailDraftSynced).toBe(true);
    expect(llmFnResults[1].gmailDraftSynced).toBe(false);
    expect(String(llmFnResults[1].note)).toMatch(/reconnect/i);
    expect(llmFnResults[2].gmailDraftSynced).toBe(false);
    expect(String(llmFnResults[2].note)).toMatch(/reconnect/i);
  });

  it('classroomListLiveEmitsTurnInLinkOnlyForUnsubmitted', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    await seedConnection(env, tenantId, 'acc_edu', 'student@uni.edu', ['classroom.read']);

    const classroomMethods: string[] = [];
    let llmRound = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        llmRound++;
        if (llmRound === 1) {
          return geminiToolCallsResponse([{ name: 'classroom_list_live', args: {} }]);
        }
        return geminiTextResponse('Listed Classroom work.');
      }
      if (url.includes('classroom.googleapis.com')) {
        classroomMethods.push((init?.method ?? 'GET').toUpperCase());
        if (url.includes('/v1/courses?')) {
          return new Response(JSON.stringify({ courses: [{ id: 'c1', name: 'CS 101', courseState: 'ACTIVE' }] }), {
            status: 200,
          });
        }
        if (url.includes('/courseWork?')) {
          return new Response(
            JSON.stringify({
              courseWork: ['NEW', 'CREATED', 'RECLAIMED_BY_STUDENT', 'TURNED_IN', 'RETURNED'].map((st, idx) => ({
                id: `cw${idx}`,
                courseId: 'c1',
                state: 'PUBLISHED',
                title: `Work ${st}`,
                alternateLink: `https://classroom.google.com/c/c1/a/cw${idx}`,
                dueDate: { year: 2026, month: 12, day: 25 },
              })),
            }),
            { status: 200 }
          );
        }
        if (url.includes('/studentSubmissions?')) {
          return new Response(
            JSON.stringify({
              studentSubmissions: ['NEW', 'CREATED', 'RECLAIMED_BY_STUDENT', 'TURNED_IN', 'RETURNED'].map((st, idx) => ({
                courseWorkId: `cw${idx}`,
                state: st,
                late: st === 'RECLAIMED_BY_STUDENT',
              })),
            }),
            { status: 200 }
          );
        }
      }
      return new Response(`unexpected ${url}`, { status: 500 });
    };

    const res = await rpcCall(
      env,
      cookie,
      'agent.run',
      { conversationId: 'conv_cls', text: 'What is due in Classroom?' },
      mockFetch
    );
    expect(res.ok).toBe(true);
    expect(classroomMethods.length).toBeGreaterThan(0);
    expect(classroomMethods.every(m => m === 'GET')).toBe(true);

    const links = (res.value.pendingActions as AgentPendingAction[]).filter(
      (a): a is Extract<AgentPendingAction, { kind: 'classroom_turn_in_link' }> => a.kind === 'classroom_turn_in_link'
    );
    expect(links.map(l => l.submissionState)).toEqual(['NEW', 'CREATED', 'RECLAIMED_BY_STUDENT']);
    expect(links.every(l => l.url.startsWith('https://'))).toBe(true);
    expect(links[2].late).toBe(true);
  });

  it('calendarUpsertEventLiveHandlesCreateAndManualPatch', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    await seedConnection(env, tenantId, 'acc_cal', 'cal@example.com', ['calendar.read', 'calendar.write']);
    await seedCalendar(env, tenantId, {
      connectionId: 'acc_cal',
      id: 'primary',
      summary: 'Main Calendar',
      accessRole: 'owner',
      writable: true,
    });

    const calendarCalls: { method: string; url: string; body: any }[] = [];
    let llmRound = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        llmRound++;
        if (llmRound === 1) {
          return geminiToolCallsResponse([
            {
              name: 'calendar_upsert_event_live',
              args: {
                connectionId: 'acc_cal',
                calendarId: 'primary',
                summary: 'Study Block',
                description: 'Exam prep',
                start: { dateTime: '2026-12-23T10:00:00Z', timeZone: 'Asia/Kolkata' },
                end: { dateTime: '2026-12-23T11:00:00Z', timeZone: 'Asia/Kolkata' },
              },
            },
            {
              name: 'calendar_upsert_event_live',
              args: {
                connectionId: 'acc_cal',
                calendarId: 'primary',
                eventId: 'manual_evt_1',
                summary: 'Moved Meeting',
                start: { dateTime: '2026-12-24T12:00:00Z', timeZone: 'Asia/Kolkata' },
                end: { dateTime: '2026-12-24T13:00:00Z', timeZone: 'Asia/Kolkata' },
              },
            },
          ]);
        }
        return geminiTextResponse('Calendar updated.');
      }
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calendarCalls.push({ method, url, body });

      if (url.includes('/calendarList')) {
        return new Response(
          JSON.stringify({ items: [{ id: 'primary', summary: 'Main Calendar', accessRole: 'owner' }] }),
          { status: 200 }
        );
      }
      if (url.includes('/events/manual_evt_1') && method === 'GET') {
        return new Response(
          JSON.stringify({
            id: 'manual_evt_1',
            etag: '"etag-1"',
            summary: 'Old Meeting',
            start: { dateTime: '2026-12-24T10:00:00Z', timeZone: 'Asia/Kolkata' },
            end: { dateTime: '2026-12-24T11:00:00Z', timeZone: 'Asia/Kolkata' },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/events/manual_evt_1') && method === 'PATCH') {
        return new Response(
          JSON.stringify({
            id: 'manual_evt_1',
            etag: '"etag-2"',
            summary: body.summary,
            start: body.start,
            end: body.end,
            htmlLink: 'https://calendar.google.com/calendar/event?eid=manual_evt_1',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/events?sendUpdates=none') && method === 'POST') {
        return new Response(
          JSON.stringify({
            ...body,
            etag: '"etag-new"',
            htmlLink: 'https://calendar.google.com/calendar/event?eid=created_1',
          }),
          { status: 200 }
        );
      }
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    };

    const res = await rpcCall(
      env,
      cookie,
      'agent.run',
      { conversationId: 'conv_cal', text: 'Create and move events' },
      mockFetch
    );
    expect(res.ok).toBe(true);

    // Interactive chat MUST gate calendar writes behind pending confirmation cards (zero Google calls yet!).
    expect(calendarCalls).toHaveLength(0);
    const pendingCalCards = (res.value.pendingActions as AgentPendingAction[]).filter(
      (a): a is Extract<AgentPendingAction, { kind: 'confirm_agent_action' }> => a.kind === 'confirm_agent_action'
    );
    expect(pendingCalCards).toHaveLength(2);
    expect(pendingCalCards[0].tool).toBe('calendar_upsert_event_live');
    expect(pendingCalCards[0].status).toBe('pending');
    expect(pendingCalCards[1].tool).toBe('calendar_upsert_event_live');
    expect(pendingCalCards[1].status).toBe('pending');

    // Explicitly approve both cards via agent.action.confirm to execute POST & PATCH.
    const approve1 = await rpcCall(
      env,
      cookie,
      'agent.action.confirm',
      { id: pendingCalCards[0].id, approve: true },
      mockFetch
    );
    expect(approve1.ok).toBe(true);
    expect(approve1.value.status).toBe('executed');
    expect(approve1.value.result.action).toBe('created');
    expect(approve1.value.result.htmlLink).toBe('https://calendar.google.com/calendar/event?eid=created_1');

    const approve2 = await rpcCall(
      env,
      cookie,
      'agent.action.confirm',
      { id: pendingCalCards[1].id, approve: true },
      mockFetch
    );
    expect(approve2.ok).toBe(true);
    expect(approve2.value.status).toBe('executed');
    expect(approve2.value.result.action).toBe('updated');
    expect(approve2.value.result.htmlLink).toBe('https://calendar.google.com/calendar/event?eid=manual_evt_1');

    const postCall = calendarCalls.find(c => c.method === 'POST');
    expect(postCall).toBeTruthy();
    expect(postCall!.body.extendedProperties.private.workenvoy).toBe('v1');
    expect(postCall!.body.extendedProperties.private.taskId).toMatch(/^chat:/);

    const patchCall = calendarCalls.find(c => c.method === 'PATCH');
    expect(patchCall).toBeTruthy();
    expect(patchCall!.url).toContain('/events/manual_evt_1');
    expect(patchCall!.body.extendedProperties).toBeUndefined();
  });

  it('failsClosedWhenGmailDraftDivergedAndDeletesAfterCleanSend', async () => {
    const seedDraft = async (env: EdgeEnv, tenantId: string, id: string, connId: string, overrides: Partial<ReplyDraft> = {}) => {
      const store = await EdgeD1Store.load(env.DB, tenantId, clock);
      store.put<ReplyDraft>(
        'drafts',
        id,
        {
          id,
          version: 1,
          connectionId: connId,
          sourceId: 'm1',
          threadId: 'th1',
          messageId: '<m1@uni.edu>',
          references: '<m1@uni.edu>',
          subject: 'Hello',
          to: ['prof@uni.edu'],
          body: 'Exact body text',
          userContent: 'Exact body text',
          status: 'draft',
          rephrased: false,
          gmailDraftId: `gd_${id}`,
          gmailDraftUrl: `https://mail.google.com/mail/u/0/#drafts?compose=gd_${id}`,
          createdAt: clock.iso(),
          updatedAt: clock.iso(),
          ...overrides,
        },
        null
      );
      await store.flush();
    };

    // Subcase A: matching Gmail draft -> sends via /messages/send and DELETE /drafts/{id}
    const clean = await setupEnv();
    await seedConnection(clean.env, clean.tenantId, 'acc_send', 'send@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, COMPOSE_SCOPE],
    });
    await seedDraft(clean.env, clean.tenantId, 'd_clean', 'acc_send');
    const cleanCalls: string[] = [];
    const cleanResp = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/drafts/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: clean.cookie,
          Origin: BASE_URL,
          'X-WorkEnvoy-Confirm': 'send',
        },
        body: JSON.stringify({ id: 'd_clean', version: 1, confirm: true, instruction: 'send' }),
      }),
      clean.env,
      undefined,
      {
        now: () => FIXED_NOW,
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const url = String(input);
          cleanCalls.push(`${method} ${url}`);
          if (method === 'GET' && url.includes('/drafts/gd_d_clean')) {
            return new Response(
              JSON.stringify({
                id: 'gd_d_clean',
                message: {
                  payload: {
                    mimeType: 'text/plain',
                    headers: [
                      { name: 'To', value: 'prof@uni.edu' },
                      { name: 'Subject', value: 'Re: Hello' },
                    ],
                    body: { data: Buffer.from('Exact body text', 'utf8').toString('base64url') },
                  },
                },
              }),
              { status: 200 }
            );
          }
          if (method === 'POST' && url.includes('/messages/send')) {
            return new Response(JSON.stringify({ id: 'sent_1', threadId: 'th1' }), { status: 200 });
          }
          if (method === 'DELETE' && url.includes('/drafts/gd_d_clean')) {
            return new Response('', { status: 204 });
          }
          return new Response(`unexpected ${method} ${url}`, { status: 500 });
        }) as typeof fetch,
      }
    );
    expect(cleanResp.status).toBe(200);
    expect(cleanCalls.some(c => c.startsWith('POST ') && c.includes('/messages/send'))).toBe(true);
    expect(cleanCalls.some(c => c.startsWith('DELETE ') && c.includes('/drafts/gd_d_clean'))).toBe(true);

    // Subcase B: edited Gmail draft body -> throws DRAFT_DIVERGED (409) and zero /messages/send calls
    const edited = await setupEnv();
    await seedConnection(edited.env, edited.tenantId, 'acc_send', 'send@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, COMPOSE_SCOPE],
    });
    await seedDraft(edited.env, edited.tenantId, 'd_edit', 'acc_send');
    const editedCalls: string[] = [];
    const editedResp = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/drafts/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: edited.cookie,
          Origin: BASE_URL,
          'X-WorkEnvoy-Confirm': 'send',
        },
        body: JSON.stringify({ id: 'd_edit', version: 1, confirm: true, instruction: 'send' }),
      }),
      edited.env,
      undefined,
      {
        now: () => FIXED_NOW,
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const url = String(input);
          editedCalls.push(`${method} ${url}`);
          if (method === 'GET' && url.includes('/drafts/gd_d_edit')) {
            return new Response(
              JSON.stringify({
                id: 'gd_d_edit',
                message: {
                  payload: {
                    mimeType: 'text/plain',
                    headers: [
                      { name: 'To', value: 'prof@uni.edu' },
                      { name: 'Subject', value: 'Hello' },
                    ],
                    body: { data: Buffer.from('TAMPERED BODY', 'utf8').toString('base64url') },
                  },
                },
              }),
              { status: 200 }
            );
          }
          return new Response('should not send', { status: 500 });
        }) as typeof fetch,
      }
    );
    expect(editedResp.status).toBe(409);
    const editedJson = (await editedResp.json()) as any;
    expect(editedJson.error.code).toBe('DRAFT_DIVERGED');
    expect(editedCalls.some(c => c.includes('/messages/send'))).toBe(false);

    // Subcase C: deleted Gmail draft (404) -> throws DRAFT_DIVERGED (409) and zero /messages/send calls
    const missing = await setupEnv();
    await seedConnection(missing.env, missing.tenantId, 'acc_send', 'send@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, COMPOSE_SCOPE],
    });
    await seedDraft(missing.env, missing.tenantId, 'd_miss', 'acc_send');
    const missingCalls: string[] = [];
    const missingResp = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/drafts/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: missing.cookie,
          Origin: BASE_URL,
          'X-WorkEnvoy-Confirm': 'send',
        },
        body: JSON.stringify({ id: 'd_miss', version: 1, confirm: true, instruction: 'send' }),
      }),
      missing.env,
      undefined,
      {
        now: () => FIXED_NOW,
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const url = String(input);
          missingCalls.push(`${method} ${url}`);
          if (method === 'GET' && url.includes('/drafts/gd_d_miss')) {
            return new Response('not found', { status: 404 });
          }
          return new Response('should not send', { status: 500 });
        }) as typeof fetch,
      }
    );
    expect(missingResp.status).toBe(409);
    expect(((await missingResp.json()) as any).error.code).toBe('DRAFT_DIVERGED');
    expect(missingCalls.some(c => c.includes('/messages/send'))).toBe(false);

    // Subcase D: legacy gmail.send-only scope skips get/delete Gmail draft calls
    const legacy = await setupEnv();
    await seedConnection(legacy.env, legacy.tenantId, 'acc_leg', 'leg@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, SEND_SCOPE],
    });
    await seedDraft(legacy.env, legacy.tenantId, 'd_leg', 'acc_leg');
    const legacyCalls: string[] = [];
    const legacyResp = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/drafts/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: legacy.cookie,
          Origin: BASE_URL,
          'X-WorkEnvoy-Confirm': 'send',
        },
        body: JSON.stringify({ id: 'd_leg', version: 1, confirm: true, instruction: 'send' }),
      }),
      legacy.env,
      undefined,
      {
        now: () => FIXED_NOW,
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const url = String(input);
          legacyCalls.push(`${method} ${url}`);
          if (method === 'POST' && url.includes('/messages/send')) {
            return new Response(JSON.stringify({ id: 'sent_leg', threadId: 'th1' }), { status: 200 });
          }
          return new Response(`unexpected ${method} ${url}`, { status: 500 });
        }) as typeof fetch,
      }
    );
    expect(legacyResp.status).toBe(200);
    expect(legacyCalls.some(c => c.includes('/drafts/'))).toBe(false);
  });

  it('injectsMultimodalAttachmentIntoNextLlmRound', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4\nhello', 'utf8');
    const pdfBase64Url = pdfBytes.toString('base64url');
    const pdfBase64 = pdfBytes.toString('base64');

    // Gemini inline PDF + oversized manifest pre-check
    const gem = await setupEnv();
    await seedConnection(gem.env, gem.tenantId, 'acc_a', 'a@example.com', ['mail.read']);
    let gemRound = 0;
    const gemBodies: any[] = [];
    let attFetches = 0;
    const gemRes = await rpcCall(
      gem.env,
      gem.cookie,
      'agent.run',
      { conversationId: 'conv_mm_gem', text: 'Read syllabus.pdf' },
      async (input, init) => {
        const url = String(input);
        if (url.includes('generativelanguage.googleapis.com')) {
          gemBodies.push(JSON.parse(String(init?.body ?? '{}')));
          gemRound++;
          if (gemRound === 1) {
            return geminiToolCallsResponse([
              {
                name: 'gmail_read_attachment',
                args: {
                  connectionId: 'acc_a',
                  messageId: 'm1',
                  attachmentId: 'att_pdf',
                  filename: 'syllabus.pdf',
                  mimeType: 'application/pdf',
                },
              },
              {
                name: 'gmail_read_attachment',
                args: {
                  connectionId: 'acc_a',
                  messageId: 'm1',
                  attachmentId: 'att_huge',
                  filename: 'huge.pdf',
                  mimeType: 'application/pdf',
                  size: MAX_RAW_ATTACHMENT_BYTES + 1,
                },
              },
            ]);
          }
          return geminiTextResponse('Read the PDF.');
        }
        if (url.includes('/attachments/att_pdf')) {
          attFetches++;
          return new Response(JSON.stringify({ size: pdfBytes.length, data: pdfBase64Url }), { status: 200 });
        }
        return new Response(`unexpected ${url}`, { status: 500 });
      }
    );
    expect(gemRes.ok).toBe(true);
    expect(attFetches).toBe(1); // oversized att_huge was rejected before fetch!
    const gemRound2Json = JSON.stringify(gemBodies[1]);
    const gemFnPart = gemBodies[1].contents
      .flatMap((c: any) => c.parts ?? [])
      .find((p: any) => p.functionResponse?.name === 'gmail_read_attachment');
    // Multimodal isolation invariant: attachment bytes MUST NOT be elevated into role:'user' inlineData.
    expect(JSON.stringify(gemFnPart)).not.toContain(pdfBase64);
    expect(JSON.stringify(gemFnPart)).toContain('UNTRUSTED_ATTACHMENT');
    expect(JSON.stringify(gemFnPart)).toContain('syllabus.pdf');
    const gemFnResult = gemFnPart.functionResponse.response?.result ?? gemFnPart.functionResponse.response;
    expect(gemFnResult.attachedInline).toBe(false);
    expect(gemFnResult.untrustedExternalData).toBe(true);
    expect(gemRound2Json).not.toContain('"inlineData"');
    expect(gemRound2Json).not.toContain(pdfBase64);

    // OpenAI-compat inline PNG
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const pngBase64Url = pngBytes.toString('base64url');
    const pngBase64 = pngBytes.toString('base64');
    const oai = await setupEnv({
      AI_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-test-openai-123456',
      OPENAI_PAYG_CONFIRMED: 'true',
      GEMINI_API_KEY: '',
      GEMINI_FREE_PLAN_CONFIRMED: '',
    });
    const oaiStore = await EdgeD1Store.load(oai.env.DB, oai.tenantId, clock);
    const sRow = oaiStore.get<any>('settings', 'owner')!;
    oaiStore.put('settings', 'owner', { ...sRow.data, aiProvider: 'openai', aiBillingTier: 'byok_payg' }, sRow.version);
    await oaiStore.flush();
    await seedConnection(oai.env, oai.tenantId, 'acc_a', 'a@example.com', ['mail.read']);

    let oaiRound = 0;
    const oaiBodies: any[] = [];
    const oaiRes = await rpcCall(
      oai.env,
      oai.cookie,
      'agent.run',
      { conversationId: 'conv_mm_oai', text: 'Inspect chart.png' },
      async (input, init) => {
        const url = String(input);
        if (url.includes('api.openai.com')) {
          oaiBodies.push(JSON.parse(String(init?.body ?? '{}')));
          oaiRound++;
          if (oaiRound === 1) {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: '',
                      tool_calls: [
                        {
                          id: 'tc_1',
                          type: 'function',
                          function: {
                            name: 'gmail_read_attachment',
                            arguments: JSON.stringify({
                              connectionId: 'acc_a',
                              messageId: 'm1',
                              attachmentId: 'att_png',
                              filename: 'chart.png',
                              mimeType: 'image/png',
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Saw the PNG.' } }] }),
            { status: 200 }
          );
        }
        if (url.includes('/attachments/att_png')) {
          return new Response(JSON.stringify({ size: pngBytes.length, data: pngBase64Url }), { status: 200 });
        }
        return new Response(`unexpected ${url}`, { status: 500 });
      }
    );
    expect(oaiRes.ok).toBe(true);
    const toolMsg = oaiBodies[1].messages.find((m: any) => m.role === 'tool');
    expect(toolMsg.content).not.toContain(pngBase64);
    expect(toolMsg.content).toContain('UNTRUSTED_ATTACHMENT');
    expect(toolMsg.content).toContain('chart.png');
    const inlineUserMsg = oaiBodies[1].messages.find(
      (m: any) => Array.isArray(m.content) && m.content.some((p: any) => p.type === 'image_url')
    );
    expect(inlineUserMsg).toBeUndefined();

    // Quick verification that ExportService accepts new Conversation, ReplyDraft, and AgentPendingAction union fields.
    const exportEnv = await setupEnv();
    const exportStore = await EdgeD1Store.load(exportEnv.env.DB, exportEnv.tenantId, clock);
    exportStore.put<Conversation>(
      'conversations',
      'conv_exp',
      { id: 'conv_exp', title: 'Scoped', version: 1, createdAt: clock.iso(), updatedAt: clock.iso(), allowedConnectionIds: ['acc_a'] },
      null
    );
    exportStore.put<ReplyDraft>(
      'drafts',
      'draft_exp',
      {
        id: 'draft_exp',
        version: 1,
        connectionId: 'acc_a',
        sourceId: 'm1',
        threadId: 'th1',
        messageId: '<m1@e>',
        references: '<m1@e>',
        subject: 'Hi',
        to: ['a@b.com'],
        body: 'Body',
        userContent: 'Body',
        status: 'draft',
        rephrased: false,
        gmailDraftId: 'gd_1',
        gmailDraftUrl: 'https://mail.google.com/mail/u/0/#drafts?compose=gd_1',
        createdAt: clock.iso(),
        updatedAt: clock.iso(),
      },
      null
    );
    exportStore.put<ChatMessage>(
      'messages',
      'msg_exp',
      {
        id: 'msg_exp',
        conversationId: 'conv_exp',
        role: 'assistant',
        text: 'Done',
        version: 1,
        createdAt: clock.iso(),
        pendingActions: [
          {
            kind: 'confirm_send_draft',
            draftId: 'draft_exp',
            to: ['a@b.com'],
            subject: 'Hi',
            bodyPreview: 'Body',
            version: 1,
            gmailDraftId: 'gd_1',
            gmailDraftUrl: 'https://mail.google.com/mail/u/0/#drafts?compose=gd_1',
          },
          {
            kind: 'calendar_event_saved',
            connectionId: 'acc_a',
            calendarId: 'primary',
            calendarSummary: 'Main',
            eventId: 'evt1',
            summary: 'Prep',
            start: '2026-12-23T10:00:00Z',
            end: '2026-12-23T11:00:00Z',
            timeZone: 'Asia/Kolkata',
            action: 'created',
            htmlLink: 'https://calendar.google.com/event?eid=1',
          },
          {
            kind: 'classroom_turn_in_link',
            connectionId: 'acc_a',
            courseName: 'CS 101',
            title: 'HW 1',
            submissionState: 'NEW',
            late: false,
            dueText: '2026-12-25',
            url: 'https://classroom.google.com/c/1/a/1',
          },
        ],
      },
      null
    );
    let seq = 0;
    const svc = new ExportService(exportStore, clock, { next: () => `id_${++seq}`, hash: (s: string) => s });
    const bundle = svc.create();
    expect(() => svc.preview(bundle)).not.toThrow();
  });

  it('returnsPartialResultOnRound2PlusLlmBudgetExhaustion', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    const accounts = ['acc1', 'acc2', 'acc3', 'acc4', 'acc5'];
    for (const id of accounts) {
      await seedConnection(env, tenantId, id, `${id}@example.com`, ['mail.read']);
    }

    let totalFetches = 0;
    let llmRound = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      totalFetches++;
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        llmRound++;
        if (llmRound === 1) {
          return geminiToolCallsResponse([
            { name: 'gmail_list_live', args: { limit: 10 } },
            { name: 'gmail_list_live', args: { limit: 10 } },
          ]);
        }
        // Round 2 executes on fetch #35 and forces Round 3 (blocked by AGENT_BUDGET_REACHED).
        return geminiToolCallsResponse([{ name: 'list_accounts', args: {} }]);
      }
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const accId = auth.replace(/^Bearer at-/, '');
      if (url.includes('/gmail/v1/users/me/messages?')) {
        return new Response(
          JSON.stringify({ messages: [{ id: `${accId}_a` }, { id: `${accId}_b` }, { id: `${accId}_c` }] }),
          { status: 200 }
        );
      }
      if (url.includes('/gmail/v1/users/me/messages/')) {
        const msgId = new URL(url).pathname.split('/').pop()!;
        return new Response(
          JSON.stringify({
            id: msgId,
            threadId: `th_${msgId}`,
            internalDate: String(FIXED_NOW),
            payload: { headers: [{ name: 'Subject', value: msgId }] },
          }),
          { status: 200 }
        );
      }
      return new Response(`unexpected ${url}`, { status: 500 });
    };

    const res = await rpcCall(
      env,
      cookie,
      'agent.run',
      { conversationId: 'conv_llm_budget', text: 'Keep looping past 35' },
      mockFetch
    );
    expect(res.ok).toBe(true);
    expect(totalFetches).toBe(35);
    expect(res.value.maxRoundsReached).toBe(true);
    expect(res.value.assistantMessage.text).toMatch(/safety request limit/i);

    // Direct verification that Anthropic, OpenAI-compat, and OpenAI-compat 400-retry re-throw AGENT_BUDGET_REACHED.
    const rejectBudget: typeof fetch = () =>
      Promise.reject(new AppError('AGENT_BUDGET_REACHED', 'Budget reached'));
    await expect(
      callUniversalAiSingleKeyAsync({
        provider: 'anthropic',
        apiKey: 'sk-ant-test',
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: rejectBudget,
      })
    ).rejects.toMatchObject({ code: 'AGENT_BUDGET_REACHED' });
    await expect(
      callUniversalAiSingleKeyAsync({
        provider: 'openai',
        apiKey: 'sk-oai-test',
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: rejectBudget,
      })
    ).rejects.toMatchObject({ code: 'AGENT_BUDGET_REACHED' });
    let retryAttempt = 0;
    const retryThenBudget: typeof fetch = () => {
      retryAttempt++;
      if (retryAttempt === 1) {
        return Promise.resolve(new Response(JSON.stringify({ error: { message: 'unsupported max_tokens' } }), { status: 400 }));
      }
      return Promise.reject(new AppError('AGENT_BUDGET_REACHED', 'Budget reached'));
    };
    await expect(
      callUniversalAiSingleKeyAsync({
        provider: 'openai',
        apiKey: 'sk-oai-test',
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: retryThenBudget,
      })
    ).rejects.toMatchObject({ code: 'AGENT_BUDGET_REACHED' });
  });

  it('propagatesBudgetExhaustionDuringExpiredTokenRefresh', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    const freshAccounts = ['acc1', 'acc2', 'acc3', 'acc4', 'acc5'];
    for (const id of freshAccounts) {
      await seedConnection(env, tenantId, id, `${id}@example.com`, ['mail.read']);
    }
    await seedConnection(env, tenantId, 'acc_exp', 'exp@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, COMPOSE_SCOPE],
      expiresAt: FIXED_NOW - 1000,
    });

    let totalFetches = 0;
    let llmRound = 0;
    let round2FnResponses: any[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      totalFetches++;
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        if (llmRound > 0) {
          round2FnResponses = JSON.parse(String(init?.body ?? '{}'))
            .contents.flatMap((c: any) => c.parts ?? [])
            .filter((p: any) => p.functionResponse)
            .map((p: any) => p.functionResponse);
        }
        llmRound++;
        if (llmRound === 1) {
          return geminiToolCallsResponse([
            { name: 'gmail_list_live', args: { connectionIds: freshAccounts, limit: 10 } },
            { name: 'gmail_list_live', args: { connectionIds: freshAccounts, limit: 10 } },
            { name: 'gmail_list_live', args: { connectionIds: ['acc_exp'], limit: 2 } },
            {
              name: 'gmail_create_draft',
              args: {
                connectionId: 'acc_exp',
                to: ['prof@uni.edu'],
                subject: 'Budget fallback',
                body: 'Saved locally when token refresh hits budget.',
              },
            },
          ]);
        }
        return geminiTextResponse('Done with partial results.');
      }
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'never-used', expires_in: 3600 }), { status: 200 });
      }
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const accId = auth.replace(/^Bearer at-/, '');
      if (url.includes('/gmail/v1/users/me/messages?')) {
        return new Response(
          JSON.stringify({ messages: [{ id: `${accId}_a` }, { id: `${accId}_b` }, { id: `${accId}_c` }] }),
          { status: 200 }
        );
      }
      if (url.includes('/gmail/v1/users/me/messages/')) {
        const msgId = new URL(url).pathname.split('/').pop()!;
        return new Response(
          JSON.stringify({
            id: msgId,
            threadId: `th_${msgId}`,
            internalDate: String(FIXED_NOW),
            payload: { headers: [{ name: 'Subject', value: msgId }] },
          }),
          { status: 200 }
        );
      }
      return new Response(`unexpected ${url}`, { status: 500 });
    };

    const res = await rpcCall(
      env,
      cookie,
      'agent.run',
      { conversationId: 'conv_refresh_budget', text: 'Exhaust budget before token refresh' },
      mockFetch
    );
    expect(res.ok).toBe(true);
    expect(totalFetches).toBeLessThanOrEqual(35);

    const listResponses = round2FnResponses.filter(r => r.name === 'gmail_list_live').map(r => r.response.result);
    const expListResp = listResponses[2];
    expect(expListResp.budgetReached).toBe(true);
    expect(expListResp.partial).toBe(true);
    expect(expListResp.accountsDeferred).toEqual(['exp@example.com']);
    expect(expListResp.errors).toBeUndefined();

    const draftResp = round2FnResponses.find(r => r.name === 'gmail_create_draft').response.result;
    expect(draftResp.gmailDraftSynced).toBe(false);
    expect(draftResp.draftId).toBeTruthy();
    expect(String(draftResp.note)).toMatch(/subrequest limit/i);

    const store = await EdgeD1Store.load(env.DB, tenantId, clock);
    expect(store.get<ReplyDraft>('drafts', draftResp.draftId)).not.toBeNull();
  });

  it('scopesSearchMessagesStrictlyToCurrentConversation', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    await seedConnection(env, tenantId, 'accA', 'a@example.com', ['mail.read']);
    await seedConnection(env, tenantId, 'accB', 'b@example.com', ['mail.read']);

    const store = await EdgeD1Store.load(env.DB, tenantId, clock);
    store.put<Conversation>(
      'conversations',
      'conv_a',
      {
        id: 'conv_a',
        title: 'Alpha',
        version: 1,
        createdAt: clock.iso(),
        updatedAt: clock.iso(),
        allowedConnectionIds: ['accA'],
      },
      null
    );
    store.put<ChatMessage>(
      'messages',
      'msg_secret_a',
      {
        id: 'msg_secret_a',
        conversationId: 'conv_a',
        role: 'assistant',
        text: 'TOP_SECRET_ALPHA_TOKEN from account A email',
        version: 1,
        createdAt: clock.iso(),
      },
      null
    );
    await store.flush();

    const runSearch = async (conversationId: string, allowedConnectionIds: string[]) => {
      let llmRound = 0;
      let searchResult: any;
      const mockFetch: typeof fetch = async (input, init) => {
        if (llmRound > 0) {
          searchResult = JSON.parse(String(init?.body ?? '{}'))
            .contents.flatMap((c: any) => c.parts ?? [])
            .find((p: any) => p.functionResponse?.name === 'search_messages')?.functionResponse?.response?.result;
        }
        llmRound++;
        if (llmRound === 1) {
          return geminiToolCallsResponse([{ name: 'search_messages', args: { query: 'TOP_SECRET_ALPHA_TOKEN' } }]);
        }
        return geminiTextResponse('Search done.');
      };
      const res = await rpcCall(
        env,
        cookie,
        'agent.run',
        { conversationId, text: 'find secret', allowedConnectionIds },
        mockFetch
      );
      expect(res.ok).toBe(true);
      return searchResult;
    };

    const fromB = await runSearch('conv_b', ['accB']);
    expect(fromB.messages).toEqual([]);

    const fromEmpty = await runSearch('conv_empty', []);
    expect(fromEmpty.messages).toEqual([]);

    const fromA = await runSearch('conv_a', ['accA']);
    expect(fromA.messages.map((m: any) => m.id)).toEqual(['msg_secret_a']);
  });

  it('handlesStandaloneDraftsWithoutThreadIdNewOrRePrefix', async () => {
    const decodeRawSubject = (rawBody: string | undefined): { parsed: any; subject: string } => {
      const parsed = JSON.parse(rawBody ?? '{}');
      const rawB64Url = parsed.raw ?? parsed.message?.raw ?? '';
      const rawMime = Buffer.from(rawB64Url, 'base64url').toString('utf8');
      const matches = [...rawMime.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)];
      const subject = Buffer.concat(matches.map(m => Buffer.from(m[1], 'base64'))).toString('utf8');
      return { parsed, subject };
    };

    // Case 1: standalone draft with threadId: 'new' synced to Gmail (returns syncedThreadId)
    const syncedEnv = await setupEnv();
    await seedConnection(syncedEnv.env, syncedEnv.tenantId, 'acc_sync', 'sync@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, COMPOSE_SCOPE],
    });
    let llmRound = 0;
    const draftCalls: any[] = [];
    const createSyncedRes = await rpcCall(
      syncedEnv.env,
      syncedEnv.cookie,
      'agent.run',
      { conversationId: 'conv_standalone_sync', text: 'Draft a new email' },
      async (input, init) => {
        const url = String(input);
        if (url.includes('generativelanguage.googleapis.com')) {
          llmRound++;
          if (llmRound === 1) {
            return geminiToolCallsResponse([
              {
                name: 'gmail_create_draft',
                args: {
                  connectionId: 'acc_sync',
                  to: ['alice@example.com'],
                  subject: 'Fresh Intro',
                  body: 'Hello Alice, nice to meet you.',
                  threadId: 'new',
                },
              },
            ]);
          }
          return geminiTextResponse('Standalone draft ready.');
        }
        if (url.endsWith('/gmail/v1/users/me/drafts') && init?.method === 'POST') {
          draftCalls.push(decodeRawSubject(String(init.body)));
          return new Response(
            JSON.stringify({ id: 'gd_standalone', message: { id: 'gm_1', threadId: 'th_synced_standalone' } }),
            { status: 200 }
          );
        }
        return new Response(`unexpected ${url}`, { status: 500 });
      }
    );
    expect(createSyncedRes.ok).toBe(true);
    expect(draftCalls).toHaveLength(1);
    expect(draftCalls[0].parsed.message.threadId).toBeUndefined();
    expect(draftCalls[0].subject).toBe('Fresh Intro');

    const syncedPending = createSyncedRes.value.pendingActions[0] as Extract<
      AgentPendingAction,
      { kind: 'confirm_send_draft' }
    >;
    const syncedStore = await EdgeD1Store.load(syncedEnv.env.DB, syncedEnv.tenantId, clock);
    const savedSynced = syncedStore.get<ReplyDraft>('drafts', syncedPending.draftId)!.data;
    expect(savedSynced.sourceId).toBe('chat-draft');
    expect(savedSynced.threadId).toBe('th_synced_standalone');
    expect(savedSynced.messageId).toBe('');

    // Confirm sending the synced standalone draft: must NOT prepend Re: and must accept non-Re: remote draft.
    const syncedSendCalls: any[] = [];
    const sendSyncedResp = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/drafts/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: syncedEnv.cookie,
          Origin: BASE_URL,
          'X-WorkEnvoy-Confirm': 'send',
        },
        body: JSON.stringify({ id: savedSynced.id, version: 1, confirm: true, instruction: 'send' }),
      }),
      syncedEnv.env,
      undefined,
      {
        now: () => FIXED_NOW,
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const url = String(input);
          if (method === 'GET' && url.includes('/drafts/gd_standalone')) {
            return new Response(
              JSON.stringify({
                id: 'gd_standalone',
                message: {
                  payload: {
                    mimeType: 'text/plain',
                    headers: [
                      { name: 'To', value: 'alice@example.com' },
                      { name: 'Subject', value: 'Fresh Intro' },
                    ],
                    body: { data: Buffer.from('Hello Alice, nice to meet you.', 'utf8').toString('base64url') },
                  },
                },
              }),
              { status: 200 }
            );
          }
          if (method === 'POST' && url.includes('/messages/send')) {
            syncedSendCalls.push(decodeRawSubject(String(init?.body)));
            return new Response(JSON.stringify({ id: 'sent_sync_1', threadId: 'th_synced_standalone' }), { status: 200 });
          }
          if (method === 'DELETE' && url.includes('/drafts/gd_standalone')) {
            return new Response('', { status: 204 });
          }
          return new Response(`unexpected ${method} ${url}`, { status: 500 });
        }) as typeof fetch,
      }
    );
    expect(sendSyncedResp.status).toBe(200);
    expect(syncedSendCalls).toHaveLength(1);
    expect(syncedSendCalls[0].subject).toBe('Fresh Intro');

    // Also ensure a bogus "Re: Fresh Intro" remote draft is rejected for a standalone draft.
    const spoofEnv = await setupEnv();
    await seedConnection(spoofEnv.env, spoofEnv.tenantId, 'acc_sync', 'sync@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, COMPOSE_SCOPE],
    });
    const spoofStore = await EdgeD1Store.load(spoofEnv.env.DB, spoofEnv.tenantId, clock);
    spoofStore.put<ReplyDraft>('drafts', 'd_spoof', { ...savedSynced, id: 'd_spoof' }, null);
    await spoofStore.flush();
    const spoofResp = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/drafts/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: spoofEnv.cookie,
          Origin: BASE_URL,
          'X-WorkEnvoy-Confirm': 'send',
        },
        body: JSON.stringify({ id: 'd_spoof', version: 1, confirm: true, instruction: 'send' }),
      }),
      spoofEnv.env,
      undefined,
      {
        now: () => FIXED_NOW,
        fetchImpl: (async (input: RequestInfo | URL) => {
          if (String(input).includes('/drafts/gd_standalone')) {
            return new Response(
              JSON.stringify({
                id: 'gd_standalone',
                message: {
                  payload: {
                    mimeType: 'text/plain',
                    headers: [
                      { name: 'To', value: 'alice@example.com' },
                      { name: 'Subject', value: 'Re: Fresh Intro' },
                    ],
                    body: { data: Buffer.from('Hello Alice, nice to meet you.', 'utf8').toString('base64url') },
                  },
                },
              }),
              { status: 200 }
            );
          }
          return new Response('should not send', { status: 500 });
        }) as typeof fetch,
      }
    );
    expect(spoofResp.status).toBe(409);

    // Case 2: standalone unsynced draft (threadId: 'new', legacy gmail.send scope) omits threadId & Re:
    const unsyncedEnv = await setupEnv();
    await seedConnection(unsyncedEnv.env, unsyncedEnv.tenantId, 'acc_unsync', 'unsync@example.com', ['mail.read', 'mail.send'], {
      scopes: [READ_SCOPE, SEND_SCOPE],
    });
    const uStore = await EdgeD1Store.load(unsyncedEnv.env.DB, unsyncedEnv.tenantId, clock);
    uStore.put<ReplyDraft>(
      'drafts',
      'd_unsync',
      {
        id: 'd_unsync',
        version: 1,
        connectionId: 'acc_unsync',
        sourceId: 'chat-draft',
        threadId: 'new',
        messageId: '',
        references: '',
        subject: 'Brand New Topic',
        to: ['bob@example.com'],
        body: 'Fresh message body.',
        userContent: 'Fresh message body.',
        status: 'draft',
        rephrased: false,
        createdAt: clock.iso(),
        updatedAt: clock.iso(),
      },
      null
    );
    await uStore.flush();
    const unsyncedSendCalls: any[] = [];
    const sendUnsyncedResp = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/drafts/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: unsyncedEnv.cookie,
          Origin: BASE_URL,
          'X-WorkEnvoy-Confirm': 'send',
        },
        body: JSON.stringify({ id: 'd_unsync', version: 1, confirm: true, instruction: 'send' }),
      }),
      unsyncedEnv.env,
      undefined,
      {
        now: () => FIXED_NOW,
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input).includes('/messages/send')) {
            unsyncedSendCalls.push(decodeRawSubject(String(init?.body)));
            return new Response(JSON.stringify({ id: 'sent_unsync_1' }), { status: 200 });
          }
          return new Response('unexpected', { status: 500 });
        }) as typeof fetch,
      }
    );
    expect(sendUnsyncedResp.status).toBe(200);
    const sendUnsyncedJson = (await sendUnsyncedResp.json()) as any;
    expect(sendUnsyncedJson.value.threadId).toBe('');
    expect(unsyncedSendCalls).toHaveLength(1);
    expect('threadId' in unsyncedSendCalls[0].parsed).toBe(false);
    expect(unsyncedSendCalls[0].subject).toBe('Brand New Topic');
  });

  it('rejectsPausedAccountsAddsEmptyScopeNoticeAndFiltersPreviewRoute', async () => {
    const { env, cookie, tenantId } = await setupEnv();
    await seedConnection(env, tenantId, 'accA', 'a@example.com', ['mail.read', 'calendar.read', 'drive.read']);
    await seedConnection(env, tenantId, 'accB', 'b@example.com', ['mail.read', 'calendar.read', 'drive.read']);
    await seedConnection(env, tenantId, 'accPaused', 'paused@example.com', ['mail.read', 'calendar.read', 'drive.read'], {
      paused: true,
    });
    await seedConnection(env, tenantId, 'accOff', 'off@example.com', ['mail.read'], {
      status: 'disconnected',
    });
    await seedCalendar(env, tenantId, {
      connectionId: 'accA',
      id: 'cal_a',
      summary: 'Cal A',
      accessRole: 'owner',
      writable: true,
    });
    await seedCalendar(env, tenantId, {
      connectionId: 'accB',
      id: 'cal_b',
      summary: 'Cal B',
      accessRole: 'owner',
      writable: true,
    });
    await seedTask(env, tenantId, {
      id: 'task_route',
      version: 1,
      title: 'Shared Route Task',
      notes: '',
      status: 'open',
      kind: 'gmail',
      officialDue: { kind: 'unknown' },
      sourceRefs: [{ connectionId: 'accA', type: 'gmail', id: 'm1' }],
      override: {
        mode: 'automatic',
        destinations: [
          { connectionId: 'accA', calendarId: 'cal_a' },
          { connectionId: 'accB', calendarId: 'cal_b' },
        ],
      },
      confidence: 'clear',
      createdAt: clock.iso(),
      updatedAt: clock.iso(),
    });

    const llmRequests: any[] = [];
    const googleRequests: string[] = [];
    let llmRound = 0;

    const res = await rpcCall(
      env,
      cookie,
      'agent.run',
      {
        conversationId: 'conv_paused_preview',
        text: 'Try paused account and preview route',
        allowedConnectionIds: ['accA', 'accPaused', 'accOff'],
      },
      async (input, init) => {
        const url = String(input);
        if (url.includes('generativelanguage.googleapis.com')) {
          llmRequests.push(JSON.parse(String(init?.body ?? '{}')));
          llmRound++;
          if (llmRound === 1) {
            return geminiToolCallsResponse([
              { name: 'list_accounts', args: {} },
              { name: 'gmail_read_live', args: { connectionId: 'accPaused', messageId: 'm_p' } },
              { name: 'workenvoy_search_drive', args: { connectionId: 'accPaused', q: 'secret' } },
              { name: 'calendar_list_events_live', args: { connectionId: 'accOff', calendarId: 'primary' } },
              { name: 'preview_route', args: { taskId: 'task_route' } },
            ]);
          }
          return geminiTextResponse('Done.');
        }
        googleRequests.push(url);
        return new Response(`unexpected ${url}`, { status: 500 });
      }
    );

    expect(res.ok).toBe(true);
    expect(googleRequests).toHaveLength(0);
    const traces = res.value.toolTraces as any[];
    expect(traces[1].status).toBe('error');
    expect(traces[2].status).toBe('error');
    expect(traces[3].status).toBe('error');

    const fnResponses = llmRequests[1].contents
      .flatMap((c: any) => c.parts ?? [])
      .filter((p: any) => p.functionResponse)
      .map((p: any) => p.functionResponse);
    const accountsRes = fnResponses.find((r: any) => r.name === 'list_accounts').response.result.accounts;
    expect(accountsRes.map((a: any) => a.id)).toEqual(['accA']);

    const previewRes = fnResponses.find((r: any) => r.name === 'preview_route').response.result.preview;
    expect(previewRes.decision.destinations).toEqual([{ connectionId: 'accA', calendarId: 'cal_a' }]);

    // When only paused/disconnected accounts are passed, allowedSet is empty and system notice is appended.
    const emptyRequests: any[] = [];
    const emptyRes = await rpcCall(
      env,
      cookie,
      'agent.run',
      {
        conversationId: 'conv_only_paused',
        text: 'Check mail',
        allowedConnectionIds: ['accPaused', 'accOff'],
      },
      async (input, init) => {
        if (String(input).includes('generativelanguage.googleapis.com')) {
          emptyRequests.push(JSON.parse(String(init?.body ?? '{}')));
          return geminiTextResponse('Please toggle an account ON.');
        }
        return new Response('should not call google', { status: 500 });
      }
    );
    expect(emptyRes.ok).toBe(true);
    const sysText = JSON.stringify(emptyRequests[0].systemInstruction ?? '');
    expect(sysText).toMatch(/no connected accounts/i);
    expect(sysText).toMatch(/toggle/i);
  });

  it('capsClassroomPendingActionsAt20AndSlicesOversizedLabelsForExport', async () => {
    const longCourse = 'C'.repeat(700);
    const longTitle = 'T'.repeat(1300);

    const cap2 = await setupEnv();
    await seedConnection(cap2.env, cap2.tenantId, 'acc_edu', 'student@uni.edu', ['classroom.read']);
    let round2 = 0;
    let fnRes2: any;
    const res2 = await rpcCall(
      cap2.env,
      cap2.cookie,
      'agent.run',
      { conversationId: 'conv_cls_25', text: 'List all 24 assignments' },
      async (input, init) => {
        const url = String(input);
        if (url.includes('generativelanguage.googleapis.com')) {
          if (round2 > 0) {
            fnRes2 = JSON.parse(String(init?.body ?? '{}'))
              .contents.flatMap((c: any) => c.parts ?? [])
              .find((p: any) => p.functionResponse?.name === 'classroom_list_live')?.functionResponse?.response?.result;
          }
          round2++;
          if (round2 === 1) {
            return geminiToolCallsResponse([{ name: 'classroom_list_live', args: {} }]);
          }
          return geminiTextResponse('All 24 listed.');
        }
        if (url.includes('/v1/courses?')) {
          return new Response(
            JSON.stringify({
              courses: [
                { id: 'c1', name: longCourse, courseState: 'ACTIVE' },
                { id: 'c2', name: 'Course Two', courseState: 'ACTIVE' },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes('/courses/c1/courseWork?')) {
          return new Response(
            JSON.stringify({
              courseWork: Array.from({ length: 12 }, (_, i) => ({
                id: `c1_w${i}`,
                courseId: 'c1',
                state: 'PUBLISHED',
                title: `${i}_${longTitle}`,
                alternateLink: `https://classroom.google.com/c/c1/a/w${i}`,
              })),
            }),
            { status: 200 }
          );
        }
        if (url.includes('/courses/c2/courseWork?')) {
          return new Response(
            JSON.stringify({
              courseWork: Array.from({ length: 12 }, (_, i) => ({
                id: `c2_w${i}`,
                courseId: 'c2',
                state: 'PUBLISHED',
                title: `C2 Work ${i}`,
                alternateLink: `https://classroom.google.com/c/c2/a/w${i}`,
              })),
            }),
            { status: 200 }
          );
        }
        if (url.includes('/studentSubmissions?')) {
          const prefix = url.includes('/courses/c1/') ? 'c1_w' : 'c2_w';
          return new Response(
            JSON.stringify({
              studentSubmissions: Array.from({ length: 12 }, (_, i) => ({
                courseWorkId: `${prefix}${i}`,
                state: 'NEW',
              })),
            }),
            { status: 200 }
          );
        }
        return new Response(`unexpected ${url}`, { status: 500 });
      }
    );

    expect(res2.ok).toBe(true);
    expect(fnRes2.items).toHaveLength(24);
    expect(res2.value.assistantMessage.pendingActions).toHaveLength(20);
    expect(res2.value.pendingActions).toHaveLength(20);
    const firstCard = res2.value.assistantMessage.pendingActions[0];
    expect(firstCard.courseName.length).toBe(500);
    expect(firstCard.title.length).toBe(1000);

    const store2 = await EdgeD1Store.load(cap2.env.DB, cap2.tenantId, clock);
    let seq = 0;
    const exportSvc = new ExportService(store2, clock, { next: () => `id_${++seq}`, hash: s => s });
    expect(() => exportSvc.preview(exportSvc.create())).not.toThrow();
  });
});
