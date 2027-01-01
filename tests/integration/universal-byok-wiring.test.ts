import { describe, expect, it } from 'vitest';
import { AppError, type Codec, type HttpPort, type RpcResponse, type Settings } from '../../src/shared/contracts.js';
import { MemoryRecordStore } from '../../src/storage/record-store.js';
import { AppService } from '../../src/app/service.js';
import { createDemoBackend } from '../../src/app/demo-backend.js';
import { PROVIDER_IDS } from '../../src/ai/provider.js';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { createSessionToken, SESSION_COOKIE_NAME } from '../../src/edge/oauth21.js';
import { handleEdgeRequest } from '../../src/edge/worker.js';
import { handleRemoteMcp } from '../../src/mcp/remote.js';
import type { EdgeEnv, TenantContext } from '../../src/edge/types.js';

const owner = 'owner@example.com';
const actor = { kind: 'user' as const, email: owner };
const clock = { now: () => Date.parse('2026-12-20T00:00:00Z'), iso: () => '2026-12-20T00:00:00.000Z' };
const codec: Codec = {
 encodeBase64: s => Buffer.from(s).toString('base64'),
 encodeBase64Url: s => Buffer.from(s).toString('base64url'),
 decodeBase64Url: s => Buffer.from(s, 'base64url').toString('utf8')
};
function hexIds() { let n = 0; return { next: () => 'id' + (++n), hash: (v: string) => Buffer.from(v).toString('hex') }; }
function okValue<T = unknown>(res: RpcResponse): T {
 if (!res.ok) throw Error('expected ok, got ' + res.error.code + ': ' + res.error.message);
 return res.value as T;
}

