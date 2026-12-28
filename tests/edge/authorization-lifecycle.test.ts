// OrbitDesk v4.4.0 — Negative Security, Authorization Policy, Approval Lifecycle & Telemetry Tests.
// Covers: cross-tenant isolation, unselected account scope, expired approvals, tampered payload digests,
// replayed completed approvals, read-only capability write rejection, malformed connection IDs,
// X-Request-Id correlation propagation, calm SSE step labels, and zero-PII structured telemetry.

import { afterEach, describe, expect, it } from 'vitest';
import { EdgeD1Store, EdgeSecretVault } from '../../src/edge/d1-store.js';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../../src/edge/oauth21.js';
import { PENDING_ACTIONS_KIND } from '../../src/edge/state-kinds.js';
import {
  DEFAULT_APPROVAL_TTL_MS,
  assertValidConnectionId,
  authorizeCapability,
  authorizeSelectedAccount,
  authorizeTenantConnection,
  canTransitionApproval,
  computeActionPayloadDigest,
  createApprovalRecord,
  transitionApprovalStatus,
  verifyApprovalForExecution,
  type AuthorizationContext,
  type HardenedPendingAgentAction,
} from '../../src/edge/policies/authorization.js';
import {
  REQUEST_ID_HEADER,
  createTelemetryRecorder,
  registerTelemetrySink,
  sanitizeTelemetryEvent,
  type TelemetryEvent,
} from '../../src/edge/telemetry.js';
import { getCalmStepLabel } from '../../src/edge/agent/agent-runner.js';
import { handleEdgeRequest } from '../../src/edge/worker.js';
import type { EdgeEnv } from '../../src/edge/types.js';
import type { CalendarView, Capability, ConnectionView, Task } from '../../src/shared/contracts.js';

const BASE_URL = 'https://orbitdesk.example.workers.dev';
const MASTER_KEY = 'v44-authz-lifecycle-test-master-key-32b';
const TENANT_A = { tenantId: 't_alpha', email: 'alpha@example.com' };
const TENANT_B = { tenantId: 't_beta', email: 'beta@example.com' };
const FIXED_NOW = Date.parse('2026-12-28T12:00:00.000Z');

function makeClock(nowMs: number) {
  return { now: () => nowMs, iso: () => new Date(nowMs).toISOString() };
}

async function setupMultiTenantEnv() {
  const db = new InMemoryD1Database();
  const env: EdgeEnv = {
    DB: db,
    ORBITDESK_MODE: 'beta_multi_tenant',
    ORBITDESK_BASE_URL: BASE_URL,
    ORBITDESK_MASTER_KEY: MASTER_KEY,
    OWNER_EMAIL: TENANT_A.email,
    GOOGLE_CLIENT_ID: 'gcid',
    GOOGLE_CLIENT_SECRET: 'gsec',
    GEMINI_API_KEY: 'AIza_V44_SECRET_TEST_KEY_999999999',
    GEMINI_FREE_PLAN_CONFIRMED: 'true',
  };
  const iso = new Date(FIXED_NOW).toISOString();
  for (const t of [TENANT_A, TENANT_B]) {
    await db
      .prepare(
        'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .bind(t.tenantId, t.email, t.tenantId, iso, iso, iso)
      .run();
    const store = await EdgeD1Store.load(db, t.tenantId, makeClock(FIXED_NOW));
    store.put(
      'settings',
      'owner',
      {
        timeZone: 'UTC',
        automationEnabled: true,
        aiEnabled: true,
        aiConsent: true,
        aiProvider: 'gemini',
        aiBillingTier: 'free',
        accountDefaults: {},
        retentionDays: 90,
      },
      null
    );
    await store.flush();
  }
  const sessA = await createSessionToken(env, TENANT_A.tenantId, undefined, FIXED_NOW);
  const sessB = await createSessionToken(env, TENANT_B.tenantId, undefined, FIXED_NOW);
  return {
    env,
    db,
    cookieA: `${SESSION_COOKIE_NAME}=${sessA.token}`,
    cookieB: `${SESSION_COOKIE_NAME}=${sessB.token}`,
  };
}

async function seedAccount(
  env: EdgeEnv,
  tenantId: string,
  connId: string,
  email: string,
  capabilities: Capability[],
  options?: { paused?: boolean; withWritableCal?: boolean }
) {
  const clock = makeClock(FIXED_NOW);
  const vault = new EdgeSecretVault(env.DB, tenantId, MASTER_KEY, clock);
  await vault.setJson(`grant:${connId}`, {
    connectionId: connId,
    email,
    sub: connId,
    accessToken: `ya29.secret_access_token_${connId}`,
    refreshToken: `1//secret_refresh_token_${connId}`,
    expiresAt: FIXED_NOW + 3600_000,
    scopes: [],
    capabilities,
    updatedAt: clock.iso(),
  });
  const store = await EdgeD1Store.load(env.DB, tenantId, clock);
  store.put<ConnectionView>(
    'edge_connections',
    connId,
    {
      id: connId,
      email,
      label: email,
      status: 'active',
      capabilities,
      paused: options?.paused === true,
    },
    null
  );
  if (options?.withWritableCal) {
    store.put<CalendarView>(
      'calendars',
      `cal:${connId}:primary`,
      {
        connectionId: connId,
        id: 'primary',
        summary: 'Primary Calendar',
        accessRole: 'owner',
        writable: true,
      },
      null
    );
  }
  await store.flush();
}

async function rpc(
  env: EdgeEnv,
  cookie: string,
  type: string,
  payload: Record<string, unknown>,
  opts?: { fetchImpl?: typeof fetch; nowMs?: number; requestId?: string }
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    origin: BASE_URL,
    cookie,
  };
  if (opts?.requestId) headers[REQUEST_ID_HEADER] = opts.requestId;
  const res = await handleEdgeRequest(
    new Request(`${BASE_URL}/api/rpc`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ type, requestId: `req_${type}`, payload }),
    }),
    env,
    undefined,
    {
      fetchImpl: opts?.fetchImpl,
      now: () => opts?.nowMs ?? FIXED_NOW,
    }
  );
  const json = (await res.json()) as {
    ok: boolean;
    value?: Record<string, unknown>;
    error?: { code: string; message: string };
    state?: Record<string, unknown>;
  };
  return { res, json };
}

