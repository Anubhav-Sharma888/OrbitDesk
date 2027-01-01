import { describe, expect, it } from 'vitest';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { EdgeD1Store, EdgeSecretVault } from '../../src/edge/d1-store.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../../src/edge/oauth21.js';
import { handleEdgeRequest, handleEdgeScheduled } from '../../src/edge/worker.js';
import {
  MAX_ROUTINE_RUN_HISTORY,
  computeNextRoutineRunIso,
  isRoutineDue,
  listRoutines,
  localDateKeyAndClock,
  recordRoutineOutcome,
  saveRoutine,
} from '../../src/edge/routines.js';
import type { EdgeEnv } from '../../src/edge/types.js';
import { AppError, type ScheduledRoutine, type Settings } from '../../src/shared/contracts.js';

const BASE_URL = 'https://workenvoy.example.workers.dev';
const MASTER_KEY = 'routines-test-master-key-32-bytes!!!!';

async function setupEnv(overrides: Partial<EdgeEnv> = {}) {
  const db = new InMemoryD1Database();
  const env: EdgeEnv = {
    DB: db,
    WORKENVOY_MODE: 'self_hosted',
    WORKENVOY_BASE_URL: BASE_URL,
    WORKENVOY_MASTER_KEY: MASTER_KEY,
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

  it('supports all 6 frequencies (once, hourly, daily, weekdays, weekly, monthly), month-end clamping, and computeNextRoutineRunIso', () => {
    const base: Omit<ScheduledRoutine, 'frequency' | 'timeOfDay'> = {
      id: 'r_freq',
      version: 1,
      title: 'Schedule test',
      prompt: 'Check deadlines',
      enabled: true,
      timeZone: 'Asia/Kolkata',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    // 1. ONCE: fires once on runDate at timeOfDay, never after lastRunAt
    const onceRoutine: ScheduledRoutine = {
      ...base,
      frequency: 'once',
      runDate: '2026-12-23',
      timeOfDay: '08:00',
    };
    const beforeOnce = Date.parse('2026-12-23T02:00:00.000Z'); // 07:30 IST
    const duringOnce = Date.parse('2026-12-23T02:45:00.000Z'); // 08:15 IST
    const nextDay = Date.parse('2026-12-24T02:45:00.000Z');
    expect(isRoutineDue(onceRoutine, beforeOnce)).toBe(false);
    expect(isRoutineDue(onceRoutine, duringOnce)).toBe(true);
    expect(isRoutineDue(onceRoutine, nextDay)).toBe(false);
    expect(isRoutineDue({ ...onceRoutine, lastRunAt: '2026-12-23T02:45:00.000Z' }, duringOnce)).toBe(false);
    expect(computeNextRoutineRunIso(onceRoutine, beforeOnce)).toBe('2026-12-23T02:30:00.000Z');
    expect(computeNextRoutineRunIso({ ...onceRoutine, lastRunAt: '2026-12-23T02:45:00.000Z' }, duringOnce)).toBeUndefined();

    // 2. HOURLY: fires immediately if never run, then every intervalHours * 3600_000 ms
    const hourlyRoutine: ScheduledRoutine = {
      ...base,
      frequency: 'hourly',
      intervalHours: 3,
      timeOfDay: '00:00',
    };
    const t0 = Date.parse('2026-12-23T06:00:00.000Z');
    expect(isRoutineDue(hourlyRoutine, t0)).toBe(true);
    expect(computeNextRoutineRunIso(hourlyRoutine, t0)).toBe('2026-12-23T06:00:00.000Z');

    const ranHourly: ScheduledRoutine = { ...hourlyRoutine, lastRunAt: '2026-12-23T06:00:00.000Z' };
    expect(isRoutineDue(ranHourly, t0 + 2 * 3_600_000 + 59 * 60_000)).toBe(false);
    expect(isRoutineDue(ranHourly, t0 + 3 * 3_600_000)).toBe(true);
    expect(computeNextRoutineRunIso(ranHourly, t0 + 60_000)).toBe('2026-12-23T09:00:00.000Z');

    // 3. DAILY
    const dailyRoutine: ScheduledRoutine = { ...base, frequency: 'daily', timeOfDay: '09:00', timeZone: 'UTC' };
    expect(isRoutineDue(dailyRoutine, Date.parse('2026-12-23T09:15:00.000Z'))).toBe(true);
    expect(computeNextRoutineRunIso(dailyRoutine, Date.parse('2026-12-23T08:00:00.000Z'))).toBe('2026-12-23T09:00:00.000Z');
    expect(
      computeNextRoutineRunIso({ ...dailyRoutine, lastRunDateKey: '2026-12-23' }, Date.parse('2026-12-23T09:05:00.000Z'))
    ).toBe('2026-12-24T09:00:00.000Z');

    // 4. WEEKDAYS (Friday after run -> Monday)
    const weekdaysRoutine: ScheduledRoutine = { ...base, frequency: 'weekdays', timeOfDay: '09:00', timeZone: 'UTC' };
    // 2026-12-25 is Friday; next weekday is Monday 2026-12-28
    expect(
      computeNextRoutineRunIso({ ...weekdaysRoutine, lastRunDateKey: '2026-12-25' }, Date.parse('2026-12-25T10:00:00.000Z'))
    ).toBe('2026-12-28T09:00:00.000Z');

    // 5. WEEKLY (Wed -> next Wed)
    const weeklyRoutine: ScheduledRoutine = { ...base, frequency: 'weekly', dayOfWeek: 3, timeOfDay: '09:00', timeZone: 'UTC' };
    expect(
      computeNextRoutineRunIso({ ...weeklyRoutine, lastRunDateKey: '2026-12-23' }, Date.parse('2026-12-23T09:10:00.000Z'))
    ).toBe('2026-12-30T09:00:00.000Z');

    // 6. MONTHLY with dayOfMonth clamping (28 / 29 / 30 / 31)
    const monthly31: ScheduledRoutine = {
      ...base,
      frequency: 'monthly',
      dayOfMonth: 31,
      timeOfDay: '09:00',
      timeZone: 'UTC',
    };
    // Non-leap Feb 2026 clamps 31 -> 28
    expect(isRoutineDue(monthly31, Date.parse('2026-02-27T09:15:00.000Z'))).toBe(false);
    expect(isRoutineDue(monthly31, Date.parse('2026-02-28T09:15:00.000Z'))).toBe(true);
    // Leap Feb 2028 clamps 31 -> 29 (does NOT fire on Feb 28)
    expect(isRoutineDue(monthly31, Date.parse('2028-02-28T09:15:00.000Z'))).toBe(false);
    expect(isRoutineDue(monthly31, Date.parse('2028-02-29T09:15:00.000Z'))).toBe(true);
    // April 2026 clamps 31 -> 30
    expect(isRoutineDue(monthly31, Date.parse('2026-04-30T09:15:00.000Z'))).toBe(true);
    // January 2026 uses 31
    expect(isRoutineDue(monthly31, Date.parse('2026-01-30T09:15:00.000Z'))).toBe(false);
    expect(isRoutineDue(monthly31, Date.parse('2026-01-31T09:15:00.000Z'))).toBe(true);
    // Next run after Jan 31 lands on Feb 28
    expect(
      computeNextRoutineRunIso({ ...monthly31, lastRunDateKey: '2026-01-31' }, Date.parse('2026-01-31T10:00:00.000Z'))
    ).toBe('2026-02-28T09:00:00.000Z');
  });

  it('persists allowCalendarWrite (default false), bounds runHistory to 5 entries, validates once runDate, and auto-disables once tasks on completion', async () => {
    const { env } = await setupEnv();
    const baseMs = Date.parse('2026-12-23T02:00:00.000Z');
    const makeClockAt = (ms: number) => ({ now: () => ms, iso: () => new Date(ms).toISOString() });
    let seq = 0;
    const ids = { next: () => `rt_${++seq}`, hash: (s: string) => s };
    const store = await EdgeD1Store.load(env.DB, 't_owner');

    // Rejects 'once' without valid runDate
    expect(() =>
      saveRoutine(
        store,
        makeClockAt(baseMs),
        ids,
        { title: 'Missing date', prompt: 'Ping', frequency: 'once', timeOfDay: '08:00' },
        'Asia/Kolkata'
      )
    ).toThrow(AppError);

    expect(() =>
      saveRoutine(
        store,
        makeClockAt(baseMs),
        ids,
        { title: 'Invalid calendar date', prompt: 'Ping', frequency: 'once', runDate: '2026-02-31', timeOfDay: '08:00' },
        'Asia/Kolkata'
      )
    ).toThrow(AppError);

    // Defaults allowCalendarWrite to false
    const onceTask = saveRoutine(
      store,
      makeClockAt(baseMs),
      ids,
      {
        title: 'One-off exam reminder',
        prompt: 'Check exam room email',
        frequency: 'once',
        runDate: '2026-12-23',
        timeOfDay: '08:00',
        timeZone: 'Asia/Kolkata',
      },
      'Asia/Kolkata'
    );
    expect(onceTask.allowCalendarWrite).toBe(false);
    expect(onceTask.enabled).toBe(true);
    expect(onceTask.nextRunAt).toBe('2026-12-23T02:30:00.000Z');

    // Completing a 'once' task auto-disables it and clears nextRunAt
    const completedOnce = recordRoutineOutcome(store, makeClockAt(baseMs + 45 * 60_000), onceTask.id, {
      dateKey: '2026-12-23',
      status: 'success',
      summary: 'Exam is in Hall B.',
      conversationId: 'conv_once_1',
    });
    expect(completedOnce?.enabled).toBe(false);
    expect(completedOnce?.nextRunAt).toBeUndefined();
    expect(completedOnce?.runHistory).toEqual([
      {
        runAt: new Date(baseMs + 45 * 60_000).toISOString(),
        status: 'ok',
        summary: 'Exam is in Hall B.',
        conversationId: 'conv_once_1',
      },
    ]);

    // Hourly task with allowCalendarWrite: true and runHistory bounded to last 5 entries
    const hourlyTask = saveRoutine(
      store,
      makeClockAt(baseMs),
      ids,
      {
        title: 'Calendar deadline sync',
        prompt: 'Sync assignment deadlines to writable calendar',
        frequency: 'hourly',
        intervalHours: 2,
        allowCalendarWrite: true,
        timeZone: 'Asia/Kolkata',
      },
      'Asia/Kolkata'
    );
    expect(hourlyTask.allowCalendarWrite).toBe(true);
    expect(hourlyTask.intervalHours).toBe(2);
    expect(hourlyTask.timeOfDay).toBe('00:00');
    expect(hourlyTask.nextRunAt).toBe(new Date(baseMs).toISOString());

    for (let i = 1; i <= 7; i++) {
      recordRoutineOutcome(store, makeClockAt(baseMs + i * 2 * 3_600_000), hourlyTask.id, {
        dateKey: '2026-12-23',
        status: i === 4 ? 'error' : 'success',
        summary: `Run #${i}`,
        conversationId: `conv_${i}`,
      });
    }

    const hydratedList = listRoutines(store, baseMs + 15 * 3_600_000);
    const reloadedHourly = hydratedList.find(r => r.id === hourlyTask.id)!;
    expect(reloadedHourly.enabled).toBe(true);
    expect(reloadedHourly.allowCalendarWrite).toBe(true);
    expect(reloadedHourly.runHistory).toHaveLength(MAX_ROUTINE_RUN_HISTORY);
    expect(reloadedHourly.runHistory?.map(h => h.summary)).toEqual([
      'Run #3',
      'Run #4',
      'Run #5',
      'Run #6',
      'Run #7',
    ]);
    expect(reloadedHourly.runHistory?.[1].status).toBe('error');
    expect(reloadedHourly.runHistory?.[0].status).toBe('ok');
    expect(reloadedHourly.nextRunAt).toBe(new Date(baseMs + 16 * 3_600_000).toISOString());
  });
});