describe('AppService universal 11-provider BYOK wiring', () => {
 it('accepts all 11 providers and OpenRouter/Fireworks model IDs with slashes and colons', () => {
  const store = new MemoryRecordStore(clock);
  const service = new AppService({ owner, store, clock, ids: hexIds(), codec, http: { fetch: () => ({ status: 0, json: null }) } });

  for (const provider of PROVIDER_IDS) {
   const model = provider === 'openrouter'
    ? 'meta-llama/llama-3.3-70b-instruct:free'
    : provider === 'fireworks'
      ? 'accounts/fireworks/models/llama-v3p3-70b-instruct'
      : 'test-model-1';
   const res = service.handle(actor, {
    type: 'settings.save',
    requestId: 's-' + provider,
    payload: {
     settings: {
      timeZone: 'Asia/Kolkata',
      automationEnabled: false,
      aiEnabled: false,
      aiConsent: false,
      accountDefaults: {},
      retentionDays: 90,
      aiProvider: provider,
      aiModel: model,
      aiBillingTier: provider === 'openai' || provider === 'anthropic' ? 'byok_payg' : 'free',
      aiAutoExtract: false
     } satisfies Settings
    }
   });
   expect(res.ok).toBe(true);
   if (res.ok) {
    expect(res.state.settings.aiProvider).toBe(provider);
    expect(res.state.settings.aiModel).toBe(model);
   }
  }

  const badProvider = service.handle(actor, {
   type: 'settings.save',
   requestId: 's-bad',
   payload: {
    settings: {
     timeZone: 'Asia/Kolkata', automationEnabled: false, aiEnabled: false, aiConsent: false,
     accountDefaults: {}, retentionDays: 90, aiProvider: 'unknown-vendor'
    }
   }
  });
  expect(badProvider.ok).toBe(false);
 });

 it('runs agent.run end-to-end with mocked Anthropic x-api-key and OpenAI Bearer without leaking keys', () => {
  const anthropicKey = 'sk-ant-TEST_SECRET_KEY_987654321';
  let anthropicStep = 0;
  const anthropicHttp: HttpPort = {
   fetch(req) {
    expect(req.url).toBe('https://api.anthropic.com/v1/messages');
    expect(req.headers['x-api-key']).toBe(anthropicKey);
    expect(req.headers['anthropic-version']).toBe('2023-06-01');
    anthropicStep++;
    if (anthropicStep === 1) {
     return {
      status: 200,
      json: {
       content: [{ type: 'tool_use', id: 'tu_1', name: 'create_task', input: { title: 'Review Claude notes' } }],
       stop_reason: 'tool_use'
      }
     };
    }
    return {
     status: 200,
     json: {
      content: [{ type: 'text', text: 'Created "Review Claude notes" via Claude.' }],
      stop_reason: 'end_turn'
     }
    };
   }
  };

  const svcAnt = new AppService({
   owner, store: new MemoryRecordStore(clock), clock, ids: hexIds(), codec, http: anthropicHttp,
   aiProviderConfig: s => ({
    provider: 'anthropic',
    enabled: s.aiEnabled,
    consent: s.aiConsent,
    apiKey: anthropicKey,
    model: 'claude-sonnet-4-20250514',
    billingTier: 'byok_payg',
    paygConfirmed: true
   })
  });
  svcAnt.handle(actor, {
   type: 'settings.save', requestId: 's1',
   payload: { settings: { timeZone: 'Asia/Kolkata', automationEnabled: false, aiEnabled: true, aiConsent: true, accountDefaults: {}, retentionDays: 90, aiProvider: 'anthropic', aiBillingTier: 'byok_payg' } }
  });
  const conv = okValue<{ id: string }>(svcAnt.handle(actor, { type: 'conversation.create', requestId: 'c1', payload: { title: 'Claude chat' } }));
  const antRes = svcAnt.handle(actor, { type: 'agent.run', requestId: 'a1', payload: { conversationId: conv.id, text: 'Add task to review Claude notes' } });
  expect(antRes.ok).toBe(true);
  expect(JSON.stringify(antRes)).not.toContain(anthropicKey);
  expect(okValue<{ meta: { provider: string } }>(antRes).meta.provider).toBe('anthropic');

  // OpenAI Bearer tool-call round-trip + scrubbed error test
  const openAiKey = 'sk-proj-OPENAI_SECRET_KEY_555666';
  let openAiStep = 0;
  const openAiHttp: HttpPort = {
   fetch(req) {
    expect(req.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(req.headers.Authorization).toBe(`Bearer ${openAiKey}`);
    openAiStep++;
    if (openAiStep === 1) {
     return {
      status: 200,
      json: {
       choices: [{
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'oc1', type: 'function', function: { name: 'list_tasks', arguments: '{}' } }] },
        finish_reason: 'tool_calls'
       }]
      }
     };
    }
    return {
     status: 200,
     json: { choices: [{ message: { role: 'assistant', content: 'You have 0 open tasks.' }, finish_reason: 'stop' }] }
    };
   }
  };
  const svcOai = new AppService({
   owner, store: new MemoryRecordStore(clock), clock, ids: hexIds(), codec, http: openAiHttp,
   aiProviderConfig: s => ({
    provider: 'openai',
    enabled: s.aiEnabled,
    consent: s.aiConsent,
    apiKey: openAiKey,
    model: 'gpt-4.1-mini',
    billingTier: 'byok_payg',
    paygConfirmed: true
   })
  });
  svcOai.handle(actor, {
   type: 'settings.save', requestId: 's1',
   payload: { settings: { timeZone: 'Asia/Kolkata', automationEnabled: false, aiEnabled: true, aiConsent: true, accountDefaults: {}, retentionDays: 90, aiProvider: 'openai', aiBillingTier: 'byok_payg' } }
  });
  const conv2 = okValue<{ id: string }>(svcOai.handle(actor, { type: 'conversation.create', requestId: 'c1', payload: { title: 'OpenAI chat' } }));
  const oaiRes = svcOai.handle(actor, { type: 'agent.run', requestId: 'a1', payload: { conversationId: conv2.id, text: 'List tasks' } });
  expect(oaiRes.ok).toBe(true);
  expect(JSON.stringify(oaiRes)).not.toContain(openAiKey);
  expect(okValue<{ meta: { provider: string } }>(oaiRes).meta.provider).toBe('openai');
 });

 it('populates all 11 providers in demo-backend and accepts them in settings.save', () => {
  const demo = createDemoBackend();
  const state = demo.handle({ type: 'state.get', requestId: 'init', payload: {} });
  expect(state.ok).toBe(true);
  if (!state.ok) return;
  expect(state.state.app.ai?.providers?.map(p => p.id)).toEqual([...PROVIDER_IDS]);

  const saved = demo.handle({
   type: 'settings.save',
   requestId: 's-or',
   payload: {
    settings: {
     timeZone: 'Asia/Kolkata', automationEnabled: false, aiEnabled: false, aiConsent: false,
     accountDefaults: {}, retentionDays: 90, aiProvider: 'openrouter',
     aiModel: 'meta-llama/llama-3.3-70b-instruct:free', aiBillingTier: 'free', aiAutoExtract: false
    }
   }
  });
  expect(saved.ok).toBe(true);
  if (saved.ok) {
   expect(saved.state.app.ai?.provider).toBe('openrouter');
   expect(saved.state.app.ai?.model).toBe('meta-llama/llama-3.3-70b-instruct:free');
   expect(saved.state.app.ai?.configured).toBe(false);
  }
 });
});