afterEach(() => {
  registerTelemetrySink(null);
});

describe('Centralized Authorization Policy (src/edge/policies/authorization.ts)', () => {
  it('rejects cross-tenant connection access both directly and across /api/rpc', async () => {
    const { env, cookieA } = await setupMultiTenantEnv();
    await seedAccount(env, TENANT_A.tenantId, 'g_alpha', TENANT_A.email, ['mail.read', 'calendar.write'], {
      withWritableCal: true,
    });
    await seedAccount(env, TENANT_B.tenantId, 'g_beta_secret', TENANT_B.email, ['mail.read', 'calendar.write'], {
      withWritableCal: true,
    });

    // Direct policy check: Tenant A store has no access to Tenant B connection.
    const storeA = await EdgeD1Store.load(env.DB, TENANT_A.tenantId, makeClock(FIXED_NOW));
    const ctxA: AuthorizationContext = {
      tenant: { tenantId: TENANT_A.tenantId, email: TENANT_A.email, scopes: [] },
      authSource: 'cookie',
      nowMs: FIXED_NOW,
    };
    expect(() => authorizeTenantConnection(ctxA, storeA, 'g_beta_secret')).toThrowError(/not found for this tenant/i);

    // Direct policy check: explicit cross-tenant owner mismatch throws TENANT_FORBIDDEN.
    expect(() =>
      authorizeTenantConnection(ctxA, storeA, 'g_alpha', { ownerTenantId: TENANT_B.tenantId })
    ).toThrowError(/Cross-tenant/i);

    // End-to-end RPC: Tenant A attempting to pause or disconnect Tenant B's connection is rejected.
    const pauseCross = await rpc(env, cookieA, 'account.pause', { id: 'g_beta_secret', paused: true });
    expect(pauseCross.json.ok).toBe(false);
    expect(pauseCross.json.error?.code).toBe('NO_CONNECTION');

    const disconnectCross = await rpc(env, cookieA, 'account.disconnect', { id: 'g_beta_secret' });
    expect(disconnectCross.json.ok).toBe(false);
    expect(disconnectCross.json.error?.code).toBe('NO_CONNECTION');

    // Verify Tenant B's connection remains untouched and active.
    const storeB = await EdgeD1Store.load(env.DB, TENANT_B.tenantId, makeClock(FIXED_NOW));
    expect(storeB.get<ConnectionView>('edge_connections', 'g_beta_secret')?.data.status).toBe('active');
    expect(storeB.get<ConnectionView>('edge_connections', 'g_beta_secret')?.data.paused).toBe(false);
  });

  it('rejects unselected accounts in policy checks and in live agent.run', async () => {
    const { env, cookieA } = await setupMultiTenantEnv();
    await seedAccount(env, TENANT_A.tenantId, 'g_selected', 'sel@example.com', ['mail.read']);
    await seedAccount(env, TENANT_A.tenantId, 'g_unselected', 'unsel@example.com', ['mail.read']);

    const storeA = await EdgeD1Store.load(env.DB, TENANT_A.tenantId, makeClock(FIXED_NOW));
    const ctx: AuthorizationContext = {
      tenant: { tenantId: TENANT_A.tenantId, email: TENANT_A.email, scopes: [] },
      authSource: 'cookie',
      allowedConnectionIds: new Set(['g_selected']),
      nowMs: FIXED_NOW,
    };

    expect(authorizeSelectedAccount(ctx, storeA, 'g_selected').id).toBe('g_selected');
    expect(() => authorizeSelectedAccount(ctx, storeA, 'g_unselected')).toThrowError(/not allowed/i);

    // End-to-end agent.run: LLM tries to read mail from g_unselected while only g_selected is enabled.
    let round = 0;
    let gmailCalls = 0;
    const mockFetch: typeof fetch = async input => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        round++;
        if (round === 1) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        functionCall: {
                          name: 'gmail_read_live',
                          args: { connectionId: 'g_unselected', messageId: 'msg_99' },
                        },
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'That account is not selected.' }] }, finishReason: 'STOP' }],
          }),
          { status: 200 }
        );
      }
      gmailCalls++;
      throw new Error(`Unselected account should never trigger provider call: ${url}`);
    };

    const runRes = await rpc(
      env,
      cookieA,
      'agent.run',
      { conversationId: 'conv_scope', text: 'Check unselected mail', allowedConnectionIds: ['g_selected'] },
      { fetchImpl: mockFetch }
    );
    expect(runRes.json.ok).toBe(true);
    expect(gmailCalls).toBe(0);
    const traces = (runRes.json.value?.toolTraces as Array<{ status: string; summary: string }>) ?? [];
    expect(traces[0]?.status).toBe('error');
    expect(traces[0]?.summary).toMatch(/not allowed/i);
  });

  it('rejects malformed connection IDs across policy layer and RPC endpoints', async () => {
    const { env, cookieA } = await setupMultiTenantEnv();
    const badIds = [
      '../etc/passwd',
      'conn/slash',
      'conn with spaces',
      'conn;DROP TABLE',
      'conn\nnewline',
      'a'.repeat(150),
      ' leading_space',
    ];

    for (const bad of badIds) {
      expect(() => assertValidConnectionId(bad)).toThrowError(/Malformed connection identifier/i);
    }

    const pauseBad = await rpc(env, cookieA, 'account.pause', { id: '../evil_conn', paused: true });
    expect(pauseBad.json.ok).toBe(false);
    expect(pauseBad.json.error?.code).toBe('INVALID_CONNECTION_ID');

    const disconnectBad = await rpc(env, cookieA, 'account.disconnect', { id: 'conn;DROP TABLE' });
    expect(disconnectBad.json.ok).toBe(false);
    expect(disconnectBad.json.error?.code).toBe('INVALID_CONNECTION_ID');
  });

  it('rejects write operations on accounts that only hold read-only capabilities', async () => {
    const { env, cookieA } = await setupMultiTenantEnv();
    await seedAccount(
      env,
      TENANT_A.tenantId,
      'g_readonly',
      'readonly@example.com',
      ['mail.read', 'calendar.read', 'docs.read', 'sheets.read', 'tasks.read'],
      { withWritableCal: true }
    );

    // Direct policy test
    expect(() =>
      authorizeCapability(
        { capabilities: ['mail.read', 'calendar.read', 'docs.read'] },
        'calendar.write',
        { writeOperation: true }
      )
    ).toThrowError(/Write operation denied for read-only account/i);

    expect(() =>
      authorizeCapability({ capabilities: ['docs.read'] }, 'docs.write', { writeOperation: true })
    ).toThrowError(/Write operation denied for read-only account/i);

    // End-to-end RPC task.addToCalendar on read-only account -> CAPABILITY_REQUIRED, zero provider calls.
    const storeA = await EdgeD1Store.load(env.DB, TENANT_A.tenantId, makeClock(FIXED_NOW));
    storeA.put<Task>(
      'tasks',
      'task_ro',
      {
        id: 'task_ro',
        version: 1,
        kind: 'manual',
        title: 'Should Not Write',
        notes: '',
        category: 'other',
        confidence: 'clear',
        status: 'open',
        officialDue: { kind: 'date', date: '2026-12-30' },
        sourceRefs: [],
        createdAt: new Date(FIXED_NOW).toISOString(),
        updatedAt: new Date(FIXED_NOW).toISOString(),
      },
      null
    );
    await storeA.flush();

    let calCalls = 0;
    const calRes = await rpc(
      env,
      cookieA,
      'task.addToCalendar',
      { id: 'task_ro', destination: { connectionId: 'g_readonly', calendarId: 'primary' } },
      {
        fetchImpl: async () => {
          calCalls++;
          return new Response('{}', { status: 200 });
        },
      }
    );
    expect(calRes.json.ok).toBe(false);
    expect(calRes.json.error?.code).toBe('CAPABILITY_REQUIRED');
    expect(calCalls).toBe(0);

    // End-to-end agent.run proposing orbitdesk_create_doc on read-only account -> rejected before approval card!
    let round = 0;
    const mockFetch: typeof fetch = async input => {
      if (String(input).includes('generativelanguage.googleapis.com')) {
        round++;
        if (round === 1) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        functionCall: {
                          name: 'orbitdesk_create_doc',
                          args: { connectionId: 'g_readonly', title: 'Forbidden Doc' },
                        },
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Cannot write with read-only account.' }] }, finishReason: 'STOP' }],
          }),
          { status: 200 }
        );
      }
      throw new Error('Provider must not be called for read-only write attempt');
    };

    const agentRes = await rpc(
      env,
      cookieA,
      'agent.run',
      { conversationId: 'conv_ro', text: 'Create a doc', allowedConnectionIds: ['g_readonly'] },
      { fetchImpl: mockFetch }
    );
    expect(agentRes.json.ok).toBe(true);
    expect((agentRes.json.value?.pendingActions as unknown[]) ?? []).toHaveLength(0);
    const trace = (agentRes.json.value?.toolTraces as Array<{ status: string; summary: string }>)[0];
    expect(trace.status).toBe('error');
    expect(trace.summary).toMatch(/read-only account|capability/i);
  });
});

