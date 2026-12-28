import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  claimFirstOwnerIfUnclaimed,
  ensureBootstrapSchema,
  isPlaceholderValue,
  resolveBaseUrl,
  resolveEffectiveEnv,
} from '../../src/edge/bootstrap.js';
import { base64UrlDecode } from '../../src/edge/d1-store.js';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { generateVapidKeyPair, getVapidConfig } from '../../src/edge/push-send.js';
import type { D1Database, D1PreparedStatement, D1Result, EdgeEnv } from '../../src/edge/types.js';

interface RecordedQuery {
  sql: string;
  bindings: unknown[];
}

class SqliteD1Adapter implements D1Database {
  public readonly db: DatabaseSync;
  public queries: RecordedQuery[] = [];

  constructor(schemaSql?: string) {
    this.db = new DatabaseSync(':memory:');
    if (schemaSql) {
      this.db.exec(schemaSql);
    }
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
    this.queries.push({ sql: query, bindings: [] });
    this.db.exec(query);
    return { count: 1, duration: 0 };
  }
}

function createRealSqliteD1(): SqliteD1Adapter {
  const schema = readFileSync(resolve('migrations/0001_init.sql'), 'utf8');
  return new SqliteD1Adapter(schema);
}

/**
 * Strips single-line (//) and block (/* ... *\/) comments outside quoted strings
 * so JSONC can be parsed strictly with JSON.parse.
 */
function stripJsoncComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

