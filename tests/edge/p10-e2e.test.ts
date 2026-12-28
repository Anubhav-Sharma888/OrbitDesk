import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { handleEdgeRequest, handleEdgeScheduled } from '../../src/edge/worker.js';
import type { D1Database, D1PreparedStatement, D1Result, EdgeEnv } from '../../src/edge/types.js';
import type { SetupStatusSnapshot } from '../../src/edge/routes/setup-page.js';

class SqliteD1Adapter implements D1Database {
  public readonly db: DatabaseSync;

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
        const row = adapter.db.prepare(sql).get(...(bindings as SQLInputValue[])) as
          | Record<string, unknown>
          | undefined;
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
      for (const stmt of statements) {
        results.push((await stmt.run()) as D1Result<T>);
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

function makeFreshDeployEnv(db: D1Database, overrides: Partial<EdgeEnv> = {}): EdgeEnv {
  return {
    DB: db,
    ORBITDESK_MODE: 'self_hosted',
    ORBITDESK_BASE_URL: '',
    ORBITDESK_MASTER_KEY: '',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    ...overrides,
  };
}

function makeGoogleMockFetch(identity: { sub: string; email: string; name?: string }): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'mock-access-token',
          refresh_token: 'mock-refresh-token',
          expires_in: 3600,
          scope: 'openid email profile https://www.googleapis.com/auth/gmail.readonly',
          token_type: 'Bearer',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('openidconnect.googleapis.com/v1/userinfo')) {
      return new Response(
        JSON.stringify({
          sub: identity.sub,
          email: identity.email,
          email_verified: true,
          name: identity.name ?? identity.email.split('@')[0],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not found', { status: 404 });
  }) as typeof fetch;
}

const WORKER_ORIGIN = 'https://fresh-deploy.workers.dev';

describe('P10 Zero-Friction 1-Click Deploy End-to-End', () => {
  it('handles fresh 1-click deploy: redirects GET / -> /setup, renders Haven /setup, exposes zero-secret /api/setup/status', async () => {
    const db = createRealSqliteD1();
    const env = makeFreshDeployEnv(db);

    // 1. GET / redirects 302 -> /setup with Cache-Control: no-store
    const rootResp = await handleEdgeRequest(new Request(`${WORKER_ORIGIN}/`), env);
    expect(rootResp.status).toBe(302);
    expect(rootResp.headers.get('location')).toBe('/setup');
    expect(rootResp.headers.get('cache-control')).toBe('no-store');

    // 2. GET /?demo=1 still serves the app (200) so users can preview Demo Workspace
    const demoResp = await handleEdgeRequest(new Request(`${WORKER_ORIGIN}/?demo=1`), env, undefined, {
      uiHtml: '<!doctype html><html><body>OrbitDesk Demo App</body></html>',
    });
    expect(demoResp.status).toBe(200);
    expect(await demoResp.text()).toContain('OrbitDesk Demo App');

    // 3. GET /setup returns 200 Haven HTML with inferred redirect URI and Publish App callout
    const setupResp = await handleEdgeRequest(new Request(`${WORKER_ORIGIN}/setup`), env);
    expect(setupResp.status).toBe(200);
    expect(setupResp.headers.get('content-type')).toContain('text/html');
    expect(setupResp.headers.get('cache-control')).toBe('no-store');
    const setupHtml = await setupResp.text();
    expect(setupHtml).toContain(`${WORKER_ORIGIN}/oauth/google/callback`);
    expect(setupHtml).toContain('Publish App');
    expect(setupHtml).not.toMatch(/<script\b/i);

    // 4. GET /api/setup/status returns ready: false with bootstrapped keys & zero secrets leaked
    const statusResp = await handleEdgeRequest(new Request(`${WORKER_ORIGIN}/api/setup/status`), env);
    expect(statusResp.status).toBe(200);
    expect(statusResp.headers.get('cache-control')).toBe('no-store');
    const rawStatusText = await statusResp.text();
    const status = JSON.parse(rawStatusText) as SetupStatusSnapshot;

    expect(status.ready).toBe(false);
    expect(status.mode).toBe('self_hosted');
    expect(status.baseUrl).toBe(WORKER_ORIGIN);
    expect(status.baseUrlInferred).toBe(true);
    expect(status.googleRedirectUri).toBe(`${WORKER_ORIGIN}/oauth/google/callback`);
    expect(status.zohoRedirectUri).toBe(`${WORKER_ORIGIN}/oauth/zoho/callback`);
    expect(status.checks).toEqual({
      d1: true,
      masterKey: 'bootstrapped',
      vapid: 'bootstrapped',
      googleOAuth: false,
      owner: 'unclaimed',
      aiKey: false,
    });

    // Verify ZERO bootstrapped secrets leaked in either /api/setup/status or /setup
    const bootstrapRows = db.db.prepare('SELECT key, value FROM bootstrap_config').all() as Array<{
      key: string;
      value: string;
    }>;
    expect(bootstrapRows.length).toBeGreaterThanOrEqual(3);
    for (const row of bootstrapRows) {
      expect(rawStatusText).not.toContain(row.value);
      expect(setupHtml).not.toContain(row.value);
    }
  });

  it('serves the app at GET /, marks ready: true once Google OAuth secrets are added, and atomically claims first owner', async () => {
    const db = createRealSqliteD1();
    const env = makeFreshDeployEnv(db, {
      GOOGLE_CLIENT_ID: 'real-client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'GOCSPX-real-client-secret',
    });

    // 1. /api/setup/status reports ready: true
    const statusBefore = (await (
      await handleEdgeRequest(new Request(`${WORKER_ORIGIN}/api/setup/status`), env)
    ).json()) as SetupStatusSnapshot;
    expect(statusBefore.ready).toBe(true);
    expect(statusBefore.checks.googleOAuth).toBe(true);
    expect(statusBefore.checks.masterKey).toBe('bootstrapped');
    expect(statusBefore.checks.vapid).toBe('bootstrapped');
    expect(statusBefore.checks.owner).toBe('unclaimed');

    // 2. GET / serves the OrbitDesk app (200, NOT redirected)
    const appResp = await handleEdgeRequest(new Request(`${WORKER_ORIGIN}/`), env, undefined, {
      uiHtml: '<!doctype html><html><body>OrbitDesk Live App</body></html>',
    });
    expect(appResp.status).toBe(200);
    expect(await appResp.text()).toContain('OrbitDesk Live App');

    // 3. First user signs in via Google OAuth web login -> claims owner in D1
    const loginStart = await handleEdgeRequest(
      new Request(`${WORKER_ORIGIN}/oauth/login?direct=1`),
      env
    );
    expect(loginStart.status).toBe(302);
    const googleAuthUrl = new URL(loginStart.headers.get('location')!);
    expect(googleAuthUrl.searchParams.get('redirect_uri')).toBe(`${WORKER_ORIGIN}/oauth/google/callback`);
    const firstState = googleAuthUrl.searchParams.get('state')!;

    const firstCb = await handleEdgeRequest(
      new Request(`${WORKER_ORIGIN}/oauth/google/callback?state=${encodeURIComponent(firstState)}&code=auth-code-1`),
      env,
      undefined,
      { fetchImpl: makeGoogleMockFetch({ sub: 'sub-founder', email: 'founder@mydomain.org', name: 'Founder' }) }
    );
    expect(firstCb.status).toBe(302);
    expect(firstCb.headers.get('location')).toBe('/');
    expect(firstCb.headers.get('set-cookie')).toContain('orbitdesk_session=');

    // 4. /api/setup/status now reports owner: 'claimed' without leaking founder email
    const statusAfterResp = await handleEdgeRequest(new Request(`${WORKER_ORIGIN}/api/setup/status`), env);
    const statusAfterText = await statusAfterResp.text();
    const statusAfter = JSON.parse(statusAfterText) as SetupStatusSnapshot;
    expect(statusAfter.checks.owner).toBe('claimed');
    expect(statusAfterText).not.toContain('founder@mydomain.org');

    // 5. Second user attempts Google OAuth sign-in -> rejected 403 (owner locked!)
    const loginStart2 = await handleEdgeRequest(
      new Request(`${WORKER_ORIGIN}/oauth/login?direct=1`),
      env
    );
    const secondState = new URL(loginStart2.headers.get('location')!).searchParams.get('state')!;
    const secondCb = await handleEdgeRequest(
      new Request(`${WORKER_ORIGIN}/oauth/google/callback?state=${encodeURIComponent(secondState)}&code=auth-code-2`),
      env,
      undefined,
      { fetchImpl: makeGoogleMockFetch({ sub: 'sub-intruder', email: 'intruder@other.org', name: 'Intruder' }) }
    );
    expect(secondCb.status).toBe(403);
    expect(await secondCb.text()).toContain('Owner access required');

    // 6. Claimed owner can sign in again cleanly
    const loginStart3 = await handleEdgeRequest(
      new Request(`${WORKER_ORIGIN}/oauth/login?direct=1`),
      env
    );
    const thirdState = new URL(loginStart3.headers.get('location')!).searchParams.get('state')!;
    const thirdCb = await handleEdgeRequest(
      new Request(`${WORKER_ORIGIN}/oauth/google/callback?state=${encodeURIComponent(thirdState)}&code=auth-code-3`),
      env,
      undefined,
      { fetchImpl: makeGoogleMockFetch({ sub: 'sub-founder', email: 'founder@mydomain.org', name: 'Founder' }) }
    );
    expect(thirdCb.status).toBe(302);
    expect(thirdCb.headers.get('location')).toBe('/');
  });

  it('reports beta_multi_tenant mode and owner: multi_tenant in /api/setup/status', async () => {
    const db = createRealSqliteD1();
    const env = makeFreshDeployEnv(db, {
      ORBITDESK_MODE: 'beta_multi_tenant',
      GOOGLE_CLIENT_ID: 'beta-client-id',
      GOOGLE_CLIENT_SECRET: 'beta-client-secret',
    });

    const resp = await handleEdgeRequest(new Request(`${WORKER_ORIGIN}/api/setup/status`), env);
    expect(resp.status).toBe(200);
    const status = (await resp.json()) as SetupStatusSnapshot;
    expect(status.mode).toBe('beta_multi_tenant');
    expect(status.checks.owner).toBe('multi_tenant');
    expect(status.ready).toBe(true);
  });

  it('runs handleEdgeScheduled cleanly on a 1-click deploy using auto-bootstrapped env', async () => {
    const db = createRealSqliteD1();
    const env = makeFreshDeployEnv(db, {
      GOOGLE_CLIENT_ID: 'cron-client-id',
      GOOGLE_CLIENT_SECRET: 'cron-client-secret',
    });

    const result = await handleEdgeScheduled({ cron: '*/10 * * * *' }, env);
    expect(result.checkedTenants).toBe(0);
    expect(result.syncedTenants).toBe(0);
    expect(result.warnings).toEqual([]);

    // Confirm bootstrap_config was populated during scheduled run
    const keys = (
      db.db.prepare('SELECT key FROM bootstrap_config ORDER BY key ASC').all() as Array<{ key: string }>
    ).map(r => r.key);
    expect(keys).toContain('master_key');
    expect(keys).toContain('vapid_public_key');
    expect(keys).toContain('vapid_private_key');
  });
});