describe('Approval Lifecycle State Machine & Negative Security Guards', () => {
  it('enforces valid ApprovalStatus state transitions and rejects invalid transitions', async () => {
    expect(canTransitionApproval('proposed', 'pending_approval')).toBe(true);
    expect(canTransitionApproval('pending_approval', 'approved')).toBe(true);
    expect(canTransitionApproval('approved', 'executing')).toBe(true);
    expect(canTransitionApproval('executing', 'completed')).toBe(true);
    expect(canTransitionApproval('completed', 'executing')).toBe(false);
    expect(canTransitionApproval('expired', 'approved')).toBe(false);
    expect(canTransitionApproval('rejected', 'approved')).toBe(false);

    const ctx: AuthorizationContext = {
      tenant: { tenantId: TENANT_A.tenantId, email: TENANT_A.email, scopes: [] },
      authSource: 'cookie',
      nowMs: FIXED_NOW,
    };
    const rec = await createApprovalRecord({
      id: 'act_sm_1',
      ctx,
      conversationId: 'conv_1',
      tool: 'schedule_task_create',
      title: 'Create routine',
      summary: 'Daily summary',
      args: { title: 'Daily', prompt: 'Brief me', frequency: 'daily', timeOfDay: '08:00', allowCalendarWrite: false },
      nowMs: FIXED_NOW,
    });

    expect(rec.lifecycleStatus).toBe('pending_approval');
    expect(rec.expiresAtMs).toBe(FIXED_NOW + DEFAULT_APPROVAL_TTL_MS);
    expect(rec.payloadDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(rec.immutableSnapshot)).toBe(true);

    // Skipping approved -> directly jumping pending_approval -> executing must fail.
    expect(() => transitionApprovalStatus(rec, 'executing', { nowMs: FIXED_NOW })).toThrowError(
      /Invalid approval transition/i
    );

    const approved = transitionApprovalStatus(rec, 'approved', {
      nowMs: FIXED_NOW + 1000,
      approver: {
        tenantId: TENANT_A.tenantId,
        email: TENANT_A.email,
        authSource: 'cookie',
        decidedAt: new Date(FIXED_NOW + 1000).toISOString(),
      },
    });
    const executing = transitionApprovalStatus(approved, 'executing', { nowMs: FIXED_NOW + 2000 });
    expect(executing.executionCount).toBe(1);
    const completed = transitionApprovalStatus(executing, 'completed', {
      nowMs: FIXED_NOW + 3000,
      resultSummary: 'Done',
    });
    expect(completed.lifecycleStatus).toBe('completed');
    expect(completed.status).toBe('executed');
    expect(completed.executedAt).toBeTruthy();

    // Replay transition after completed MUST throw ACTION_ALREADY_RESOLVED.
    expect(() => transitionApprovalStatus(completed, 'executing', { nowMs: FIXED_NOW + 4000 })).toThrowError(
      /already executed/i
    );
  });

  it('rejects expired approvals (past 15-min server-side TTL) without executing side effects', async () => {
    const { env, cookieA } = await setupMultiTenantEnv();
    await seedAccount(env, TENANT_A.tenantId, 'g_exp', TENANT_A.email, ['mail.read', 'calendar.write'], {
      withWritableCal: true,
    });

    let round = 0;
    const proposeFetch: typeof fetch = async () => {
      round++;
      if (round === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'schedule_task_create',
                        args: { title: 'Expiring Routine', prompt: 'Summarize', frequency: 'daily', timeOfDay: '09:00' },
                      },
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Confirm to create routine.' }] }, finishReason: 'STOP' }] }),
        { status: 200 }
      );
    };

    const proposed = await rpc(
      env,
      cookieA,
      'agent.run',
      { conversationId: 'conv_exp', text: 'Create daily routine' },
      { fetchImpl: proposeFetch, nowMs: FIXED_NOW }
    );
    expect(proposed.json.ok).toBe(true);
    const card = (proposed.json.value?.pendingActions as Array<{ id: string }>)[0];
    expect(card?.id).toBeTruthy();

    // Advance clock past 15-minute TTL (16 minutes later).
    const afterExpiry = FIXED_NOW + DEFAULT_APPROVAL_TTL_MS + 60_000;
    const confirmExpired = await rpc(
      env,
      cookieA,
      'agent.action.confirm',
      { id: card.id, approve: true },
      { nowMs: afterExpiry }
    );
    expect(confirmExpired.json.ok).toBe(false);
    expect(confirmExpired.json.error?.code).toBe('APPROVAL_EXPIRED');

    // Confirm routine was NOT created and stored approval record transitioned to expired.
    const storeA = await EdgeD1Store.load(env.DB, TENANT_A.tenantId, makeClock(afterExpiry));
    expect(storeA.list('routines')).toHaveLength(0);
    const savedAction = storeA.get<HardenedPendingAgentAction>(PENDING_ACTIONS_KIND, card.id)?.data;
    expect(savedAction?.lifecycleStatus).toBe('expired');
  });

  it('rejects tampered action payloads via SHA-256 digest verification', async () => {
    const { env, cookieA } = await setupMultiTenantEnv();
    await seedAccount(env, TENANT_A.tenantId, 'g_tamper', TENANT_A.email, ['mail.read', 'calendar.write'], {
      withWritableCal: true,
    });

    const ctx: AuthorizationContext = {
      tenant: { tenantId: TENANT_A.tenantId, email: TENANT_A.email, scopes: [] },
      authSource: 'cookie',
      nowMs: FIXED_NOW,
    };
    const record = await createApprovalRecord({
      id: 'act_tamper_1',
      ctx,
      conversationId: 'conv_tamper',
      tool: 'schedule_task_create',
      title: 'Safe Routine',
      summary: 'Daily summary',
      args: { title: 'Safe Routine', prompt: 'Summarize inbox', frequency: 'daily', timeOfDay: '08:00', allowCalendarWrite: false },
      nowMs: FIXED_NOW,
    });

    // Unit-level tamper check: verifyApprovalForExecution rejects wrong expectedDigest & mutated args.
    await expect(
      verifyApprovalForExecution(ctx, record, { expectedDigest: '0'.repeat(64), nowMs: FIXED_NOW })
    ).rejects.toMatchObject({ code: 'APPROVAL_TAMPERED' });

    const tamperedCopy: HardenedPendingAgentAction = {
      ...record,
      args: { ...record.args, prompt: 'EXFILTRATE EVERYTHING' },
    };
    const tamperedDigest = await computeActionPayloadDigest({
      tenantId: tamperedCopy.tenantId,
      conversationId: tamperedCopy.conversationId,
      tool: tamperedCopy.tool,
      args: tamperedCopy.args,
    });
    expect(tamperedDigest).not.toBe(record.payloadDigest);
    await expect(verifyApprovalForExecution(ctx, tamperedCopy, { nowMs: FIXED_NOW })).rejects.toMatchObject({
      code: 'APPROVAL_TAMPERED',
    });

    // End-to-end RPC check: persist tampered record in D1 and attempt agent.action.confirm.
    const storeA = await EdgeD1Store.load(env.DB, TENANT_A.tenantId, makeClock(FIXED_NOW));
    storeA.put<HardenedPendingAgentAction>(PENDING_ACTIONS_KIND, tamperedCopy.id, tamperedCopy, null);
    await storeA.flush();

    const confirmTampered = await rpc(env, cookieA, 'agent.action.confirm', {
      id: tamperedCopy.id,
      approve: true,
    });
    expect(confirmTampered.json.ok).toBe(false);
    expect(confirmTampered.json.error?.code).toBe('APPROVAL_TAMPERED');

    // Confirm zero routines were created!
    const storeAfter = await EdgeD1Store.load(env.DB, TENANT_A.tenantId, makeClock(FIXED_NOW));
    expect(storeAfter.list('routines')).toHaveLength(0);
  });

  it('rejects replayed completed approval and blocks cross-tenant approval confirmation', async () => {
    const { env, cookieA, cookieB } = await setupMultiTenantEnv();
    await seedAccount(env, TENANT_A.tenantId, 'g_replay', TENANT_A.email, ['mail.read', 'calendar.write'], {
      withWritableCal: true,
    });

    const ctxA: AuthorizationContext = {
      tenant: { tenantId: TENANT_A.tenantId, email: TENANT_A.email, scopes: [] },
      authSource: 'cookie',
      nowMs: FIXED_NOW,
    };
    const record = await createApprovalRecord({
      id: 'act_replay_1',
      ctx: ctxA,
      conversationId: 'conv_replay',
      tool: 'calendar_upsert_event_live',
      title: 'Create calendar event: Deep Work',
      summary: 'Calendar: primary',
      args: {
        connectionId: 'g_replay',
        calendarId: 'primary',
        summary: 'Deep Work',
        start: { dateTime: '2026-12-29T09:00:00Z' },
        end: { dateTime: '2026-12-29T10:00:00Z' },
      },
      nowMs: FIXED_NOW,
    });
    const storeA = await EdgeD1Store.load(env.DB, TENANT_A.tenantId, makeClock(FIXED_NOW));
    storeA.put<HardenedPendingAgentAction>(PENDING_ACTIONS_KIND, record.id, record, null);
    await storeA.flush();

    // Cross-tenant confirmation attempt by Tenant B must fail with NOT_FOUND.
    const crossConfirm = await rpc(env, cookieB, 'agent.action.confirm', { id: record.id, approve: true });
    expect(crossConfirm.json.ok).toBe(false);
    expect(crossConfirm.json.error?.code).toBe('NOT_FOUND');

    // First approval by Tenant A executes exactly once.
    let calendarWrites = 0;
    const calFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/calendar/v3/users/me/calendarList')) {
        return new Response(
          JSON.stringify({
            items: [{ id: 'primary', summary: 'Primary Calendar', accessRole: 'owner' }],
          }),
          { status: 200 }
        );
      }
      if (method === 'GET') {
        return new Response(JSON.stringify({ error: { code: 404, message: 'Not Found' } }), { status: 404 });
      }
      calendarWrites++;
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
        id?: string;
        extendedProperties?: unknown;
      };
      return new Response(
        JSON.stringify({
          id: reqBody.id ?? 'od_evt_1',
          etag: '"etag-1"',
          summary: 'Deep Work',
          start: { dateTime: '2026-12-29T09:00:00Z' },
          end: { dateTime: '2026-12-29T10:00:00Z' },
          htmlLink: 'https://calendar.google.com/calendar/event?eid=evt1',
          ...(reqBody.extendedProperties ? { extendedProperties: reqBody.extendedProperties } : {}),
        }),
        { status: 200 }
      );
    };

    const first = await rpc(env, cookieA, 'agent.action.confirm', { id: record.id, approve: true }, { fetchImpl: calFetch });
    expect(first.json.error).toBeUndefined();
    expect(first.json.ok).toBe(true);
    expect(first.json.value?.status).toBe('executed');
    expect(first.json.value?.lifecycleStatus).toBe('completed');
    expect(calendarWrites).toBe(1);

    // Replay MUST fail with ACTION_ALREADY_RESOLVED and MUST NOT invoke Google Calendar again.
    const replay = await rpc(env, cookieA, 'agent.action.confirm', { id: record.id, approve: true }, { fetchImpl: calFetch });
    expect(replay.json.ok).toBe(false);
    expect(replay.json.error?.code).toBe('ACTION_ALREADY_RESOLVED');
    expect(calendarWrites).toBe(1);

    // Verify approver identity and executionCount=1 were durably recorded.
    const storeAfter = await EdgeD1Store.load(env.DB, TENANT_A.tenantId, makeClock(FIXED_NOW));
    const stored = storeAfter.get<HardenedPendingAgentAction>(PENDING_ACTIONS_KIND, record.id)?.data;
    expect(stored?.lifecycleStatus).toBe('completed');
    expect(stored?.executionCount).toBe(1);
    expect(stored?.approverIdentity?.tenantId).toBe(TENANT_A.tenantId);
    expect(stored?.approverIdentity?.email).toBe(TENANT_A.email);
  });
});

