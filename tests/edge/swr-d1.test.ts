import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { EdgeD1Store } from '../../src/edge/d1-store.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../../src/edge/oauth21.js';
import { ALL_STATE_KINDS, handleEdgeRequest } from '../../src/edge/worker.js';
import { handleRemoteMcp } from '../../src/mcp/remote.js';
import type { D1Database, D1PreparedStatement, D1Result, EdgeEnv } from '../../src/edge/types.js';
import { AppError, type Clock, type ConnectionView, type UiState } from '../../src/shared/contracts.js';
import {
  UI_CACHE_KEY_PREFIX,
  UI_CACHE_MAX_ACTIVITY_ENTRIES,
  UI_CACHE_MAX_AGE_MS,
  UI_CACHE_MAX_BYTES,
  UI_CACHE_MAX_MESSAGES_PER_CONVERSATION,
  UI_CACHE_SCHEMA_VERSION,
  buildUiCacheScopeKey,
  clearUiStateSnapshot,
  loadUiStateSnapshot,
  saveUiStateSnapshot,
} from '../../src/ui/components/swr-cache.js';

const fixedClock: Clock = {
  now: () => Date.parse('2026-12-26T18:00:00.000Z'),
  iso: () => '2026-12-26T18:00:00.000Z',
};

interface RecordedQuery {
  sql: string;
  bindings: unknown[];
}

class SqliteD1Adapter implements D1Database {
  public readonly db: DatabaseSync;
  public queries: RecordedQuery[] = [];

  constructor(schemaSql: string) {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(schemaSql);
  }

