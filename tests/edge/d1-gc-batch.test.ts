import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { loadTenantAiKeyMap, saveTenantAiKey } from '../../src/edge/ai-keys.js';
import {
 EdgeD1Store,
 EdgeSecretVault,
 MIN_MASTER_KEY_LENGTH,
 base64UrlEncode,
 formatVersionedCiphertext,
 parseVersionedCiphertext
} from '../../src/edge/d1-store.js';
import {
 CRON_TENANT_CURSOR_KEY,
 OAUTH_CLIENT_RETENTION_MS,
 RATE_LIMIT_RETENTION_MS,
 pruneExpiredEdgeRows
} from '../../src/edge/gc.js';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import type { D1Database, D1PreparedStatement, D1Result } from '../../src/edge/types.js';
import { AppError, type Clock } from '../../src/shared/contracts.js';

const fixedClock: Clock = {
 now: () => Date.parse('2026-12-25T12:00:00.000Z'),
 iso: () => '2026-12-25T12:00:00.000Z'
};

const MASTER_KEY = 'test-master-key-1234567890';

class SqliteD1Adapter implements D1Database {
 public readonly db: DatabaseSync;
 public preparedCalls: string[] = [];

 constructor(schemaSql: string) {
  this.db = new DatabaseSync(':memory:');
  this.db.exec(schemaSql);
 }