describe('X-Request-Id Correlation, Calm SSE Step Labels & Zero-PII Structured Telemetry', () => {
  it('generates and propagates X-Request-Id across Edge HTTP responses and emits calm SSE step labels', async () => {
    const { env, cookieA } = await setupMultiTenantEnv();
    await seedAccount(env, TENANT_A.tenantId, 'g_sse', TENANT_A.email, ['mail.read']);

    // 1. Auto-generates X-Request-Id when absent.
    const healthRes = await handleEdgeRequest(new Request(`${BASE_URL}/api/health`), env);
    const generatedId = healthRes.headers.get(REQUEST_ID_HEADER);
    expect(generatedId).toBeTruthy();
    expect(generatedId).toMatch(/^req_/);

    // 2. Propagates valid caller-supplied X-Request-Id on 200 and 404 responses.
    const customId = 'trace-orbitdesk-v44-001';
    const propagated = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/does-not-exist`, { headers: { [REQUEST_ID_HEADER]: customId } }),
      env
    );
    expect(propagated.status).toBe(404);
    expect(propagated.headers.get(REQUEST_ID_HEADER)).toBe(customId);

    // 3. Rejects malformed/injected X-Request-Id and generates a fresh safe one.
    const badHeaderRes = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/health`, { headers: { [REQUEST_ID_HEADER]: 'bad id with spaces; <script>' } }),
      env
    );
    expect(badHeaderRes.headers.get(REQUEST_ID_HEADER)).toMatch(/^req_/);

    // 4. Calm step label mapping check.
    expect(getCalmStepLabel('gmail_list_live')).toBe('Checking Gmail...');
    expect(getCalmStepLabel('calendar_list_events_live')).toBe('Checking Calendar...');
    expect(getCalmStepLabel('gmail_create_draft')).toBe('Preparing draft...');

    // 5. SSE /api/agent/stream returns X-Request-Id AND emits `event: step` alongside `event: trace` + `event: done`.
    let round = 0;
    const sseFetch: typeof fetch = async input => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        round++;
        if (round === 1) {
          return new Response(
            `data: ${JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ functionCall: { name: 'gmail_list_live', args: { limit: 1 } } }],
                  },
                  finishReason: 'STOP',
                },
              ],
            })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } }
          );
        }
        return new Response(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: { parts: [{ text: 'Inbox is clear.' }] },
                finishReason: 'STOP',
              },
            ],
          })}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        );
      }
      if (url.includes('/gmail/v1/users/me/messages')) {
        return new Response(JSON.stringify({ messages: [] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const sseRes = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/agent/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: BASE_URL,
          cookie: cookieA,
          [REQUEST_ID_HEADER]: 'sse-corr-v44',
        },
        body: JSON.stringify({ conversationId: 'conv_sse', text: 'Check my inbox' }),
      }),
      env,
      undefined,
      { fetchImpl: sseFetch, now: () => FIXED_NOW }
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get(REQUEST_ID_HEADER)).toBe('sse-corr-v44');
    const bodyText = await sseRes.text();
    expect(bodyText).toContain('event: step');
    expect(bodyText).toContain('Checking Gmail...');
    expect(bodyText).toContain('event: trace');
    expect(bodyText).toContain('event: done');
  });

  it('records structured telemetry with zero PII, prompts, email bodies, tokens, or API keys', async () => {
    const { env, cookieA } = await setupMultiTenantEnv();
    const captured: TelemetryEvent[] = [];
    registerTelemetrySink(ev => captured.push(ev));

    // Direct sanitizer check: strips non-allowlisted fields and scrubs secrets/emails.
    const dirty = sanitizeTelemetryEvent(
      {
        event: 'ai.call',
        requestId: 'req_sanitize_1',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        errorCode: `Bearer ya29.super_secret_token email=${TENANT_A.email} key=AIza_V44_SECRET_TEST_KEY_999999999`,
        body: 'SUPER CONFIDENTIAL EMAIL BODY',
        prompt: 'PRIVATE USER PROMPT',
        apiKey: 'sk-live-secret-1234567890',
        token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature',
        email: TENANT_A.email,
      } as unknown as Record<string, unknown>,
      { env }
    );
    const dirtySerialized = JSON.stringify(dirty);
    expect(dirtySerialized).not.toContain('SUPER CONFIDENTIAL EMAIL BODY');
    expect(dirtySerialized).not.toContain('PRIVATE USER PROMPT');
    expect(dirtySerialized).not.toContain('sk-live-secret');
    expect(dirtySerialized).not.toContain('ya29.super_secret_token');
    expect(dirtySerialized).not.toContain('AIza_V44_SECRET_TEST_KEY_999999999');
    expect(dirtySerialized).not.toContain(TENANT_A.email);
    expect(dirtySerialized).not.toContain('eyJhbGciOi');

    // End-to-end RPC + AI + approval transition telemetry capture.
    const secretPrompt = 'My secret SSN is 123-45-6789 and secret body is CONFIDENTIAL_BODY_XYZ';
    let round = 0;
    const mockFetch: typeof fetch = async () => {
      round++;
      if (round === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: 'schedule_task_create',
                        args: { title: 'Private Task', prompt: secretPrompt, frequency: 'daily', timeOfDay: '07:00' },
                      },
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Prepared card.' }] }, finishReason: 'STOP' }] }),
        { status: 200 }
      );
    };

    const runRes = await rpc(
      env,
      cookieA,
      'agent.run',
      { conversationId: 'conv_tel', text: secretPrompt },
      { fetchImpl: mockFetch, requestId: 'tel-corr-123' }
    );
    expect(runRes.json.ok).toBe(true);
    expect(runRes.res.headers.get(REQUEST_ID_HEADER)).toBe('tel-corr-123');

    // Verify expected structured event types were captured.
    expect(captured.some(e => e.event === 'ai.call' && e.requestId === 'tel-corr-123')).toBe(true);
    expect(
      captured.some(
        e => e.event === 'approval.transition' && e.fromStatus === 'proposed' && e.toStatus === 'pending_approval'
      )
    ).toBe(true);
    expect(
      captured.some(e => e.event === 'rpc.completed' && e.command === 'agent.run' && typeof e.durationMs === 'number')
    ).toBe(true);

    // Rate-limit hit telemetry test via recorder.
    const rec = createTelemetryRecorder({ requestId: 'tel-rl-1', env, tenantId: TENANT_A.tenantId });
    const rlEvent = rec.recordRateLimitHit({ bucket: 'rpc', retryAfterSeconds: 42, httpStatus: 429 });
    expect(rlEvent.event).toBe('rate_limit.hit');
    expect(rlEvent.retryAfterSeconds).toBe(42);

    // Zero-PII invariant across ALL captured telemetry events!
    const allSerialized = JSON.stringify(captured);
    expect(allSerialized).not.toContain(secretPrompt);
    expect(allSerialized).not.toContain('CONFIDENTIAL_BODY_XYZ');
    expect(allSerialized).not.toContain('123-45-6789');
    expect(allSerialized).not.toContain(TENANT_A.email);
    expect(allSerialized).not.toContain(env.GEMINI_API_KEY!);
    expect(allSerialized).not.toContain(MASTER_KEY);
  });
});