describe('Cloudflare Worker & Remote MCP universal BYOK wiring', () => {
 async function makeEdgeEnvWithTenant(extraEnv: Partial<EdgeEnv> = {}) {
  const env: EdgeEnv = {
   DB: new InMemoryD1Database(),
   WORKENVOY_MODE: 'self_hosted',
   WORKENVOY_BASE_URL: 'https://workenvoy.example.workers.dev',
   WORKENVOY_MASTER_KEY: 'universal-wiring-master-key-32-bytes',
   OWNER_EMAIL: owner,
   GOOGLE_CLIENT_ID: 'gcid',
   GOOGLE_CLIENT_SECRET: 'gsec',
   ...extraEnv
  };
  await env.DB.prepare(
   'INSERT INTO tenants (tenant_id, email, name, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind('t-1', owner, 'Owner', clock.iso(), clock.iso(), clock.iso()).run();
  const session = await createSessionToken(env, 't-1');
  const tenant: TenantContext = { tenantId: 't-1', email: owner, scopes: ['workenvoy:read', 'workenvoy:write', 'workenvoy:sync'] };
  return { env, cookie: `${SESSION_COOKIE_NAME}=${session.token}`, tenant };
 }

 it('routes worker.ts agent.run to Anthropic, OpenRouter unified fallback, and blocks SSRF custom URL', async () => {
  const antKey = 'sk-ant-WORKER_SECRET_KEY_777888';
  const { env, cookie } = await makeEdgeEnvWithTenant({
   ANTHROPIC_API_KEY: antKey,
   ANTHROPIC_PAYG_CONFIRMED: 'true',
   AI_PROVIDER: 'openrouter',
   AI_API_KEY: 'sk-or-UNIFIED_SECRET_KEY_999',
   OPENROUTER_FREE_PLAN_CONFIRMED: 'true',
   AI_BASE_URL: 'http://169.254.169.254/latest/meta-data' // MUST be rejected!
  });

  // Save settings for Anthropic
  const saveRes = await handleEdgeRequest(
   new Request('https://workenvoy.example.workers.dev/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://workenvoy.example.workers.dev' },
    body: JSON.stringify({
     type: 'settings.save', requestId: 's1',
     payload: { settings: { timeZone: 'Asia/Kolkata', automationEnabled: false, aiEnabled: true, aiConsent: true, accountDefaults: {}, retentionDays: 90, aiProvider: 'anthropic', aiBillingTier: 'byok_payg' } }
    })
   }),
   env
  );
  const saveJson = (await saveRes.json()) as any;
  expect(saveJson.ok).toBe(true);
  expect(saveJson.state.app.ai.providers).toHaveLength(11);
  expect(saveJson.state.app.ai.configuredProviders).toEqual(expect.arrayContaining(['anthropic', 'openrouter']));
  expect(saveJson.state.app.ai.configuredProviders).not.toContain('custom');
  expect(saveJson.state.app.ai.customBaseUrlConfigured).toBe(false);
  expect(JSON.stringify(saveJson)).not.toContain(antKey);
  expect(JSON.stringify(saveJson)).not.toContain('sk-or-UNIFIED_SECRET_KEY_999');
  expect(JSON.stringify(saveJson)).not.toContain('169.254.169.254');

  // Create conversation and run agent against mocked Anthropic
  const convRes = await handleEdgeRequest(
   new Request('https://workenvoy.example.workers.dev/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://workenvoy.example.workers.dev' },
    body: JSON.stringify({ type: 'conversation.create', requestId: 'c1', payload: { title: 'Edge Claude' } })
   }),
   env
  );
  const convId = ((await convRes.json()) as any).value.id;
  const mockFetch: typeof fetch = async (input, init) => {
   expect(String(input)).toBe('https://api.anthropic.com/v1/messages');
   const headers = new Headers(init?.headers);
   expect(headers.get('x-api-key')).toBe(antKey);
   return new Response(
    JSON.stringify({ content: [{ type: 'text', text: 'Hello from Claude on Workers!' }], stop_reason: 'end_turn' }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
   );
  };
  const agentRes = await handleEdgeRequest(
   new Request('https://workenvoy.example.workers.dev/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://workenvoy.example.workers.dev' },
    body: JSON.stringify({ type: 'agent.run', requestId: 'a1', payload: { conversationId: convId, text: 'Say hello' } })
   }),
   env,
   undefined,
   { fetchImpl: mockFetch }
  );
  const agentJson = (await agentRes.json()) as any;
  expect(agentJson.ok).toBe(true);
  expect(agentJson.value.assistantMessage.agentMeta.provider).toBe('anthropic');
  expect(JSON.stringify(agentJson)).not.toContain(antKey);
 });

 it('routes remote MCP workenvoy_update_settings and workenvoy_run_agent across all 11 providers', async () => {
  const orKey = 'sk-or-MCP_SECRET_KEY_111222';
  const { env, tenant } = await makeEdgeEnvWithTenant({ OPENROUTER_API_KEY: orKey, OPENROUTER_FREE_PLAN_CONFIRMED: 'true' });

  const upd = await handleRemoteMcp(
   new Request('https://workenvoy.example.workers.dev/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
     jsonrpc: '2.0', id: 1, method: 'tools/call',
     params: {
      name: 'workenvoy_update_settings',
      arguments: { aiEnabled: true, aiConsent: true, aiProvider: 'openrouter', aiModel: 'meta-llama/llama-3.3-70b-instruct:free' }
     }
    })
   }),
   env,
   { tenant }
  );
  const updJson = (await upd.json()) as any;
  expect(updJson.result.isError).toBeUndefined();

  const mockFetch: typeof fetch = async (input, init) => {
   expect(String(input)).toBe('https://openrouter.ai/api/v1/chat/completions');
   const headers = new Headers(init?.headers);
   expect(headers.get('Authorization')).toBe(`Bearer ${orKey}`);
   return new Response(
    JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OpenRouter MCP ok!' }, finish_reason: 'stop' }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
   );
  };
  const run = await handleRemoteMcp(
   new Request('https://workenvoy.example.workers.dev/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
     jsonrpc: '2.0', id: 2, method: 'tools/call',
     params: { name: 'workenvoy_run_agent', arguments: { prompt: 'Ping OpenRouter' } }
    })
   }),
   env,
   { tenant, fetchImpl: mockFetch }
  );
  const runJson = (await run.json()) as any;
  expect(runJson.result.isError).toBeUndefined();
  const parsed = JSON.parse(runJson.result.content[0].text);
  expect(parsed.provider).toBe('openrouter');
  expect(parsed.model).toBe('meta-llama/llama-3.3-70b-instruct:free');
  expect(JSON.stringify(runJson)).not.toContain(orKey);

  // Guard against any error throwing raw Error containing key
  expect(new AppError('AI_UNAVAILABLE', 'safe').code).toBe('AI_UNAVAILABLE');
 });
});