 prepare(query: string): D1PreparedStatement {
  const adapter = this;
  const makeStmt = (sql: string, bindings: unknown[]): D1PreparedStatement => ({
   bind: (...values: unknown[]) => makeStmt(sql, values),
   async first<T = unknown>(colName?: string): Promise<T | null> {
    adapter.preparedCalls.push(sql);
    const row = adapter.db.prepare(sql).get(...(bindings as SQLInputValue[])) as
     | Record<string, unknown>
     | undefined;
    if (!row) return null;
    if (colName !== undefined) return (row[colName] as T) ?? null;
    return row as T;
   },
   async all<T = unknown>(): Promise<D1Result<T>> {
    adapter.preparedCalls.push(sql);
    const results = adapter.db.prepare(sql).all(...(bindings as SQLInputValue[])) as T[];
    return { results, success: true, meta: { changes: 0 } };
   },
   async run(): Promise<D1Result<unknown>> {
    adapter.preparedCalls.push(sql);
    const info = adapter.db.prepare(sql).run(...(bindings as SQLInputValue[]));
    return {
     results: [],
     success: true,
     meta: { changes: Number(info.changes ?? 0), last_row_id: Number(info.lastInsertRowid ?? 0) }
    };
   }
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

describe('pruneExpiredEdgeRows (src/edge/gc.ts)', () => {
 it('deletes expired, consumed, and revoked rows while keeping live rows and cron:tenant_cursor', async () => {
  const db = createRealSqliteD1();
  const nowMs = fixedClock.now();
  const iso = fixedClock.iso();

  // oauth_auth_codes: 1 expired, 1 consumed (unexpired), 1 live
  await db
   .prepare(
    'INSERT INTO oauth_auth_codes (code_hash, client_id, tenant_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind('c_exp', 'cl1', 't1', 'https://cb', 's', 'ch', 'S256', nowMs - 10, null, iso)
   .run();
  await db
   .prepare(
    'INSERT INTO oauth_auth_codes (code_hash, client_id, tenant_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind('c_cons', 'cl1', 't1', 'https://cb', 's', 'ch', 'S256', nowMs + 60_000, nowMs - 1000, iso)
   .run();
  await db
   .prepare(
    'INSERT INTO oauth_auth_codes (code_hash, client_id, tenant_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind('c_live', 'cl1', 't1', 'https://cb', 's', 'ch', 'S256', nowMs + 60_000, null, iso)
   .run();

  // oauth_tokens: 1 expired, 1 revoked (unexpired), 1 live
  await db
   .prepare(
    'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind('tok_exp', 'access', 'f1', 'cl1', 't1', 's', nowMs, null, iso)
   .run();
  await db
   .prepare(
    'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind('tok_rev', 'refresh', 'f1', 'cl1', 't1', 's', nowMs + 60_000, nowMs - 1, iso)
   .run();
  await db
   .prepare(
    'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind('tok_live', 'access', 'f2', 'cl1', 't1', 's', nowMs + 60_000, null, iso)
   .run();

  // oauth_pending_google: 1 expired, 1 live
  await db
   .prepare(
    'INSERT INTO oauth_pending_google (state_hash, mode, pkce_verifier, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
   )
   .bind('p_exp', 'login', 'ver', nowMs - 1, iso)
   .run();
  await db
   .prepare(
    'INSERT INTO oauth_pending_google (state_hash, mode, pkce_verifier, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
   )
   .bind('p_live', 'login', 'ver', nowMs + 60_000, iso)
   .run();

  // mcp_sessions: 1 expired, 1 live
  await db
   .prepare(
    'INSERT INTO mcp_sessions (session_id, tenant_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)'
   )
   .bind('s_exp', 't1', iso, nowMs - 5, iso)
   .run();
  await db
   .prepare(
    'INSERT INTO mcp_sessions (session_id, tenant_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)'
   )
   .bind('s_live', 't1', iso, nowMs + 60_000, iso)
   .run();

  // rate_limits: 1 old normal row, 1 fresh row, 1 ancient cron:tenant_cursor (MUST survive!)
  await db
   .prepare('INSERT INTO rate_limits (bucket_key, window_start, count, updated_at) VALUES (?, ?, ?, ?)')
   .bind('ip:old', nowMs - RATE_LIMIT_RETENTION_MS - 1, 5, iso)
   .run();
  await db
   .prepare('INSERT INTO rate_limits (bucket_key, window_start, count, updated_at) VALUES (?, ?, ?, ?)')
   .bind('ip:fresh', nowMs - RATE_LIMIT_RETENTION_MS + 60_000, 2, iso)
   .run();
  await db
   .prepare('INSERT INTO rate_limits (bucket_key, window_start, count, updated_at) VALUES (?, ?, ?, ?)')
   .bind(CRON_TENANT_CURSOR_KEY, 0, 42, iso)
   .run();

  const summary = await pruneExpiredEdgeRows(db, nowMs, 200);
  expect(summary).toEqual({
   oauthAuthCodes: 2,
   oauthTokens: 2,
   oauthPendingGoogle: 1,
   mcpSessions: 1,
   rateLimits: 1,
   oauthClients: 0,
   total: 7
  });

  // Verify surviving rows
  expect(
   (await db.prepare('SELECT code_hash FROM oauth_auth_codes').all<{ code_hash: string }>()).results
  ).toEqual([{ code_hash: 'c_live' }]);
  expect(
   (await db.prepare('SELECT token_hash FROM oauth_tokens').all<{ token_hash: string }>()).results
  ).toEqual([{ token_hash: 'tok_live' }]);
  expect(
   (await db.prepare('SELECT state_hash FROM oauth_pending_google').all<{ state_hash: string }>()).results
  ).toEqual([{ state_hash: 'p_live' }]);
  expect(
   (await db.prepare('SELECT session_id FROM mcp_sessions').all<{ session_id: string }>()).results
  ).toEqual([{ session_id: 's_live' }]);
  expect(
   (
    await db
     .prepare('SELECT bucket_key FROM rate_limits ORDER BY bucket_key ASC')
     .all<{ bucket_key: string }>()
   ).results.map(r => r.bucket_key)
  ).toEqual([CRON_TENANT_CURSOR_KEY, 'ip:fresh']);
 });

 it('enforces bounded limitPerTable across repeated runs', async () => {
  const db = createRealSqliteD1();
  const nowMs = fixedClock.now();
  const iso = fixedClock.iso();

  for (let i = 0; i < 5; i++) {
   await db
    .prepare(
     'INSERT INTO mcp_sessions (session_id, tenant_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)'
    )
    .bind(`expired-${i}`, 't1', iso, nowMs - 1000, iso)
    .run();
  }

  const pass1 = await pruneExpiredEdgeRows(db, nowMs, 2);
  expect(pass1.mcpSessions).toBe(2);
  expect(pass1.total).toBe(2);

  const pass2 = await pruneExpiredEdgeRows(db, nowMs, 2);
  expect(pass2.mcpSessions).toBe(2);

  const pass3 = await pruneExpiredEdgeRows(db, nowMs, 2);
  expect(pass3.mcpSessions).toBe(1);

  const pass4 = await pruneExpiredEdgeRows(db, nowMs, 2);
  expect(pass4.total).toBe(0);
 });

 it('prunes stale public DCR oauth_clients (>30d with no active tokens/codes) while protecting workenvoy-android', async () => {
  const db = createRealSqliteD1();
  const nowMs = fixedClock.now();
  const oldIso = new Date(nowMs - OAUTH_CLIENT_RETENTION_MS - 1000).toISOString();
  const freshIso = new Date(nowMs - OAUTH_CLIENT_RETENTION_MS + 60_000).toISOString();

  const insertClient = (clientId: string, createdAt: string) =>
   db
    .prepare(
     'INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, grant_types_json, response_types_json, token_endpoint_auth_method, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(clientId, clientId, '["https://example.com/cb"]', '["authorization_code"]', '["code"]', 'none', 'workenvoy:read', createdAt)
    .run();

  await insertClient('workenvoy-android', oldIso); // MUST survive
  await insertClient('dcr_stale_unused', oldIso); // MUST be pruned
  await insertClient('dcr_stale_only_dead', oldIso); // MUST be pruned (only revoked/consumed)
  await insertClient('dcr_stale_active_tok', oldIso); // MUST survive (active token)
  await insertClient('dcr_stale_active_code', oldIso); // MUST survive (active auth code)
  await insertClient('dcr_recent_unused', freshIso); // MUST survive (<30 days)

  // Dead token + dead auth code for dcr_stale_only_dead
  await db
   .prepare(
    'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind('tok_dead', 'access', 'f_dead', 'dcr_stale_only_dead', 't1', 's', nowMs + 60_000, nowMs - 100, oldIso)
   .run();
  await db
   .prepare(
    'INSERT INTO oauth_auth_codes (code_hash, client_id, tenant_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind('code_dead', 'dcr_stale_only_dead', 't1', 'https://cb', 's', 'ch', 'S256', nowMs + 60_000, nowMs - 100, oldIso)
   .run();

  // Active token for dcr_stale_active_tok
  await db
   .prepare(
    'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind('tok_active_c', 'access', 'f_act', 'dcr_stale_active_tok', 't1', 's', nowMs + 60_000, null, oldIso)
   .run();

  // Active auth code for dcr_stale_active_code
  await db
   .prepare(
    'INSERT INTO oauth_auth_codes (code_hash, client_id, tenant_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
   )
   .bind('code_active_c', 'dcr_stale_active_code', 't1', 'https://cb', 's', 'ch', 'S256', nowMs + 60_000, null, oldIso)
   .run();

  const res = await pruneExpiredEdgeRows(db, nowMs, 200);
  expect(res.oauthClients).toBe(2);
  expect(res.oauthTokens).toBe(1);
  expect(res.oauthAuthCodes).toBe(1);
  expect(res.total).toBe(4);

  const remaining = (
   await db.prepare('SELECT client_id FROM oauth_clients ORDER BY client_id ASC').all<{ client_id: string }>()
  ).results.map(r => r.client_id);
  expect(remaining).toEqual([
   'dcr_recent_unused',
   'dcr_stale_active_code',
   'dcr_stale_active_tok',
   'workenvoy-android'
  ]);
 });
});

describe('EdgeSecretVault batch prefix reads, master key hygiene & key rotation hooks', () => {
 it('reads and decrypts all ai_keys:* secrets in a single D1 query, skipping corrupt rows', async () => {
  const db = new InMemoryD1Database();
  const sql = readFileSync(resolve('migrations/0001_init.sql'), 'utf8');
  await db.exec(sql);

  let selectCount = 0;
  const wrappedDb: D1Database = {
   prepare(query: string) {
    if (/^\s*SELECT\b/i.test(query)) selectCount++;
    return db.prepare(query);
   },
   batch: db.batch.bind(db),
   exec: db.exec.bind(db)
  };

  const vault = new EdgeSecretVault(wrappedDb, 't_batch', MASTER_KEY, fixedClock);
  await saveTenantAiKey(
   vault,
   { provider: 'gemini', apiKeys: ['AIza_BATCH_GEMINI_111111'], tier: 'free', freePlanConfirmed: true },
   fixedClock.iso()
  );
  await saveTenantAiKey(
   vault,
   { provider: 'openai', apiKeys: ['sk-batch-openai-222222'], tier: 'byok_payg', paygConfirmed: true },
   fixedClock.iso()
  );
  await saveTenantAiKey(
   vault,
   { provider: 'anthropic', apiKeys: ['sk-ant-batch-333333'], tier: 'byok_payg', paygConfirmed: true },
   fixedClock.iso()
  );
  // Corrupt ciphertext and invalid JSON rows under ai_keys: must be skipped without breaking others.
  await db
   .prepare(
    'INSERT INTO tenant_secrets (tenant_id, key, ciphertext, iv, alg, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
   )
   .bind('t_batch', 'ai_keys:groq', '!!!corrupt!!!', 'AAAA', 'AES-256-GCM', fixedClock.iso())
   .run();
  await vault.set('ai_keys:mistral', '{not-valid-json');
  // Unrelated prefix and similar prefix with '_' instead of ':' must NOT match.
  await vault.setJson('google:acct-1', { token: 'skip-me' });
  await vault.setJson('ai_keys_other:foo', { token: 'skip-me-too' });

  // Also add another tenant's ai_keys:gemini row to confirm tenant isolation.
  const otherVault = new EdgeSecretVault(db, 't_other', MASTER_KEY, fixedClock);
  await saveTenantAiKey(
   otherVault,
   { provider: 'gemini', apiKeys: ['AIza_OTHER_TENANT_999999'], tier: 'free', freePlanConfirmed: true },
   fixedClock.iso()
  );

  // Batch read executes strictly 1 SELECT query.
  selectCount = 0;
  const loaded = await loadTenantAiKeyMap(vault);
  expect(selectCount).toBe(1);
  expect(Object.keys(loaded).sort()).toEqual(['anthropic', 'gemini', 'openai']);
  expect(loaded.gemini?.apiKeys).toEqual(['AIza_BATCH_GEMINI_111111']);
  expect(loaded.openai?.apiKeys).toEqual(['sk-batch-openai-222222']);
  expect(loaded.anthropic?.apiKeys).toEqual(['sk-ant-batch-333333']);

  // listKeys handles '_' accurately via range scan.
  expect(await vault.listKeys('ai_keys:')).toEqual([
   'ai_keys:anthropic',
   'ai_keys:gemini',
   'ai_keys:groq',
   'ai_keys:mistral',
   'ai_keys:openai'
  ]);

  // Also verify exact SQLite range scan behavior on real SQLite.
  const sqliteDb = createRealSqliteD1();
  const sqliteVault = new EdgeSecretVault(sqliteDb, 't_sql', MASTER_KEY, fixedClock);
  await sqliteVault.set('ai_keys:gemini', 'g1');
  await sqliteVault.set('ai_keys:openai', 'o1');
  await sqliteVault.set('ai_keys_noise:x', 'nope');
  sqliteDb.preparedCalls = [];
  const sqliteBatch = await sqliteVault.getManyByPrefix('ai_keys:');
  expect(sqliteDb.preparedCalls).toHaveLength(1);
  expect(sqliteBatch).toEqual({ 'ai_keys:gemini': 'g1', 'ai_keys:openai': 'o1' });
 });

 it('keeps fallback path in loadTenantAiKeyMap for mock vaults without getJsonManyByPrefix', async () => {
  const mockVault = {
   listKeys: async () => ['google:1', 'ai_keys:gemini', 'ai_keys:invalid_provider'],
   getJson: async (key: string) =>
    key === 'ai_keys:gemini'
     ? {
        apiKeys: ['AIza_FALLBACK_KEY_123456'],
        tier: 'free',
        freePlanConfirmed: true,
        paygConfirmed: false,
        updatedAt: fixedClock.iso()
       }
     : null
  } as unknown as EdgeSecretVault;

  const map = await loadTenantAiKeyMap(mockVault);
  expect(map.gemini?.apiKeys).toEqual(['AIza_FALLBACK_KEY_123456']);
 });

 it('enforces master key hygiene and supports versioned ciphertext keyId hooks', async () => {
  const db = new InMemoryD1Database();

  for (const badKey of ['', '   ', 'short-key', 'a'.repeat(MIN_MASTER_KEY_LENGTH), 'ab'.repeat(10)]) {
   let caught: unknown;
   try {
    new EdgeSecretVault(db, 't1', badKey, fixedClock);
   } catch (err) {
    caught = err;
   }
   expect(caught).toBeInstanceOf(AppError);
   expect((caught as AppError).code).toBe('SETUP_REQUIRED');
  }

  // Valid passphrase (>= 16 chars) and valid 32-byte base64url key both work.
  const passVault = new EdgeSecretVault(db, 't_ok', MASTER_KEY, fixedClock);
  await passVault.set('legacy', 'plain-legacy');
  expect(await passVault.get('legacy')).toBe('plain-legacy');

  const raw32 = new Uint8Array(32);
  crypto.getRandomValues(raw32);
  const b64Key = base64UrlEncode(raw32);
  const vKey1 = new EdgeSecretVault(db, 't_ok', b64Key, fixedClock, { keyId: 'k1' });
  await vKey1.set('rotated', 'secret-with-key-id');

  const rawRow = await db
   .prepare('SELECT ciphertext FROM tenant_secrets WHERE tenant_id = ? AND key = ?')
   .bind('t_ok', 'rotated')
   .first<{ ciphertext: string }>();
  expect(rawRow?.ciphertext.startsWith('v1:k1:')).toBe(true);
  expect(await vKey1.get('rotated')).toBe('secret-with-key-id');

  // Versioned ciphertext parser handles both versioned and legacy unversioned values.
  expect(parseVersionedCiphertext(formatVersionedCiphertext('abc_def-123', 'k2027', 'v2'))).toEqual({
   version: 'v2',
   keyId: 'k2027',
   ciphertext: 'abc_def-123'
  });
  expect(parseVersionedCiphertext('unversionedCiphertext_123')).toEqual({
   version: null,
   keyId: null,
   ciphertext: 'unversionedCiphertext_123'
  });

  // Mismatched keyId fails closed.
  const vKey2 = new EdgeSecretVault(db, 't_ok', b64Key, fixedClock, { keyId: 'k2' });
  await expect(vKey2.get('rotated')).rejects.toMatchObject({ code: 'SECRET_DECRYPT_FAILED' });

  // Unversioned vault can still decrypt versioned ciphertext encrypted with same raw key.
  const vNoId = new EdgeSecretVault(db, 't_ok', b64Key, fixedClock);
  expect(await vNoId.get('rotated')).toBe('secret-with-key-id');
 });

 it('clones EdgeD1Store rows cleanly via structuredClone so caller mutations never leak', async () => {
  const db = new InMemoryD1Database();
  const store = await EdgeD1Store.load(db, 't_clone', fixedClock);
  store.put('tasks', 't1', { title: 'Original', nested: { tags: ['a', 'b'] } }, null);

  const fetched = store.get<{ title: string; nested: { tags: string[] } }>('tasks', 't1')!;
  fetched.data.nested.tags.push('mutated');
  expect(store.get<{ title: string; nested: { tags: string[] } }>('tasks', 't1')?.data.nested.tags).toEqual([
   'a',
   'b'
  ]);
 });
});
