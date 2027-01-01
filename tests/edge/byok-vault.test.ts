import { describe, expect, it } from 'vitest';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { EdgeD1Store, EdgeSecretVault, sha256Hex } from '../../src/edge/d1-store.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../../src/edge/oauth21.js';
import { handleEdgeRequest } from '../../src/edge/worker.js';
import { GEMINI_CAPACITY_FALLBACK_MODELS } from '../../src/edge/agent/ai-provider.js';
import {
  loadTenantAiKeyMap,
  parseAndValidateTenantAiKeyInput,
  scrubSecretList,
  tenantAiKeySecretName,
} from '../../src/edge/ai-keys.js';
import type { EdgeEnv } from '../../src/edge/types.js';
import type { Conversation, UiState } from '../../src/shared/contracts.js';

const BASE_URL = 'https://workenvoy.example.workers.dev';
const MASTER_KEY = 'byok-vault-test-master-key-32-bytes!!';

async function setupMultiTenantEnv(overrides: Partial<EdgeEnv> = {}) {
  const db = new InMemoryD1Database();
  const env: EdgeEnv = {
    DB: db,
    WORKENVOY_MODE: 'beta_multi_tenant',
    WORKENVOY_BASE_URL: BASE_URL,
    WORKENVOY_MASTER_KEY: MASTER_KEY,
    GOOGLE_CLIENT_ID: 'gcid',
    GOOGLE_CLIENT_SECRET: 'gsec',
    ...overrides,
  };
  const iso = new Date().toISOString();
  await db
    .prepare('INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind('t_alice', 'alice@example.com', 'Alice', iso, iso, iso)
    .run();
  await db
    .prepare('INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind('t_bob', 'bob@example.com', 'Bob', iso, iso, iso)
    .run();

  const aliceSession = await createSessionToken(env, 't_alice');
  const bobSession = await createSessionToken(env, 't_bob');
  const mcpRaw = 'od_mcp_test_bearer_token_0123456789abcdef';
  const mcpHash = await sha256Hex(mcpRaw);
  const nowMs = Date.now();
  await db
    .prepare(
      'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(mcpHash, 'access', 'fam_1', 'client_1', 't_alice', 'workenvoy:read workenvoy:write workenvoy:sync', nowMs + 3600_000, null, nowMs)
    .run();

  return {
    db,
    env,
    aliceCookie: `${SESSION_COOKIE_NAME}=${aliceSession.token}`,
    bobCookie: `${SESSION_COOKIE_NAME}=${bobSession.token}`,
    bearerHeader: `Bearer ${mcpRaw}`,
  };
}

async function rpc(
  env: EdgeEnv,
  authHeaders: Record<string, string>,
  type: string,
  payload: Record<string, unknown>,
  options: { fetchImpl?: typeof fetch; requestId?: string } = {}
) {
  const res = await handleEdgeRequest(
    new Request(`${BASE_URL}/api/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: BASE_URL,
        ...authHeaders,
      },
      body: JSON.stringify({
        type,
        requestId: options.requestId ?? `req-${type}-${Math.random().toString(36).slice(2, 8)}`,
        payload,
      }),
    }),
    env,
    undefined,
    options.fetchImpl ? { fetchImpl: options.fetchImpl } : undefined
  );
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as { ok: boolean; value?: any; error?: { code: string; message: string }; state?: UiState } };
}

describe('Per-user encrypted BYOK API key vault', () => {
  it('validates multi-key input, billing confirmation, and SSRF protection on custom baseUrl', () => {
    const parsed = parseAndValidateTenantAiKeyInput({
      provider: 'gemini',
      apiKeys: 'key_one_123456\nkey_two_654321, key_one_123456',
      tier: 'free',
      freePlanConfirmed: true,
    });
    expect(parsed.apiKeys).toEqual(['key_one_123456', 'key_two_654321']);

    // Reject missing billing confirmation
    expect(() =>
      parseAndValidateTenantAiKeyInput({
        provider: 'openai',
        apiKeys: ['sk-valid-key-123456'],
        tier: 'byok_payg',
        paygConfirmed: false,
      })
    ).toThrow(/pay-as-you-go/i);

    // Reject > 5 keys
    expect(() =>
      parseAndValidateTenantAiKeyInput({
        provider: 'gemini',
        apiKeys: ['k1_12345', 'k2_12345', 'k3_12345', 'k4_12345', 'k5_12345', 'k6_12345'],
        tier: 'free',
        freePlanConfirmed: true,
      })
    ).toThrow(/at most 5/i);

    // SSRF blocked on custom baseUrl
    for (const badUrl of [
      'http://api.example.com/v1',
      'https://127.0.0.1/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/v1',
      'https://localhost/v1',
      'https://user:pass@api.example.com/v1',
    ]) {
      expect(() =>
        parseAndValidateTenantAiKeyInput({
          provider: 'custom',
          apiKeys: ['custom-key-123456'],
          baseUrl: badUrl,
          tier: 'free',
          freePlanConfirmed: true,
        })
      ).toThrow();
    }

    // Valid custom HTTPS FQDN passes and strips trailing slash
    const validCustom = parseAndValidateTenantAiKeyInput({
      provider: 'custom',
      apiKeys: 'custom-key-123456',
      baseUrl: 'https://llm.example.org/v1/',
      model: 'my-org/model:free',
      tier: 'free',
      freePlanConfirmed: true,
    });
    expect(validCustom.baseUrl).toBe('https://llm.example.org/v1');

    expect(scrubSecretList('Failed with secret-key-abcdef and short', ['secret-key-abcdef', 'short'])).toBe(
      'Failed with [redacted] and short'
    );
  });

  it('encrypts keys at rest, isolates tenants strictly, and never leaks plaintext keys in UiState/activity', async () => {
    const { db, env, aliceCookie, bobCookie } = await setupMultiTenantEnv();
    const aliceKey1 = 'AIza_ALICE_SECRET_PRIMARY_111111';
    const aliceKey2 = 'AIza_ALICE_SECRET_BACKUP_222222';

    const saveRes = await rpc(env, { Cookie: aliceCookie }, 'ai.key.save', {
      provider: 'gemini',
      apiKeys: [aliceKey1, aliceKey2],
      tier: 'free',
      freePlanConfirmed: true,
      model: 'gemini-3.8-flash',
    });
    expect(saveRes.status).toBe(200);
    expect(saveRes.json.ok).toBe(true);
    expect(saveRes.text).not.toContain(aliceKey1);
    expect(saveRes.text).not.toContain(aliceKey2);

    const aliceMeta = saveRes.json.state!.aiKeyMeta!.find(m => m.provider === 'gemini');
    expect(aliceMeta).toMatchObject({
      provider: 'gemini',
      configured: true,
      keyCount: 2,
      source: 'user_vault',
      tier: 'free',
      freePlanConfirmed: true,
    });

    // Verify encrypted ciphertext in tenant_secrets table (no plaintext anywhere in DB row!)
    const rawSecretRow = await db
      .prepare('SELECT ciphertext, iv FROM tenant_secrets WHERE tenant_id = ? AND key = ?')
      .bind('t_alice', tenantAiKeySecretName('gemini'))
      .first<{ ciphertext: string; iv: string }>();
    expect(rawSecretRow).toBeTruthy();
    expect(rawSecretRow!.ciphertext).not.toContain(aliceKey1);
    expect(rawSecretRow!.ciphertext).not.toContain(aliceKey2);

    // Tenant isolation: Bob sees zero keys from Alice's vault
    const bobState = await rpc(env, { Cookie: bobCookie }, 'state.get', {});
    expect(bobState.json.ok).toBe(true);
    expect(bobState.text).not.toContain(aliceKey1);
    expect(bobState.text).not.toContain(aliceKey2);
    const bobGemini = bobState.json.state!.aiKeyMeta!.find(m => m.provider === 'gemini');
    expect(bobGemini?.configured).toBe(false);
    expect(bobGemini?.source).toBe('none');

    const bobVault = new EdgeSecretVault(db, 't_bob', MASTER_KEY);
    expect(await loadTenantAiKeyMap(bobVault)).toEqual({});

    // Remove Alice's key
    const removeRes = await rpc(env, { Cookie: aliceCookie }, 'ai.key.remove', { provider: 'gemini' });
    expect(removeRes.json.ok).toBe(true);
    const afterRemove = removeRes.json.state!.aiKeyMeta!.find(m => m.provider === 'gemini');
    expect(afterRemove?.configured).toBe(false);
    expect(afterRemove?.source).toBe('none');
  });

  it('fails over across multiple user-vault keys on 429, scrubs keys from errors, and falls back to server_env for owner only', async () => {
    const serverKey = 'AIza_SERVER_ENV_FALLBACK_999999';
    const { env, aliceCookie, bobCookie } = await setupMultiTenantEnv({
      OWNER_EMAIL: 'alice@example.com',
      GEMINI_API_KEY: serverKey,
      GEMINI_FREE_PLAN_CONFIRMED: 'true',
    });

    // Non-owner in beta_multi_tenant NEVER inherits server_env keys
    const bobInitial = await rpc(env, { Cookie: bobCookie }, 'state.get', {});
    expect(bobInitial.json.state!.aiKeyMeta!.find(m => m.provider === 'gemini')).toMatchObject({
      configured: false,
      source: 'none',
      keyCount: 0,
    });

    // Before saving user key, owner source is server_env
    const initial = await rpc(env, { Cookie: aliceCookie }, 'state.get', {});
    expect(initial.json.state!.aiKeyMeta!.find(m => m.provider === 'gemini')).toMatchObject({
      configured: true,
      source: 'server_env',
      keyCount: 1,
    });

    // Enable AI + consent
    const settingsRes = await rpc(env, { Cookie: aliceCookie }, 'settings.save', {
      settings: {
        timeZone: 'Asia/Kolkata',
        automationEnabled: false,
        aiEnabled: true,
        aiConsent: true,
        aiProvider: 'gemini',
        aiModel: 'gemini-3.8-flash',
        aiBillingTier: 'free',
        accountDefaults: {},
        retentionDays: 90,
      },
    });
    expect(settingsRes.json.ok).toBe(true);

    // Save 2 keys in Alice's vault (overrides server_env)
    const userKey1 = 'AIza_USER_KEY_QUOTA_HIT_111111';
    const userKey2 = 'AIza_USER_KEY_SUCCEEDS_222222';
    await rpc(env, { Cookie: aliceCookie }, 'ai.key.save', {
      provider: 'gemini',
      apiKeys: [userKey1, userKey2],
      tier: 'free',
      freePlanConfirmed: true,
      model: 'gemini-3.8-flash',
    });

    const store = await EdgeD1Store.load(env.DB, 't_alice');
    store.put<Conversation>(
      'conversations',
      'conv-1',
      { id: 'conv-1', version: 1, title: 'Test', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      null
    );
    await store.flush();

    const seenKeys: string[] = [];
    const failoverFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      const sentKey = headers.get('x-goog-api-key') ?? '';
      seenKeys.push(sentKey);
      if (sentKey === userKey1) {
        return new Response(JSON.stringify({ error: { message: `Quota exceeded for ${userKey1}` } }), {
          status: 429,
          headers: { 'retry-after': '120' },
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Hello from backup key!' }] }, finishReason: 'STOP' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const agentRes = await rpc(
      env,
      { Cookie: aliceCookie },
      'agent.run',
      { conversationId: 'conv-1', text: 'Say hi' },
      { fetchImpl: failoverFetch }
    );
    expect(agentRes.json.ok).toBe(true);
    expect(seenKeys).toEqual([userKey1, userKey2]);
    expect(agentRes.text).not.toContain(userKey1);
    expect(agentRes.text).not.toContain(userKey2);
    expect(agentRes.text).not.toContain(serverKey);
    expect(agentRes.json.value?.assistantMessage?.text).toContain('Hello from backup key!');

    // Verify key scrubbing when upstream throws an error containing the raw key
    const throwingFetch: typeof fetch = async () => {
      throw new Error(`Network leaked ${userKey1} and ${userKey2}`);
    };
    const errRes = await rpc(
      env,
      { Cookie: aliceCookie },
      'agent.run',
      { conversationId: 'conv-1', text: 'Trigger error' },
      { fetchImpl: throwingFetch }
    );
    expect(errRes.json.ok).toBe(false);
    expect(errRes.text).not.toContain(userKey1);
    expect(errRes.text).not.toContain(userKey2);
  });

  it('supports appending multiple API keys per provider and custom fallback models with resilient Gemini defaults', async () => {
    expect(GEMINI_CAPACITY_FALLBACK_MODELS).toEqual(
      expect.arrayContaining(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'])
    );
    const { env, aliceCookie } = await setupMultiTenantEnv();
    const key1 = 'AIza_ACCOUNT_ONE_FREE_KEY_111111';
    const key2 = 'AIza_ACCOUNT_TWO_FREE_KEY_222222';

    const firstSave = await rpc(env, { Cookie: aliceCookie }, 'ai.key.save', {
      provider: 'gemini',
      apiKeys: [key1],
      model: 'gemini-3.8-flash',
      fallbackModels: ['gemini-3.5-flash-lite', 'gemini-2.5-flash'],
      tier: 'free',
      freePlanConfirmed: true,
    });
    expect(firstSave.status).toBe(200);
    expect(firstSave.json.ok).toBe(true);
    expect(firstSave.json.state!.aiKeyMeta!.find(m => m.provider === 'gemini')).toMatchObject({
      keyCount: 1,
      model: 'gemini-3.8-flash',
      fallbackModels: ['gemini-3.5-flash-lite', 'gemini-2.5-flash'],
    });

    const appendSave = await rpc(env, { Cookie: aliceCookie }, 'ai.key.save', {
      provider: 'gemini',
      apiKeys: [key2],
      append: true,
      tier: 'free',
      freePlanConfirmed: true,
    });
    expect(appendSave.status).toBe(200);
    expect(appendSave.json.ok).toBe(true);
    expect(appendSave.text).not.toContain(key1);
    expect(appendSave.text).not.toContain(key2);
    expect(appendSave.json.state!.aiKeyMeta!.find(m => m.provider === 'gemini')).toMatchObject({
      keyCount: 2,
      model: 'gemini-3.8-flash',
      fallbackModels: ['gemini-3.5-flash-lite', 'gemini-2.5-flash'],
    });
  });

  it('rejects Bearer/MCP tokens with 403 FORBIDDEN on session-only key & routine RPC commands', async () => {
    const { env, bearerHeader } = await setupMultiTenantEnv();
    const restricted: Array<[string, Record<string, unknown>]> = [
      ['ai.key.save', { provider: 'gemini', apiKeys: ['AIza_BLOCKED_KEY_123456'], tier: 'free', freePlanConfirmed: true }],
      ['ai.key.remove', { provider: 'gemini' }],
      ['routine.save', { title: 'Morning', prompt: 'Check mail', frequency: 'daily', timeOfDay: '08:00' }],
      ['routine.delete', { id: 'r1' }],
      ['routine.runNow', { id: 'r1' }],
    ];
    for (const [cmd, payload] of restricted) {
      const res = await rpc(env, { Authorization: bearerHeader }, cmd, payload);
      expect(res.status).toBe(403);
      expect(res.json.ok).toBe(false);
      expect(res.json.error?.code).toBe('FORBIDDEN');
    }
  });
});