  prepare(query: string): D1PreparedStatement {
    const adapter = this;
    const makeStmt = (sql: string, bindings: unknown[]): D1PreparedStatement => ({
      bind: (...values: unknown[]) => makeStmt(sql, values),
      async first<T = unknown>(colName?: string): Promise<T | null> {
        adapter.queries.push({ sql, bindings });
        const row = adapter.db.prepare(sql).get(...(bindings as SQLInputValue[])) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        if (colName !== undefined) return (row[colName] as T) ?? null;
        return row as T;
      },
      async all<T = unknown>(): Promise<D1Result<T>> {
        adapter.queries.push({ sql, bindings });
        const results = adapter.db.prepare(sql).all(...(bindings as SQLInputValue[])) as T[];
        return { results, success: true, meta: { changes: 0 } };
      },
      async run(): Promise<D1Result<unknown>> {
        adapter.queries.push({ sql, bindings });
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
      for (const stmt of statements) {
        const res = await stmt.run();
        results.push(res as D1Result<T>);
      }
      this.db.exec('COMMIT');
      return results;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async exec(query: string): Promise<{ count: number; duration: number }> {
    this.db.exec(query);
    return { count: 1, duration: 0 };
  }
}

function createRealSqliteD1(): SqliteD1Adapter {
  const schema = readFileSync(resolve('migrations/0001_init.sql'), 'utf8');
  return new SqliteD1Adapter(schema);
}

async function seedTenantRecords(db: SqliteD1Adapter): Promise<void> {
  const writerA = await EdgeD1Store.load(db, 'tenant-a', fixedClock);
  writerA.put('settings', 'owner', { timeZone: 'Asia/Kolkata', aiEnabled: true }, null);
  writerA.put('tasks', 't1', { title: 'Submit Lab 5' }, null);
  writerA.put('tasks', 't2', { title: 'Prepare seminar slides' }, null);
  writerA.put('messages', 'm1', { text: 'Hello from chat' }, null);
  writerA.put('activity', 'a1', { message: 'Synced Gmail' }, null);
  writerA.put('sources', 's1', { title: 'Prof email' }, null);
  await writerA.flush();

  const writerB = await EdgeD1Store.load(db, 'tenant-b', fixedClock);
  writerB.put('tasks', 't1', { title: 'Tenant B private task' }, null);
  await writerB.flush();
}

describe('EdgeD1Store selective loading (real node:sqlite + 0001_init.sql)', () => {
  it('uses idx_records_tenant_kind and loads ONLY requested kinds via loadKinds()', async () => {
    const db = createRealSqliteD1();
    await seedTenantRecords(db);

    // Verify SQLite uses idx_records_tenant_kind for the IN (?, ...) query plan.
    const plan = db.db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT kind, id, version, updated_at, data_json FROM records WHERE tenant_id = ? AND kind IN (?, ?)'
      )
      .all('tenant-a', 'settings', 'tasks') as Array<{ detail?: string }>;
    expect(plan.some(row => String(row.detail ?? '').includes('idx_records_tenant_kind'))).toBe(true);

    db.queries = [];
    const store = await EdgeD1Store.loadKinds(db, 'tenant-a', ['tasks', 'settings', 'tasks'], fixedClock);

    expect(db.queries).toHaveLength(1);
    expect(db.queries[0].sql).toBe(
      'SELECT kind, id, version, updated_at, data_json FROM records WHERE tenant_id = ? AND kind IN (?, ?)'
    );
    expect(db.queries[0].bindings).toEqual(['tenant-a', 'tasks', 'settings']);

    // Requested kinds are loaded; other kinds and other tenants are NOT loaded.
    expect(store.list<{ title: string }>('tasks').map(r => r.id).sort()).toEqual(['t1', 't2']);
    expect(store.get<{ timeZone: string }>('settings', 'owner')?.data.timeZone).toBe('Asia/Kolkata');
    expect(store.list('messages')).toEqual([]);
    expect(store.list('activity')).toEqual([]);
    expect(store.list('sources')).toEqual([]);

    const m = store.metrics();
    expect(m.selectiveLoad).toBe(true);
    expect(m.loadedKinds).toEqual(['settings', 'tasks']);
    expect(m.loadedRows).toBe(3);
    expect(m.loadMs).toBeGreaterThanOrEqual(0);

    // Mutating returned loadedKinds copy cannot corrupt store metrics.
    m.loadedKinds?.push('mutated');
    expect(store.metrics().loadedKinds).toEqual(['settings', 'tasks']);
  });

  it('ensureKinds() fetches ONLY missing kinds in a single query and preserves dirty uncommitted writes', async () => {
    const db = createRealSqliteD1();
    await seedTenantRecords(db);

    const store = await EdgeD1Store.loadKinds(db, 'tenant-a', ['settings'], fixedClock);
    expect(store.metrics().loadedKinds).toEqual(['settings']);
    expect(store.metrics().loadedRows).toBe(1);

    // Dirty update to an already-loaded kind + uncommitted local insert into an unloaded kind.
    store.put('settings', 'owner', { timeZone: 'UTC', aiEnabled: false }, 1);
    store.put('tasks', 't1', { title: 'Uncommitted dirty override' }, null);
    store.put('tasks', 't-new', { title: 'Brand new local task' }, null);

    db.queries = [];
    // Request mix of already-loaded ('settings') and missing ('tasks', 'activity').
    await store.ensureKinds(['settings', 'tasks', 'activity', 'tasks']);

    // Strictly 1 SQL statement querying ONLY 'tasks' and 'activity' (NOT 'settings').
    expect(db.queries).toHaveLength(1);
    expect(db.queries[0].sql).toBe(
      'SELECT kind, id, version, updated_at, data_json FROM records WHERE tenant_id = ? AND kind IN (?, ?)'
    );
    expect(db.queries[0].bindings).toEqual(['tenant-a', 'tasks', 'activity']);

    // Newly loaded clean rows are merged in.
    expect(store.get<{ title: string }>('tasks', 't2')?.data.title).toBe('Prepare seminar slides');
    expect(store.get<{ message: string }>('activity', 'a1')?.data.message).toBe('Synced Gmail');
    // Unloaded kinds remain unloaded.
    expect(store.list('messages')).toEqual([]);

    // Dirty rows were NOT clobbered!
    expect(store.get<{ timeZone: string }>('settings', 'owner')?.data.timeZone).toBe('UTC');
    expect(store.get<{ title: string }>('tasks', 't1')?.data.title).toBe('Uncommitted dirty override');
    expect(store.get<{ title: string }>('tasks', 't-new')?.data.title).toBe('Brand new local task');

    // Calling ensureKinds again with already-loaded kinds issues ZERO queries.
    db.queries = [];
    await store.ensureKinds(['settings', 'tasks', 'activity']);
    expect(db.queries).toHaveLength(0);

    const metrics = store.metrics();
    expect(metrics.selectiveLoad).toBe(true);
    expect(metrics.loadedKinds).toEqual(['activity', 'settings', 'tasks']);
    expect(metrics.loadedRows).toBe(4); // 1 settings + 2 tasks + 1 activity fetched from D1
  });

  it('commits selectively loaded updates via flush() with intact VERSION_CONFLICT protection', async () => {
    const db = createRealSqliteD1();
    await seedTenantRecords(db);

    const s1 = await EdgeD1Store.loadKinds(db, 'tenant-a', ['tasks'], fixedClock);
    const s2 = await EdgeD1Store.loadKinds(db, 'tenant-a', ['tasks'], fixedClock);

    // s1 updates t1, removes t2, inserts t3 and flushes cleanly.
    s1.put('tasks', 't1', { title: 'Submit Lab 5 (v2)' }, 1);
    s1.remove('tasks', 't2', 1);
    s1.put('tasks', 't3', { title: 'Review PR' }, null);
    const flushed = await s1.flush();
    expect(flushed.writtenRows).toBe(2);
    expect(flushed.deletedRows).toBe(1);
    expect(s1.isDirty()).toBe(false);

    // s2 attempts stale update on t1 -> VERSION_CONFLICT.
    s2.put('tasks', 't1', { title: 'Stale writer' }, 1);
    await expect(s2.flush()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    // Verify full reload sees s1's updates AND all untouched unloaded kinds remain intact in D1.
    const full = await EdgeD1Store.load(db, 'tenant-a', fixedClock);
    expect(full.metrics().selectiveLoad).toBe(false);
    expect(full.metrics().loadedKinds).toBeUndefined();
    expect(full.get<{ title: string }>('tasks', 't1')?.data.title).toBe('Submit Lab 5 (v2)');
    expect(full.get('tasks', 't2')).toBeNull();
    expect(full.get<{ title: string }>('tasks', 't3')?.data.title).toBe('Review PR');
    expect(full.get<{ text: string }>('messages', 'm1')?.data.text).toBe('Hello from chat');
    expect(full.get<{ title: string }>('sources', 's1')?.data.title).toBe('Prof email');

    // ensureKinds on a full-loaded store issues zero queries.
    db.queries = [];
    await full.ensureKinds(['tasks', 'messages']);
    expect(db.queries).toHaveLength(0);
  });

  it('handles empty loadKinds([]), invalid kinds, and corrupt row rollback cleanly', async () => {
    const db = createRealSqliteD1();
    await seedTenantRecords(db);

    db.queries = [];
    const empty = await EdgeD1Store.loadKinds(db, 'tenant-a', [], fixedClock);
    expect(db.queries).toHaveLength(0);
    expect(empty.metrics().selectiveLoad).toBe(true);
    expect(empty.metrics().loadedKinds).toEqual([]);
    expect(empty.metrics().loadedRows).toBe(0);

    await expect(empty.ensureKinds(['INVALID KIND!'])).rejects.toBeInstanceOf(AppError);
    await expect(empty.ensureKinds(['INVALID KIND!'])).rejects.toMatchObject({ code: 'INVALID_RECORD' });

    // Insert a corrupt JSON row for kind 'drafts' directly into SQLite.
    await db
      .prepare(
        'INSERT INTO records (tenant_id, kind, id, version, updated_at, data_json) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .bind('tenant-a', 'drafts', 'bad1', 1, fixedClock.iso(), '{broken-json')
      .run();

    await expect(empty.ensureKinds(['drafts'])).rejects.toMatchObject({ code: 'STORAGE_CORRUPT' });
    // Failed ensureKinds must not mark 'drafts' as loaded.
    expect(empty.metrics().loadedKinds).toEqual([]);
  });

  it('RPC state-wipe regression: ai.key.save, ai.usage.budget.save, routine.save, conversation.create, and message.append preserve ALL seeded state kinds', async () => {
    const db = createRealSqliteD1();
    const baseUrl = 'https://workenvoy.example.workers.dev';
    const ownerEmail = 'student@bmu.edu.in';
    const tenantId = 'tenant-state-preserve';
    const env: EdgeEnv = {
      DB: db,
      WORKENVOY_MODE: 'self_hosted',
      WORKENVOY_BASE_URL: baseUrl,
      WORKENVOY_MASTER_KEY: 'state-preserve-regression-master-key-32b!',
      OWNER_EMAIL: ownerEmail,
      GOOGLE_CLIENT_ID: 'gcid',
      GOOGLE_CLIENT_SECRET: 'gsec',
    };

    await db
      .prepare(
        'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .bind(tenantId, ownerEmail, 'Seeded Student', fixedClock.iso(), fixedClock.iso(), fixedClock.iso())
      .run();
    const session = await createSessionToken(env, tenantId, undefined, fixedClock.now());
    const cookie = `${SESSION_COOKIE_NAME}=${session.token}`;

    // Seed every user-visible RecordKind in D1 before invoking selective RPC commands.
    const seed = await EdgeD1Store.load(db, tenantId, fixedClock);
    seed.put(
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
    seed.put<ConnectionView>(
      'edge_connections',
      'acct-1',
      {
        id: 'acct-1',
        provider: 'google',
        email: ownerEmail,
        label: 'University',
        status: 'active',
        paused: false,
        backgroundReady: true,
        capabilities: ['mail.read', 'calendar.read', 'classroom.read'],
      },
      null
    );
    seed.put(
      'calendars',
      'cal:acct-1:primary',
      {
        connectionId: 'acct-1',
        id: 'primary',
        summary: 'Primary Calendar',
        accessRole: 'owner',
        writable: true,
      },
      null
    );
    seed.put(
      'tasks',
      'task-1',
      {
        id: 'task-1',
        version: 1,
        title: 'Submit Lab 5',
        notes: 'Check rubric before uploading',
        status: 'open',
        kind: 'classroom',
        officialDue: { kind: 'date', date: '2026-12-30' },
        sourceRefs: [],
        confidence: 'clear',
        createdAt: fixedClock.iso(),
        updatedAt: fixedClock.iso(),
      },
      null
    );
    seed.put(
      'conversations',
      'conv-1',
      {
        id: 'conv-1',
        title: 'Existing Chat',
        version: 1,
        createdAt: fixedClock.iso(),
        updatedAt: fixedClock.iso(),
      },
      null
    );
    seed.put(
      'messages',
      'msg-1',
      {
        id: 'msg-1',
        conversationId: 'conv-1',
        role: 'user',
        text: 'What is due this week?',
        version: 1,
        createdAt: fixedClock.iso(),
      },
      null
    );
    seed.put(
      'drafts',
      'draft-1',
      {
        id: 'draft-1',
        version: 1,
        connectionId: 'acct-1',
        sourceId: 'src-1',
        threadId: 'th-1',
        messageId: 'm-hdr-1',
        references: '',
        subject: 'Re: Lab 5 Question',
        to: ['prof@bmu.edu.in'],
        body: 'Hello Professor, thank you for the clarification.',
        userContent: 'Thank you for clarifying.',
        status: 'draft',
        rephrased: false,
        createdAt: fixedClock.iso(),
        updatedAt: fixedClock.iso(),
      },
      null
    );
    seed.put(
      'routes',
      'route-1',
      {
        id: 'route-1',
        version: 1,
        label: 'University Assignments',
        sourceConnectionIds: ['acct-1'],
        priority: 10,
        enabled: true,
        conditions: { keyword: 'lab' },
        decision: { mode: 'review', destinations: [{ connectionId: 'acct-1', calendarId: 'primary' }] },
      },
      null
    );
    seed.put('activity', 'act-1', { kind: 'sync.now', message: 'Initial sync complete', status: 'success', at: fixedClock.iso() }, null);
    seed.put(
      'sources',
      'src-1',
      {
        id: 'src-1',
        connectionId: 'acct-1',
        type: 'gmail',
        title: 'Lab 5 Instructions',
        text: 'Submit Lab 5 by Dec 30.',
        updatedAt: fixedClock.iso(),
      },
      null
    );
    seed.put(
      'category_rules',
      'cat-1',
      { id: 'cat-1', phrase: 'lab 5', category: 'assignment', createdAt: fixedClock.iso() },
      null
    );
    seed.put(
      'routines',
      'rt-existing',
      {
        id: 'rt-existing',
        version: 1,
        title: 'Existing Morning Brief',
        prompt: 'Summarize inbox',
        enabled: true,
        frequency: 'daily',
        timeOfDay: '08:00',
        timeZone: 'Asia/Kolkata',
        createdAt: fixedClock.iso(),
        updatedAt: fixedClock.iso(),
      },
      null
    );
    await seed.flush();

    // Ensure ALL_STATE_KINDS covers every core UiState record kind.
    for (const requiredKind of [
      'settings',
      'edge_connections',
      'calendars',
      'tasks',
      'conversations',
      'messages',
      'drafts',
      'routes',
      'activity',
      'sources',
      'category_rules',
      'routines',
      'ai_usage_daily',
      'ai_usage_monthly',
      'ai_usage_weekly',
      'ai_usage_budget',
      'ai_usage_meta',
    ]) {
      expect(ALL_STATE_KINDS).toContain(requiredKind);
    }

    const callRpc = async (type: string, requestId: string, payload: Record<string, unknown>) => {
      const res = await handleEdgeRequest(
        new Request(`${baseUrl}/api/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: baseUrl },
          body: JSON.stringify({ type, requestId, payload }),
        }),
        env,
        undefined,
        { now: fixedClock.now }
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { ok: boolean; value?: unknown; state?: UiState; error?: { code: string; message: string } };
    };

    const assertSeededStateIntact = (state: UiState | undefined, label: string) => {
      expect(state, `${label}: response.state must be defined`).toBeDefined();
      expect(state!.accounts.map(a => a.id), `${label}: accounts preserved`).toContain('acct-1');
      expect(state!.calendars.map(c => c.id), `${label}: calendars preserved`).toContain('primary');
      expect(state!.tasks.map(t => t.id), `${label}: tasks preserved`).toContain('task-1');
      expect(state!.drafts.map(d => d.id), `${label}: drafts preserved`).toContain('draft-1');
      expect(state!.conversations.map(c => c.id), `${label}: conversations preserved`).toContain('conv-1');
      expect(state!.messages.map(m => m.id), `${label}: messages preserved`).toContain('msg-1');
      expect(state!.routes.map(r => r.id), `${label}: routes preserved`).toContain('route-1');
      expect(state!.sources.map(s => s.id), `${label}: sources preserved`).toContain('src-1');
      expect(state!.categoryRules?.map(r => r.id), `${label}: categoryRules preserved`).toContain('cat-1');
      expect(state!.routines?.map(r => r.id), `${label}: routines preserved`).toContain('rt-existing');
      expect(state!.activity.length, `${label}: activity preserved`).toBeGreaterThanOrEqual(1);
    };

    // 1. ai.key.save
    const keySave = await callRpc('ai.key.save', 'reg-key-save', {
      provider: 'gemini',
      apiKeys: [['AI', 'za', 'RegressionKeyPreserve12345'].join('')],
      tier: 'free',
      freePlanConfirmed: true,
    });
    expect(keySave.ok).toBe(true);
    assertSeededStateIntact(keySave.state, 'ai.key.save');
    expect(keySave.state!.aiKeyMeta?.find(m => m.provider === 'gemini')?.configured).toBe(true);

    // 2. ai.usage.budget.save
    const budgetSave = await callRpc('ai.usage.budget.save', 'reg-budget-save', {
      dailyRequestLimit: 250,
      monthlyTokenLimit: 500_000,
    });
    expect(budgetSave.ok).toBe(true);
    assertSeededStateIntact(budgetSave.state, 'ai.usage.budget.save');
    expect(budgetSave.state!.aiUsage?.dailyRequestLimit).toBe(250);

    // 3. routine.save
    const routineSave = await callRpc('routine.save', 'reg-routine-save', {
      title: 'Evening Digest',
      prompt: 'List tomorrow deadlines',
      frequency: 'daily',
      timeOfDay: '19:30',
      enabled: true,
    });
    expect(routineSave.ok).toBe(true);
    assertSeededStateIntact(routineSave.state, 'routine.save');
    expect(routineSave.state!.routines?.some(r => r.title === 'Evening Digest')).toBe(true);

    // 4. conversation.create
    const convCreate = await callRpc('conversation.create', 'reg-conv-create', {
      title: 'Brand New Thread',
    });
    expect(convCreate.ok).toBe(true);
    assertSeededStateIntact(convCreate.state, 'conversation.create');
    expect(convCreate.state!.conversations.some(c => c.title === 'Brand New Thread')).toBe(true);

    // 5. message.append
    const msgAppend = await callRpc('message.append', 'reg-msg-append', {
      conversationId: 'conv-1',
      text: 'Follow-up question',
    });
    expect(msgAppend.ok).toBe(true);
    assertSeededStateIntact(msgAppend.state, 'message.append');
    expect(msgAppend.state!.messages.some(m => m.text === 'Follow-up question')).toBe(true);

    // 6. Lightweight read-only RPCs (routine.list, ai.usage.get) omit partial state rather than emitting wiped arrays.
    const routineList = await callRpc('routine.list', 'reg-routine-list', {});
    expect(routineList.ok).toBe(true);
    expect(Array.isArray(routineList.value)).toBe(true);
    expect(routineList.state).toBeUndefined();

    const usageGet = await callRpc('ai.usage.get', 'reg-usage-get', {});
    expect(usageGet.ok).toBe(true);
    expect((usageGet.value as { dailyRequestLimit?: number }).dailyRequestLimit).toBe(250);
    expect(usageGet.state).toBeUndefined();
  });

  it('preflights multi-chunk (>50-row) flush() before committing chunk 1 so conflicts never partially commit', async () => {
    const db = createRealSqliteD1();
    const writer1 = await EdgeD1Store.load(db, 'tenant-chunk', fixedClock);
    for (let i = 0; i < 60; i++) {
      writer1.put('tasks', `t${String(i).padStart(2, '0')}`, { title: `Initial ${i}` }, null);
    }
    await writer1.flush();

    const stale = await EdgeD1Store.load(db, 'tenant-chunk', fixedClock);
    const other = await EdgeD1Store.load(db, 'tenant-chunk', fixedClock);

    // Concurrent writer bumps row 55 (in chunk 2, after first 50 rows).
    other.put('tasks', 't55', { title: 'Concurrent update' }, 1);
    await other.flush();

    // Stale writer modifies all 60 rows (chunk 1: 0..49, chunk 2: 50..59).
    for (let i = 0; i < 60; i++) {
      stale.put('tasks', `t${String(i).padStart(2, '0')}`, { title: `Stale ${i}` }, 1);
    }
    await expect(stale.flush()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(stale.isDirty()).toBe(true);

    // Verify chunk 1 row t00 was NOT committed in D1!
    const reloaded = await EdgeD1Store.load(db, 'tenant-chunk', fixedClock);
    expect(reloaded.get<{ title: string }>('tasks', 't00')?.data.title).toBe('Initial 0');
    expect(reloaded.get<{ title: string }>('tasks', 't55')?.data.title).toBe('Concurrent update');
  });

  it('handleRemoteMcp loads selective record kinds for scoped tools instead of full tenant scan', async () => {
    const db = createRealSqliteD1();
    await seedTenantRecords(db);
    const env: EdgeEnv = {
      DB: db,
      WORKENVOY_MODE: 'self_hosted',
      WORKENVOY_BASE_URL: 'https://workenvoy.example.workers.dev',
      WORKENVOY_MASTER_KEY: 'mcp-selective-load-master-key-32-bytes!',
      OWNER_EMAIL: 'owner@example.com',
      GOOGLE_CLIENT_ID: 'gcid',
      GOOGLE_CLIENT_SECRET: 'gsec',
    };
    db.queries = [];
    const res = await handleRemoteMcp(
      new Request('https://workenvoy.example.workers.dev/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'workenvoy_list_tasks', arguments: {} },
        }),
      }),
      env,
      {
        tenant: { tenantId: 'tenant-a', email: 'owner@example.com', scopes: ['workenvoy:read'] },
        now: fixedClock.now,
      }
    );
    expect(res.status).toBe(200);
    const recordQueries = db.queries.filter(q => /FROM records\b/i.test(q.sql));
    expect(recordQueries).toHaveLength(1);
    expect(recordQueries[0].sql).toMatch(/WHERE tenant_id = \? AND kind IN \(/i);
    expect(recordQueries[0].bindings.slice(1)).toEqual(['tasks', 'category_rules']);
  });
});

// ---------------------------------------------------------------------------
// Safe Client Stale-While-Revalidate Cache (src/ui/components/swr-cache.ts)
// ---------------------------------------------------------------------------

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  public throwOnSet: Error | null = null;

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSet) throw this.throwOnSet;
    this.map.set(key, String(value));
  }
}

const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

function installMockStorage(storage: Storage | undefined | (() => Storage)): void {
  if (typeof storage === 'function') {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: storage,
    });
    return;
  }
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: storage,
  });
}

afterEach(() => {
  if (originalLocalStorageDescriptor) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorageDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>).localStorage;
  }
});

function makeLiveUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    app: {
      mode: 'live',
      owner: 'student@bmu.edu.in',
      storageReady: true,
      aiConfigured: true,
      setupRequired: [],
      ai: {
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        tier: 'free',
        configured: true,
        freePlanConfirmed: true,
        paygConfirmed: false,
        availableModels: ['gemini-3.8-flash'],
        configuredProviders: ['gemini'],
        managedPaygAvailable: false,
        providers: [
          {
            id: 'gemini',
            label: 'Google Gemini',
            defaultModel: 'gemini-3.8-flash',
            models: ['gemini-3.8-flash'],
            keyProperty: 'GEMINI_API_KEY',
            configured: true,
            supportsFreeTier: true,
          },
        ],
      },
    },
    settings: {
      timeZone: 'Asia/Kolkata',
      automationEnabled: true,
      aiEnabled: true,
      aiConsent: true,
      accountDefaults: {},
      retentionDays: 90,
      aiProvider: 'gemini',
      aiModel: 'gemini-3.8-flash',
      aiBillingTier: 'free',
    },
    accounts: [
      {
        id: 'acct-1',
        email: 'student@bmu.edu.in',
        label: 'University',
        status: 'active',
        capabilities: ['mail.read', 'classroom.read'],
        paused: false,
      },
    ],
    calendars: [
      {
        connectionId: 'acct-1',
        id: 'primary',
        summary: 'Primary',
        accessRole: 'owner',
        writable: true,
      },
    ],
    tasks: [
      {
        id: 'task-1',
        version: 1,
        title: 'Submit assignment',
        notes: 'Check rubric',
        status: 'open',
        kind: 'classroom',
        officialDue: { kind: 'date', date: '2026-12-30' },
        sourceRefs: [],
        confidence: 'clear',
        createdAt: '2026-12-26T10:00:00.000Z',
        updatedAt: '2026-12-26T10:00:00.000Z',
      },
    ],
    conversations: [
      {
        id: 'conv-1',
        title: 'Today',
        version: 1,
        createdAt: '2026-12-26T10:00:00.000Z',
        updatedAt: '2026-12-26T10:05:00.000Z',
      },
    ],
    messages: [
      {
        id: 'msg-1',
        conversationId: 'conv-1',
        role: 'user',
        text: 'What is due this week?',
        version: 1,
        createdAt: '2026-12-26T10:01:00.000Z',
      },
      {
        id: 'msg-2',
        conversationId: 'conv-1',
        role: 'assistant',
        text: 'You have 1 assignment due on Dec 30.',
        version: 1,
        createdAt: '2026-12-26T10:01:05.000Z',
        agentMeta: {
          provider: 'gemini',
          model: 'gemini-3.8-flash',
          mode: 'live',
          usage: { promptTokens: 420, completionTokens: 64, totalTokens: 484 },
        },
      },
    ],
    drafts: [],
    routes: [],
    activity: [
      {
        id: 'act-1',
        at: '2026-12-26T10:00:00.000Z',
        kind: 'sync.now',
        message: 'Manual sync complete',
        status: 'success',
      },
    ],
    sources: [],
    aiKeyMeta: [
      {
        provider: 'gemini',
        configured: true,
        keyCount: 2,
        tier: 'free',
        baseUrlConfigured: false,
        source: 'user_vault',
        freePlanConfirmed: true,
        paygConfirmed: false,
      },
    ],
    aiUsage: {
      dateKey: '2026-12-26',
      monthKey: '2026-12',
      activeProvider: 'gemini',
      activeModel: 'gemini-3.8-flash',
      activeTier: 'free',
      contextWindowLimit: 1000000,
      lastTurnTokens: 484,
      lastPromptTokens: 420,
      lastCompletionTokens: 64,
      requestsToday: 3,
      tokensToday: 1200,
      requestsMonth: 12,
      tokensMonth: 45000,
      dailyRequestLimit: 100,
      monthlyTokenLimit: 1000000,
      dailyRequestPct: 3,
      monthlyTokenPct: 4.5,
      contextPct: 0.05,
      budget: { dailyRequestLimit: 100, monthlyTokenLimit: 1000000 },
      providers: [],
      note: 'Estimated usage',
      currency: 'INR',
      inrPerUsd: 86,
      weekKey: '2026-W52',
      weekStartIso: '2026-12-21T00:00:00.000Z',
      weekResetLabel: 'Mon',
      weeklySpendUsd: 0,
      weeklyCapEnabled: false,
      weeklyCapAmount: null,
      weeklyCapUsd: null,
      weeklyRemainingUsd: null,
      weeklySpendPct: 0,
      weeklyCapReached: false,
      nextMilestoneUsd: 1,
      notifiedMilestonesUsd: [],
      activeSpendAlerts: [],
    },
    ...overrides,
  };
}

describe('swr-cache (src/ui/components/swr-cache.ts)', () => {
  it('exports expected constants and builds canonical scope keys', () => {
    expect(UI_CACHE_MAX_AGE_MS).toBe(10 * 60 * 1000);
    expect(UI_CACHE_MAX_BYTES).toBe(262_144);
    expect(UI_CACHE_SCHEMA_VERSION).toBe(1);
    expect(buildUiCacheScopeKey('https://workenvoy.example/', 'Alice@Example.com')).toBe(
      `${UI_CACHE_KEY_PREFIX}https://workenvoy.example:alice@example.com`
    );
    expect(buildUiCacheScopeKey('https://workenvoy.example', '')).toBe(
      `${UI_CACHE_KEY_PREFIX}https://workenvoy.example:anon`
    );
  });

  it('round-trips live UiState, preserves token-count fields, and strips sensitive secret fields', () => {
    const storage = new MemoryStorage();
    installMockStorage(storage);

    const scopeKey = buildUiCacheScopeKey('https://edge.example', 'student@bmu.edu.in');
    const stateWithAccidentalSecrets = makeLiveUiState();
    // Inject accidental secret/token/cookie/apiKey fields at multiple nesting levels.
    (stateWithAccidentalSecrets as unknown as Record<string, unknown>).accessToken = 'secret-access';
    (stateWithAccidentalSecrets.app as unknown as Record<string, unknown>).session_cookie = 'sid=abc';
    (stateWithAccidentalSecrets.settings as unknown as Record<string, unknown>).apiKey = 'should-be-stripped';
    (stateWithAccidentalSecrets.accounts[0] as unknown as Record<string, unknown>).refreshToken = 'ref-123';
    (stateWithAccidentalSecrets.accounts[0] as unknown as Record<string, unknown>).clientSecret = 'csec-999';

    const t0 = 1_700_000_000_000;
    expect(saveUiStateSnapshot(scopeKey, stateWithAccidentalSecrets, t0)).toBe(true);

    const rawStored = storage.getItem(scopeKey);
    expect(rawStored).toBeTruthy();
    expect(rawStored).not.toContain('secret-access');
    expect(rawStored).not.toContain('sid=abc');
    expect(rawStored).not.toContain('should-be-stripped');
    expect(rawStored).not.toContain('ref-123');
    expect(rawStored).not.toContain('csec-999');

    const loaded = loadUiStateSnapshot(scopeKey, t0 + 12_500);
    expect(loaded).not.toBeNull();
    expect(loaded!.savedAtMs).toBe(t0);
    expect(loaded!.staleAgeMs).toBe(12_500);
    expect(loaded!.state.tasks).toHaveLength(1);
    expect(loaded!.state.tasks[0].title).toBe('Submit assignment');
    // Legitimate metadata & token usage count fields MUST survive sanitization.
    expect(loaded!.state.messages[1].agentMeta?.usage).toEqual({
      promptTokens: 420,
      completionTokens: 64,
      totalTokens: 484,
    });
    expect(loaded!.state.aiKeyMeta?.[0].keyCount).toBe(2);
    expect(loaded!.state.app.ai?.providers?.[0].keyProperty).toBe('GEMINI_API_KEY');
    expect(loaded!.state.aiUsage?.dateKey).toBe('2026-12-26');
    expect(loaded!.state.aiUsage?.tokensToday).toBe(1200);
  });

  it('expires snapshots older than UI_CACHE_MAX_AGE_MS (>10m) and removes them', () => {
    const storage = new MemoryStorage();
    installMockStorage(storage);

    const scopeKey = 'https://edge.example:student@bmu.edu.in';
    const t0 = 1_700_000_000_000;
    expect(saveUiStateSnapshot(scopeKey, makeLiveUiState(), t0)).toBe(true);

    // Exactly at max age is still valid.
    expect(loadUiStateSnapshot(scopeKey, t0 + UI_CACHE_MAX_AGE_MS)).not.toBeNull();

    // 1 ms past max age is expired and evicted from storage.
    expect(loadUiStateSnapshot(scopeKey, t0 + UI_CACHE_MAX_AGE_MS + 1)).toBeNull();
    expect(storage.getItem(`${UI_CACHE_KEY_PREFIX}${scopeKey}`)).toBeNull();
  });

  it('never caches demo mode states and rejects tampered demo cache entries', () => {
    const storage = new MemoryStorage();
    installMockStorage(storage);

    const scopeKey = buildUiCacheScopeKey('https://edge.example', 'demo');
    const demoState = makeLiveUiState();
    demoState.app.mode = 'demo';

    expect(saveUiStateSnapshot(scopeKey, demoState, 1_700_000_000_000)).toBe(false);
    expect(storage.length).toBe(0);

    // Even if someone injects a demo payload manually into localStorage, load rejects & evicts it.
    storage.setItem(
      scopeKey,
      JSON.stringify({ v: UI_CACHE_SCHEMA_VERSION, savedAtMs: 1_700_000_000_000, state: demoState })
    );
    expect(loadUiStateSnapshot(scopeKey, 1_700_000_005_000)).toBeNull();
    expect(storage.getItem(scopeKey)).toBeNull();
  });

  it('caps messages per conversation and activity entries, and skips cleanly if payload still exceeds 256 KB', () => {
    const storage = new MemoryStorage();
    installMockStorage(storage);

    const scopeKey = buildUiCacheScopeKey('https://edge.example', 'heavy@bmu.edu.in');
    const manyMessages = Array.from({ length: 35 }, (_, i) => ({
      id: `m-${i}`,
      conversationId: 'conv-1',
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `Message number ${i}`,
      version: 1,
      createdAt: `2026-12-26T10:${String(i).padStart(2, '0')}:00.000Z`,
    }));
    const manyActivity = Array.from({ length: 70 }, (_, i) => ({
      id: `act-${i}`,
      at: `2026-12-26T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`,
      kind: 'sync.now',
      message: `Activity entry ${i}`,
      status: 'success' as const,
    }));

    const cappedState = makeLiveUiState({ messages: manyMessages, activity: manyActivity });
    expect(saveUiStateSnapshot(scopeKey, cappedState, 1_700_000_000_000)).toBe(true);

    const loaded = loadUiStateSnapshot(scopeKey, 1_700_000_001_000)!;
    expect(loaded.state.messages).toHaveLength(UI_CACHE_MAX_MESSAGES_PER_CONVERSATION);
    expect(loaded.state.messages[0].id).toBe('m-15');
    expect(loaded.state.messages[loaded.state.messages.length - 1].id).toBe('m-34');
    expect(loaded.state.activity).toHaveLength(UI_CACHE_MAX_ACTIVITY_ENTRIES);
    expect(loaded.state.activity[loaded.state.activity.length - 1].id).toBe('act-69');

    // Payload that remains > 256 KB even after capping messages/activity/sources must skip cleanly.
    const hugeTasks = Array.from({ length: 300 }, (_, i) => ({
      id: `huge-${i}`,
      version: 1,
      title: `Huge Task ${i}`,
      notes: 'X'.repeat(1200),
      status: 'open' as const,
      kind: 'manual' as const,
      officialDue: { kind: 'unknown' as const },
      sourceRefs: [],
      confidence: 'clear' as const,
      createdAt: '2026-12-26T10:00:00.000Z',
      updatedAt: '2026-12-26T10:00:00.000Z',
    }));
    const oversizedKey = buildUiCacheScopeKey('https://edge.example', 'oversized@bmu.edu.in');
    const oversizedState = makeLiveUiState({ tasks: hugeTasks });
    expect(saveUiStateSnapshot(oversizedKey, oversizedState, 1_700_000_000_000)).toBe(false);
    expect(storage.getItem(oversizedKey)).toBeNull();
  });

  it('clears a single key or ALL workenvoy_swr_v1:* keys on Sign Out while keeping unrelated preferences', () => {
    const storage = new MemoryStorage();
    installMockStorage(storage);

    const k1 = buildUiCacheScopeKey('https://server-a.example', 'alice@example.com');
    const k2 = buildUiCacheScopeKey('https://server-b.example', 'bob@example.com');
    storage.setItem('workenvoy_theme', 'dark');
    expect(saveUiStateSnapshot(k1, makeLiveUiState(), 1_700_000_000_000)).toBe(true);
    expect(saveUiStateSnapshot(k2, makeLiveUiState(), 1_700_000_000_000)).toBe(true);

    // Clear only k1.
    clearUiStateSnapshot(k1);
    expect(storage.getItem(k1)).toBeNull();
    expect(storage.getItem(k2)).not.toBeNull();
    expect(storage.getItem('workenvoy_theme')).toBe('dark');

    // Re-add k1 and clear ALL SWR keys (Sign Out / Delete My Data / Switch Server).
    expect(saveUiStateSnapshot(k1, makeLiveUiState(), 1_700_000_000_000)).toBe(true);
    clearUiStateSnapshot();
    expect(storage.getItem(k1)).toBeNull();
    expect(storage.getItem(k2)).toBeNull();
    expect(storage.getItem('workenvoy_theme')).toBe('dark');
  });

  it('recovers from corrupt JSON, wrong schema version, QuotaExceededError, and unavailable localStorage without throwing', () => {
    const storage = new MemoryStorage();
    installMockStorage(storage);

    const scopeKey = buildUiCacheScopeKey('https://edge.example', 'user@example.com');

    // Corrupt JSON
    storage.setItem(scopeKey, '{not valid json!!!');
    expect(loadUiStateSnapshot(scopeKey, 1_700_000_000_000)).toBeNull();
    expect(storage.getItem(scopeKey)).toBeNull();

    // Schema version mismatch
    storage.setItem(
      scopeKey,
      JSON.stringify({ v: 999, savedAtMs: 1_700_000_000_000, state: makeLiveUiState() })
    );
    expect(loadUiStateSnapshot(scopeKey, 1_700_000_000_000)).toBeNull();
    expect(storage.getItem(scopeKey)).toBeNull();

    // QuotaExceededError on setItem
    storage.throwOnSet = new DOMException('Quota exceeded', 'QuotaExceededError');
    expect(saveUiStateSnapshot(scopeKey, makeLiveUiState(), 1_700_000_000_000)).toBe(false);

    // localStorage completely unavailable (undefined)
    installMockStorage(undefined);
    expect(saveUiStateSnapshot(scopeKey, makeLiveUiState(), 1_700_000_000_000)).toBe(false);
    expect(loadUiStateSnapshot(scopeKey, 1_700_000_000_000)).toBeNull();
    expect(() => clearUiStateSnapshot()).not.toThrow();

    // localStorage getter throws SecurityError (e.g. sandboxed iframe / private mode)
    installMockStorage(() => {
      throw new Error('SecurityError: storage blocked');
    });
    expect(saveUiStateSnapshot(scopeKey, makeLiveUiState(), 1_700_000_000_000)).toBe(false);
    expect(loadUiStateSnapshot(scopeKey, 1_700_000_000_000)).toBeNull();
    expect(() => clearUiStateSnapshot()).not.toThrow();
  });
});
