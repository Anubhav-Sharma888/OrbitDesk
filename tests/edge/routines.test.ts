import { describe, expect, it } from 'vitest';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { EdgeD1Store, EdgeSecretVault } from '../../src/edge/d1-store.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../../src/edge/oauth21.js';
import { handleEdgeRequest, handleEdgeScheduled } from '../../src/edge/worker.js';
import {
  isRoutineDue,
  listRoutines,
  localDateKeyAndClock,
  saveRoutine,
} from '../../src/edge/routines.js';
import type { EdgeEnv } from '../../src/edge/types.js';
import type { ScheduledRoutine, Settings } from '../../src/shared/contracts.js';

const BASE_URL = 'https://orbitdesk.example.workers.dev';
const MASTER_KEY = 'routines-test-master-key-32-bytes!!!!';

async function setupEnv(overrides: Partial<EdgeEnv> = {}) {
  const db = new InMemoryD1Database();
  const env: EdgeEnv = {
    DB: db,
    ORBITDESK_MODE: 'self_hosted',
    ORBITDESK_BASE_URL: BASE_URL,
    ORBITDESK_MASTER_KEY: MASTER_KEY,
    OWNER_EMAIL: 'owner@example.com',
    GOOGLE_CLIENT_ID: 'gcid',
    GOOGLE_CLIENT_SECRET: 'gsec',
    ...overrides,
  };
  const iso = '2026-12-23T02:45:00.000Z';
  await db
    .prepare('INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind('t_owner', 'owner@example.com', 'Owner', iso, iso, iso)
    .run();
  const session = await createSessionToken(env, 't_owner');
  return { db, env, cookie: `${SESSION_COOKIE_NAME}=${session.token}` };
}

async function seedSettings(env: EdgeEnv, patch: Partial<Settings>) {
  const store = await EdgeD1Store.load(env.DB, 't_owner');
  const current = store.get<Settings>('settings', 'owner')?.data ?? {
    timeZone: 'Asia/Kolkata',
    automationEnabled: false,
    aiEnabled: false,
    aiConsent: false,
    accountDefaults: {},
    retentionDays: 90,
  };
  store.put('settings', 'owner', { ...current, ...patch }, store.get('settings', 'owner')?.version ?? null);
  await store.flush();
}

describe('Scheduled agent routines', () => {
  it('matches timezone-aware HH:MM windows, frequency rules, and prevents double-run on same dateKey', () => {
    // 2026-12-23T02:45:00Z = Wednesday 08:15 IST (Asia/Kolkata = UTC+05:30)
    const wedIst = Date.parse('2026-12-23T02:45:00.000Z');
    const local = localDateKeyAndClock(wedIst, 'Asia/Kolkata');
    expect(local.dateKey).toBe('2026-12-23');
    expect(local.hhmm).toBe('08:15');
    expect(local.dayOfWeek).toBe(3); // Wednesday

    const baseRoutine: ScheduledRoutine = {
      id: 'r1',
      version: 1,
      title: 'Morning brief',
      prompt: 'Summarize unread mail',
      enabled: true,
      frequency: 'weekdays',
      timeOfDay: '08:00',
      timeZone: 'Asia/Kolkata',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    };

    expect(isRoutineDue(baseRoutine, wedIst)).toBe(true);
    // Already ran on same local dateKey
    expect(isRoutineDue({ ...baseRoutine, lastRunDateKey: '2026-12-23' }, wedIst)).toBe(false);
    // Disabled
    expect(isRoutineDue({ ...baseRoutine, enabled: false }, wedIst)).toBe(false);
    // Outside 60-minute window (09:05 IST)
    expect(isRoutineDue(baseRoutine, Date.parse('2026-12-23T03:35:00.000Z'))).toBe(false);
    // Before target time (07:55 IST)
    expect(isRoutineDue(baseRoutine, Date.parse('2026-12-23T02:25:00.000Z'))).toBe(false);
    // Weekdays skips Saturday (2026-12-26)
    expect(isRoutineDue(baseRoutine, Date.parse('2026-12-26T02:45:00.000Z'))).toBe(false);
    // Weekly only runs on matching dayOfWeek
    expect(isRoutineDue({ ...baseRoutine, frequency: 'weekly', dayOfWeek: 3 }, wedIst)).toBe(true);
    expect(isRoutineDue({ ...baseRoutine, frequency: 'weekly', dayOfWeek: 1 }, wedIst)).toBe(false);
  });

  it('skips execution when automationEnabled is false', async () => {
    const { env } = await setupEnv({ GEMINI_API_KEY: 'AIza_TEST_KEY_123456', GEMINI_FREE_PLAN_CONFIRMED: 'true' });
    await seedSettings(env, { automationEnabled: false, aiEnabled: true, aiConsent: true, aiProvider: 'gemini' });

    const wedIst = Date.parse('2026-12-23T02:45:00.000Z');
    const store = await EdgeD1Store.load(env.DB, 't_owner');
    saveRoutine(
      store,
      { now: () => wedIst, iso: () => new Date(wedIst).toISOString() },
      { next: () => 'r_auto_off', hash: s => s },
      { title: 'Brief', prompt: 'Check mail', frequency: 'daily', timeOfDay: '08:00', timeZone: 'Asia/Kolkata' },
      'Asia/Kolkata'
    );
    await store.flush();

    let aiCalls = 0;
    await handleEdgeScheduled({ scheduledTime: wedIst }, env, undefined, {
      now: () => wedIst,
      fetchImpl: async () => {
        aiCalls++;
        return new Response('{}', { status: 500 });
      },
    });
    expect(aiCalls).toBe(0);
    const reloaded = await EdgeD1Store.load(env.DB, 't_owner');
    expect(listRoutines(reloaded)[0].lastRunDateKey).toBeUndefined();
  });

  it('runs at most 1 due routine per tenant per cron tick, writes assistant message, never sends email, and skips re-running same dateKey', async () => {
    const userKey = 'AIza_ROUTINE_KEY_777777';
    const { env } = await setupEnv();
    await seedSettings(env, {
      automationEnabled: true,
      aiEnabled: true,
      aiConsent: true,
      aiProvider: 'gemini',
      aiModel: 'gemini-3.8-flash',
      aiBillingTier: 'free',
    });

    const vault = new EdgeSecretVault(env.DB, 't_owner', MASTER_KEY);
    await vault.setJson('ai_keys:gemini', {
      apiKeys: [userKey],
      tier: 'free',
      model: 'gemini-3.8-flash',
      freePlanConfirmed: true,
      paygConfirmed: false,
      updatedAt: '2026-12-23T02:00:00.000Z',
    });

    const wedIst = Date.parse('2026-12-23T02:45:00.000Z');
    const clock = { now: () => wedIst, iso: () => new Date(wedIst).toISOString() };
    let seq = 0;
    const ids = { next: () => `r_${++seq}`, hash: (s: string) => s };
    const store = await EdgeD1Store.load(env.DB, 't_owner');
    saveRoutine(store, clock, ids, { title: 'First Routine', prompt: 'Check inbox 1', frequency: 'daily', timeOfDay: '08:00', timeZone: 'Asia/Kolkata' }, 'Asia/Kolkata');
    saveRoutine(store, clock, ids, { title: 'Second Routine', prompt: 'Check inbox 2', frequency: 'daily', timeOfDay: '08:05', timeZone: 'Asia/Kolkata' }, 'Asia/Kolkata');
    await store.flush();

    let geminiCalls = 0;
    let gmailSendCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/messages/send')) {
        gmailSendCalls++;
        return new Response('forbidden', { status: 403 });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        geminiCalls++;
        const body = JSON.parse(String(init?.body ?? '{}'));
        const toolNames = (body.tools?.[0]?.functionDeclarations ?? []).map((t: any) => t.name);
        expect(toolNames).not.toContain('send_email');
        expect(toolNames).not.toContain('draft.send');
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Morning brief complete — zero emails sent.' }] }, finishReason: 'STOP' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('unexpected ' + url, { status: 500 });
    };

    // Tick 1: executes ONLY the first due routine
    await handleEdgeScheduled({ scheduledTime: wedIst }, env, undefined, { now: () => wedIst, fetchImpl: mockFetch });
    expect(geminiCalls).toBe(1);
    expect(gmailSendCalls).toBe(0);

    let after1 = listRoutines(await EdgeD1Store.load(env.DB, 't_owner'));
    const r1 = after1.find(r => r.title === 'First Routine')!;
    const r2 = after1.find(r => r.title === 'Second Routine')!;
    expect(r1.lastRunStatus).toBe('success');
    expect(r1.lastRunDateKey).toBe('2026-12-23');
    expect(r1.lastRunSummary).toContain('Morning brief complete');
    expect(r1.conversationId).toBeTruthy();
    expect(r2.lastRunDateKey).toBeUndefined();

    // Verify assistant message persisted in conversation
    const afterStore = await EdgeD1Store.load(env.DB, 't_owner');
    const msgs = afterStore.list<any>('messages').map(m => m.data).filter(m => m.conversationId === r1.conversationId);
    expect(msgs.some(m => m.role === 'assistant' && m.text.includes('Morning brief complete'))).toBe(true);

    // Tick 2 (10 min later): skips r1 (same dateKey), runs r2
    const tick2 = wedIst + 10 * 60_000;
    await handleEdgeScheduled({ scheduledTime: tick2 }, env, undefined, { now: () => tick2, fetchImpl: mockFetch });
    expect(geminiCalls).toBe(2);
    const after2 = listRoutines(await EdgeD1Store.load(env.DB, 't_owner'));
    expect(after2.find(r => r.title === 'Second Routine')!.lastRunStatus).toBe('success');

    // Tick 3 (20 min later): both ran today -> 0 more AI calls
    const tick3 = wedIst + 20 * 60_000;
    await handleEdgeScheduled({ scheduledTime: tick3 }, env, undefined, { now: () => tick3, fetchImpl: mockFetch });
    expect(geminiCalls).toBe(2);
  });

  it('records sanitized error status safely when the API key fails in cron', async () => {
    const badKey = 'AIza_BROKEN_KEY_SECRET_444444';
    const { env } = await setupEnv();
    await seedSettings(env, {
      automationEnabled: true,
      aiEnabled: true,
      aiConsent: true,
      aiProvider: 'gemini',
      aiModel: 'gemini-3.8-flash',
      aiBillingTier: 'free',
    });

    const vault = new EdgeSecretVault(env.DB, 't_owner', MASTER_KEY);
    await vault.setJson('ai_keys:gemini', {
      apiKeys: [badKey],
      tier: 'free',
      model: 'gemini-3.8-flash',
      freePlanConfirmed: true,
      paygConfirmed: false,
      updatedAt: '2026-12-23T02:00:00.000Z',
    });

    const wedIst = Date.parse('2026-12-23T02:45:00.000Z');
    const store = await EdgeD1Store.load(env.DB, 't_owner');
    saveRoutine(
      store,
      { now: () => wedIst, iso: () => new Date(wedIst).toISOString() },
      { next: () => 'r_err', hash: s => s },
      { title: 'Broken Key Routine', prompt: 'Try running', frequency: 'daily', timeOfDay: '08:00', timeZone: 'Asia/Kolkata' },
      'Asia/Kolkata'
    );
    await store.flush();

    const result = await handleEdgeScheduled({ scheduledTime: wedIst }, env, undefined, {
      now: () => wedIst,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: `Invalid key ${badKey}` } }), { status: 401 }),
    });
    expect(result.warnings.join(' ')).not.toContain(badKey);
    const updated = listRoutines(await EdgeD1Store.load(env.DB, 't_owner'))[0];
    expect(updated.lastRunStatus).toBe('error');
    expect(updated.lastRunDateKey).toBe('2026-12-23');
    expect(updated.lastRunSummary).not.toContain(badKey);
  });

  it('supports full routine CRUD via /api/rpc (save, runNow, delete)', async () => {
    const { env, cookie } = await setupEnv({
      GEMINI_API_KEY: 'AIza_RPC_KEY_123456',
      GEMINI_FREE_PLAN_CONFIRMED: 'true',
    });
    await seedSettings(env, {
      automationEnabled: false,
      aiEnabled: true,
      aiConsent: true,
      aiProvider: 'gemini',
      aiModel: 'gemini-3.8-flash',
      aiBillingTier: 'free',
    });

    const callRpc = async (type: string, payload: Record<string, unknown>, fetchImpl?: typeof fetch) => {
      const res = await handleEdgeRequest(
        new Request(`${BASE_URL}/api/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE_URL },
          body: JSON.stringify({ type, requestId: `r-${type}-${Math.random()}`, payload }),
        }),
        env,
        undefined,
        fetchImpl ? { fetchImpl } : undefined
      );
      return (await res.json()) as { ok: boolean; value?: any; state?: any; error?: { code: string; message: string } };
    };

    const created = await callRpc('routine.save', {
      title: 'Evening check',
      prompt: 'List upcoming deadlines',
      frequency: 'daily',
      timeOfDay: '18:00',
      timeZone: 'Asia/Kolkata',
    });
    expect(created.ok).toBe(true);
    const id = created.value.id;
    expect(created.state.routines).toHaveLength(1);

    const runRes = await callRpc(
      'routine.runNow',
      { id },
      async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '2 deadlines upcoming.' }] }, finishReason: 'STOP' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );
    expect(runRes.ok).toBe(true);
    expect(runRes.value.routine.lastRunStatus).toBe('success');
    expect(runRes.value.routine.lastRunSummary).toContain('2 deadlines upcoming.');

    const deleted = await callRpc('routine.delete', { id, version: runRes.value.routine.version });
    expect(deleted.ok).toBe(true);
    expect(deleted.state.routines).toHaveLength(0);
  });
});