describe('P10 deployment templates & config hygiene', () => {
  it('wrangler.jsonc is valid JSONC with Cloudflare 1-Click Deploy fields and zero real secrets/UUIDs', () => {
    const raw = readFileSync(resolve('wrangler.jsonc'), 'utf8');
    const parsed = JSON.parse(stripJsoncComments(raw)) as Record<string, unknown>;

    expect(parsed.$schema).toBe('./node_modules/wrangler/config-schema.json');
    expect(parsed.name).toBe('orbitdesk-edge');
    expect(parsed.main).toBe('dist/edge/worker.mjs');
    expect(parsed.compatibility_date).toBe('2026-04-01');
    expect(parsed.build).toEqual({ command: 'npm run build && npm run build:edge' });
    expect(parsed.triggers).toEqual({ crons: ['*/10 * * * *'] });
    expect(parsed.d1_databases).toEqual([
      {
        binding: 'DB',
        database_name: 'orbitdesk-db',
        database_id: '00000000-0000-0000-0000-000000000000',
        migrations_dir: 'migrations',
      },
    ]);
    expect(parsed.vars).toEqual({
      ORBITDESK_MODE: 'self_hosted',
      MAX_BETA_TENANTS: '100',
      GEMINI_MODEL: 'gemini-3.8-flash',
      GEMINI_FREE_PLAN_CONFIRMED: 'true',
    });

    // Zero real UUIDs (only all-zero placeholder allowed)
    const uuids = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
    expect(uuids).toEqual(['00000000-0000-0000-0000-000000000000']);

    // Zero personal emails, workers.dev URLs, or secret-looking tokens
    expect(raw).not.toMatch(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
    expect(raw).not.toMatch(/workers\.dev/i);
    expect(raw).not.toMatch(/AIza[0-9A-Za-z_-]{10,}|GOCSPX-|sk-[A-Za-z0-9]{16,}/);
  });

  it('.dev.vars.example contains only empty placeholders and zero real secrets', () => {
    const raw = readFileSync(resolve('.dev.vars.example'), 'utf8');
    const kvLines = raw
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l.length > 0 && !l.startsWith('#'));

    expect(kvLines).toEqual([
      'GOOGLE_CLIENT_ID=',
      'GOOGLE_CLIENT_SECRET=',
      'GEMINI_API_KEY=',
      'ORBITDESK_MASTER_KEY=',
    ]);

    for (const line of kvLines) {
      const [, val] = line.split('=');
      expect(val).toBe('');
    }

    expect(raw).toMatch(/ORBITDESK_MASTER_KEY/);
    expect(raw).toMatch(/VAPID_/);
    expect(raw).not.toMatch(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
    expect(raw).not.toMatch(/AIza[0-9A-Za-z_-]{10,}|GOCSPX-|sk-[A-Za-z0-9]{16,}/);
  });

  it('package.json defines deploy script pointing to wrangler.toml without changing version', () => {
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as {
      version: string;
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.deploy).toBe('wrangler deploy --config wrangler.toml');
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('isPlaceholderValue & resolveBaseUrl', () => {
  it('detects empty, REPLACE_WITH_, all-zero UUID, and example.com placeholders', () => {
    expect(isPlaceholderValue(undefined)).toBe(true);
    expect(isPlaceholderValue('')).toBe(true);
    expect(isPlaceholderValue('   ')).toBe(true);
    expect(isPlaceholderValue('REPLACE_WITH_GOOGLE_CLIENT_ID')).toBe(true);
    expect(isPlaceholderValue('replace_with_secret')).toBe(true);
    expect(isPlaceholderValue('00000000-0000-0000-0000-000000000000')).toBe(true);
    expect(isPlaceholderValue('00000000-dead-beef-cafe-123456789abc')).toBe(true);
    expect(isPlaceholderValue('owner@example.com')).toBe(true);
    expect(isPlaceholderValue('https://example.com')).toBe(true);
    expect(isPlaceholderValue('https://orbitdesk.example.com/callback')).toBe(true);

    expect(isPlaceholderValue('https://orbitdesk-edge.myteam.workers.dev')).toBe(false);
    expect(isPlaceholderValue('student@bmu.edu.in')).toBe(false);
    expect(isPlaceholderValue('real-32-byte-secret-value-abcdef')).toBe(false);
  });

  it('resolves explicit HTTPS ORBITDESK_BASE_URL or infers safe origin from request.url', () => {
    expect(
      resolveBaseUrl(
        { ORBITDESK_BASE_URL: '  https://my-desk.workers.dev/  ' },
        new Request('https://other.workers.dev/api/health')
      )
    ).toBe('https://my-desk.workers.dev');

    // Placeholder env falls back to request.url
    expect(
      resolveBaseUrl(
        { ORBITDESK_BASE_URL: 'https://example.com' },
        new Request('https://auto-inferred.workers.dev/auth/login?next=/')
      )
    ).toBe('https://auto-inferred.workers.dev');

    expect(
      resolveBaseUrl(
        { ORBITDESK_BASE_URL: 'REPLACE_WITH_BASE_URL' },
        new Request('https://auto-inferred.workers.dev/api/state')
      )
    ).toBe('https://auto-inferred.workers.dev');

    // Local dev http://127.0.0.1 and http://localhost are allowed from request
    expect(resolveBaseUrl({}, new Request('http://127.0.0.1:8787/api/health'))).toBe(
      'http://127.0.0.1:8787'
    );
    expect(resolveBaseUrl({}, new Request('http://localhost:8787/'))).toBe('http://localhost:8787');

    // Non-local http, credentials, and junk are rejected
    expect(resolveBaseUrl({ ORBITDESK_BASE_URL: 'http://insecure.myhost.org' })).toBe('');
    expect(resolveBaseUrl({}, new Request('http://insecure.myhost.org/api/health'))).toBe('');
    expect(resolveBaseUrl({ ORBITDESK_BASE_URL: 'https://user:pass@my-desk.workers.dev' })).toBe('');
    expect(resolveBaseUrl({ ORBITDESK_BASE_URL: 'not-a-url' })).toBe('');
  });
});

describe('ensureBootstrapSchema & resolveEffectiveEnv (real node:sqlite + 0001_init.sql)', () => {
  it('ensures bootstrap_config once per D1 instance via WeakSet cache', async () => {
    const db = new SqliteD1Adapter(); // Blank DB without pre-applied migration
    expect(await ensureBootstrapSchema(db)).toBe(true);
    const firstQueryCount = db.queries.length;
    expect(firstQueryCount).toBeGreaterThan(0);

    db.queries = [];
    expect(await ensureBootstrapSchema(db)).toBe(true);
    expect(db.queries).toHaveLength(0);
  });

  it('auto-bootstraps master_key and ES256 VAPID pair idempotently and never leaks secrets in meta', async () => {
    const db = createRealSqliteD1();
    const baseEnv: EdgeEnv = {
      DB: db,
      ORBITDESK_MODE: 'self_hosted',
      ORBITDESK_BASE_URL: '',
      ORBITDESK_MASTER_KEY: '',
      GOOGLE_CLIENT_ID: 'real-google-client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'real-google-client-secret',
      GEMINI_API_KEY: 'real-gemini-key-value',
    };
    const req = new Request('https://user-deploy.workers.dev/api/state');

    const first = await resolveEffectiveEnv(baseEnv, req);
    expect(first.meta).toEqual({
      baseUrl: 'https://user-deploy.workers.dev',
      baseUrlInferred: true,
      masterKeySource: 'bootstrapped',
      vapidSource: 'bootstrapped',
      googleOAuthConfigured: true,
      ownerEmailConfigured: false,
      ownerSource: 'unclaimed',
      aiKeyConfigured: true,
      mode: 'self_hosted',
      ready: true,
    });

    // Bootstrapped master key is a 32-byte base64url key
    expect(base64UrlDecode(first.env.ORBITDESK_MASTER_KEY).byteLength).toBe(32);

    // Bootstrapped VAPID pair is valid per getVapidConfig
    const vapid = getVapidConfig(first.env);
    expect(vapid).not.toBeNull();
    expect(vapid?.subject).toBe('https://user-deploy.workers.dev');

    // Meta MUST NOT contain raw master_key or vapid_private_key
    const metaJson = JSON.stringify(first.meta);
    expect(metaJson).not.toContain(first.env.ORBITDESK_MASTER_KEY);
    expect(metaJson).not.toContain(first.env.VAPID_PRIVATE_KEY!);

    // Second call returns the exact same persisted values (idempotent)
    const second = await resolveEffectiveEnv(baseEnv, req);
    expect(second.env.ORBITDESK_MASTER_KEY).toBe(first.env.ORBITDESK_MASTER_KEY);
    expect(second.env.VAPID_PUBLIC_KEY).toBe(first.env.VAPID_PUBLIC_KEY);
    expect(second.env.VAPID_PRIVATE_KEY).toBe(first.env.VAPID_PRIVATE_KEY);
    expect(second.meta.masterKeySource).toBe('bootstrapped');
    expect(second.meta.vapidSource).toBe('bootstrapped');
  });

  it('never overrides explicit Workers secrets for master key, VAPID, or owner email', async () => {
    const db = createRealSqliteD1();
    const explicitVapid = await generateVapidKeyPair();
    const explicitEnv: EdgeEnv = {
      DB: db,
      ORBITDESK_MODE: 'self_hosted',
      ORBITDESK_BASE_URL: 'https://prod-desk.workers.dev',
      ORBITDESK_MASTER_KEY: 'explicit-master-secret-32-bytes-long!!',
      OWNER_EMAIL: 'owner@bmu.edu.in',
      GOOGLE_CLIENT_ID: 'real-google-client-id',
      GOOGLE_CLIENT_SECRET: 'real-google-client-secret',
      VAPID_PUBLIC_KEY: explicitVapid.publicKey,
      VAPID_PRIVATE_KEY: explicitVapid.privateKey,
      VAPID_SUBJECT: 'mailto:owner@bmu.edu.in',
    };

    const res = await resolveEffectiveEnv(explicitEnv, new Request('https://other.workers.dev/'));
    expect(res.env.ORBITDESK_BASE_URL).toBe('https://prod-desk.workers.dev');
    expect(res.env.ORBITDESK_MASTER_KEY).toBe('explicit-master-secret-32-bytes-long!!');
    expect(res.env.VAPID_PUBLIC_KEY).toBe(explicitVapid.publicKey);
    expect(res.env.VAPID_PRIVATE_KEY).toBe(explicitVapid.privateKey);
    expect(res.env.OWNER_EMAIL).toBe('owner@bmu.edu.in');
    expect(res.meta).toEqual({
      baseUrl: 'https://prod-desk.workers.dev',
      baseUrlInferred: false,
      masterKeySource: 'secret',
      vapidSource: 'secret',
      googleOAuthConfigured: true,
      ownerEmailConfigured: true,
      ownerSource: 'env',
      aiKeyConfigured: false,
      mode: 'self_hosted',
      ready: true,
    });
  });

  it('handles InMemoryD1Database gracefully and reports missing masterKeySource on broken DB', async () => {
    const memDb = new InMemoryD1Database();
    const env: EdgeEnv = {
      DB: memDb,
      ORBITDESK_MODE: 'self_hosted',
      ORBITDESK_BASE_URL: '',
      ORBITDESK_MASTER_KEY: '',
      GOOGLE_CLIENT_ID: 'gcid',
      GOOGLE_CLIENT_SECRET: 'gsec',
    };
    const r1 = await resolveEffectiveEnv(env, new Request('http://127.0.0.1:8787/'));
    const r2 = await resolveEffectiveEnv(env, new Request('http://127.0.0.1:8787/'));
    expect(r1.meta.masterKeySource).toBe('bootstrapped');
    expect(r1.meta.vapidSource).toBe('bootstrapped');
    expect(r1.env.ORBITDESK_MASTER_KEY).toBe(r2.env.ORBITDESK_MASTER_KEY);
    expect(r1.env.VAPID_PUBLIC_KEY).toBe(r2.env.VAPID_PUBLIC_KEY);
    expect(r1.env.VAPID_SUBJECT).toBe('https://orbitdesk.local');

    // Broken DB mock (e.g. D1 outage) reports missing cleanly without throwing
    const brokenDb: D1Database = {
      prepare() {
        throw new Error('D1_ERROR: database unavailable');
      },
      async batch() {
        throw new Error('D1_ERROR: database unavailable');
      },
      async exec() {
        throw new Error('D1_ERROR: database unavailable');
      },
    };
    const brokenRes = await resolveEffectiveEnv(
      { ...env, DB: brokenDb },
      new Request('https://down.workers.dev/')
    );
    expect(brokenRes.meta.masterKeySource).toBe('missing');
    expect(brokenRes.meta.vapidSource).toBe('missing');
    expect(brokenRes.meta.ready).toBe(false);
  });
});

describe('claimFirstOwnerIfUnclaimed (atomic first-owner claim)', () => {
  it('atomically claims first user when tenants = 0 and rejects second user', async () => {
    const db = createRealSqliteD1();
    const env: EdgeEnv = {
      DB: db,
      ORBITDESK_MODE: 'self_hosted',
      ORBITDESK_BASE_URL: 'https://my-desk.workers.dev',
      ORBITDESK_MASTER_KEY: '',
      GOOGLE_CLIENT_ID: 'gcid',
      GOOGLE_CLIENT_SECRET: 'gsec',
    };

    const claim1 = await claimFirstOwnerIfUnclaimed(db, env, 'First.Owner@BMU.edu.in ');
    expect(claim1).toEqual({ claimed: true, ownerEmail: 'first.owner@bmu.edu.in' });

    // Second user cannot overwrite claimed owner
    const claim2 = await claimFirstOwnerIfUnclaimed(db, env, 'attacker@evil.org');
    expect(claim2).toEqual({ claimed: false, ownerEmail: 'first.owner@bmu.edu.in' });

    // resolveEffectiveEnv now surfaces claimed owner and uses mailto:<owner> for VAPID_SUBJECT
    const effective = await resolveEffectiveEnv(env);
    expect(effective.meta.ownerSource).toBe('claimed');
    expect(effective.meta.ownerEmailConfigured).toBe(true);
    expect(effective.env.OWNER_EMAIL).toBe('first.owner@bmu.edu.in');
    expect(effective.env.VAPID_SUBJECT).toBe('mailto:first.owner@bmu.edu.in');
  });

  it('prevents concurrent race between two simultaneous first logins', async () => {
    const db = createRealSqliteD1();
    const env: EdgeEnv = {
      DB: db,
      ORBITDESK_MODE: 'self_hosted',
      ORBITDESK_BASE_URL: 'https://my-desk.workers.dev',
      ORBITDESK_MASTER_KEY: '',
      GOOGLE_CLIENT_ID: 'gcid',
      GOOGLE_CLIENT_SECRET: 'gsec',
    };

    const [a, b] = await Promise.all([
      claimFirstOwnerIfUnclaimed(db, env, 'alice@bmu.edu.in'),
      claimFirstOwnerIfUnclaimed(db, env, 'bob@bmu.edu.in'),
    ]);

    expect([a.claimed, b.claimed].filter(Boolean)).toHaveLength(1);
    expect(a.ownerEmail).toBe(b.ownerEmail);
    expect(['alice@bmu.edu.in', 'bob@bmu.edu.in']).toContain(a.ownerEmail);
  });

  it('refuses to claim when tenants table already has rows and no prior claim exists', async () => {
    const db = createRealSqliteD1();
    const now = '2026-12-28T18:00:00.000Z';
    await db
      .prepare(
        'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .bind('t-existing', 'legacy@bmu.edu.in', 'Legacy', now, now, now)
      .run();

    const env: EdgeEnv = {
      DB: db,
      ORBITDESK_MODE: 'self_hosted',
      ORBITDESK_BASE_URL: 'https://my-desk.workers.dev',
      ORBITDESK_MASTER_KEY: '',
      GOOGLE_CLIENT_ID: 'gcid',
      GOOGLE_CLIENT_SECRET: 'gsec',
    };

    const res = await claimFirstOwnerIfUnclaimed(db, env, 'newcomer@bmu.edu.in');
    expect(res).toEqual({ claimed: false, ownerEmail: '' });
  });

  it('respects explicit OWNER_EMAIL and beta_multi_tenant mode without claiming', async () => {
    const db = createRealSqliteD1();
    const explicitEnv: EdgeEnv = {
      DB: db,
      ORBITDESK_MODE: 'self_hosted',
      ORBITDESK_BASE_URL: 'https://my-desk.workers.dev',
      ORBITDESK_MASTER_KEY: '',
      OWNER_EMAIL: 'Configured@BMU.edu.in',
      GOOGLE_CLIENT_ID: 'gcid',
      GOOGLE_CLIENT_SECRET: 'gsec',
    };

    expect(await claimFirstOwnerIfUnclaimed(db, explicitEnv, 'other@bmu.edu.in')).toEqual({
      claimed: false,
      ownerEmail: 'configured@bmu.edu.in',
    });

    const betaEnv: EdgeEnv = {
      ...explicitEnv,
      ORBITDESK_MODE: 'beta_multi_tenant',
      OWNER_EMAIL: undefined,
    };
    expect(await claimFirstOwnerIfUnclaimed(db, betaEnv, 'beta-user@bmu.edu.in')).toEqual({
      claimed: false,
      ownerEmail: '',
    });
  });
});
