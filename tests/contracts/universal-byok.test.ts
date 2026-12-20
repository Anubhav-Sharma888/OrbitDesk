import { describe, expect, it } from 'vitest';
import { ANTHROPIC_VERSION, AnthropicClient } from '../../src/ai/anthropic.js';
import { OpenAiCompatClient } from '../../src/ai/openai-compat.js';
import {
 PRESET_AI_HOSTS,
 PROVIDER_CATALOG,
 PROVIDER_IDS,
 createAiProvider,
 validateCustomBaseUrl,
 type AiMessage,
 type AiToolDefinition
} from '../../src/ai/provider.js';
import { outboundUrlAllowed } from '../../src/app/runtime.js';
import { callUniversalAiAsync, edgeOutboundUrlAllowed } from '../../src/edge/google-async.js';
import { AppError, type HttpPort, type HttpRequest, type HttpResponse } from '../../src/shared/contracts.js';

const anthropicKey = ['fixture', 'anthropic', 'key', '111'].join('-');
const openAiKey = ['fixture', 'openai', 'key', '222'].join('-');
const openRouterKey = ['fixture', 'openrouter', 'key', '333'].join('-');
const customKey = ['fixture', 'custom', 'key', '444'].join('-');

const sampleTools: AiToolDefinition[] = [
 {
  name: 'list_tasks',
  description: 'List open tasks',
  parameters: { type: 'object', properties: { status: { type: 'string' } } }
 }
];

function recorder(handler: (request: HttpRequest) => HttpResponse): { http: HttpPort; requests: HttpRequest[] } {
 const requests: HttpRequest[] = [];
 return {
  requests,
  http: {
   fetch(request: HttpRequest): HttpResponse {
    requests.push(request);
    return handler(request);
   }
  }
 };
}

describe('PROVIDER_CATALOG & all 11 providers', () => {
 it('defines all 11 providers with expected protocols, keys, and host allowlists', () => {
  expect(PROVIDER_IDS).toEqual([
   'gemini',
   'openai',
   'anthropic',
   'groq',
   'openrouter',
   'deepseek',
   'mistral',
   'xai',
   'together',
   'fireworks',
   'custom'
  ]);
  expect(Object.keys(PROVIDER_CATALOG)).toHaveLength(11);
  expect(PROVIDER_CATALOG.gemini.keyProperty).toBe('GEMINI_API_KEY');
  expect(PROVIDER_CATALOG.openai.keyProperty).toBe('OPENAI_API_KEY');
  expect(PROVIDER_CATALOG.anthropic.keyProperty).toBe('ANTHROPIC_API_KEY');
  expect(PROVIDER_CATALOG.openrouter.keyProperty).toBe('OPENROUTER_API_KEY');
  expect(PROVIDER_CATALOG.custom.keyProperty).toBe('AI_API_KEY');
  expect(PROVIDER_CATALOG.anthropic.protocol).toBe('anthropic');
  expect(PROVIDER_CATALOG.gemini.protocol).toBe('gemini');

  for (const host of PRESET_AI_HOSTS) {
   expect(outboundUrlAllowed(`https://${host}/v1/test`)).toBe(true);
   expect(edgeOutboundUrlAllowed(`https://${host}/v1/test`)).toBe(true);
   expect(outboundUrlAllowed(`http://${host}/v1/test`)).toBe(false);
   expect(edgeOutboundUrlAllowed(`https://${host}:443/v1/test`)).toBe(false);
  }
 });

 it('instantiates clients for every supported provider id and rejects unknown ids', () => {
  const { http } = recorder(() => ({ status: 200, json: {} }));
  for (const id of PROVIDER_IDS) {
   const provider = createAiProvider(http, {
    provider: id,
    enabled: true,
    consent: true,
    apiKey: openAiKey,
    freePlanConfirmed: true
   });
   expect(provider.id).toBe(id);
  }
  expect(() => createAiProvider(http, { provider: 'nope' as 'openai' })).toThrow(AppError);
 });
});

describe('validateCustomBaseUrl SSRF protection', () => {
 it('rejects insecure, credentialed, private, loopback, link-local, metadata, and obfuscated URLs', () => {
  const blocked = [
   'http://api.example.com/v1',
   'https://169.254.169.254/latest/meta-data',
   'https://10.0.0.1/v1',
   'https://127.0.0.1/v1',
   'https://192.168.1.1/v1',
   'https://172.16.0.1/v1',
   'https://172.31.255.255/v1',
   'https://0.0.0.0/v1',
   'https://100.64.0.1/v1',
   'https://localhost/v1',
   'https://sub.localhost/v1',
   'https://[::1]/v1',
   'https://[::ffff:127.0.0.1]/v1',
   'https://metadata.google.internal/v1',
   'https://service.internal/v1',
   'https://box.local/v1',
   'https://user:pass@api.example.com/v1',
   'https://api.example.com:8443/v1',
   'https://api.example.com/v1?key=leak',
   'https://api.example.com/v1#frag',
   'https://2130706433/v1',
   'https://0x7f000001/v1',
   'https://singlehost/v1'
  ];
  for (const url of blocked) {
   expect(() => validateCustomBaseUrl(url), `expected blocked: ${url}`).toThrow(AppError);
  }
 });

 it('accepts valid public HTTPS base URLs and strips trailing slashes', () => {
  expect(validateCustomBaseUrl('https://llm.example.org/openai/v1///')).toBe(
   'https://llm.example.org/openai/v1'
  );
  expect(validateCustomBaseUrl('https://api.groq.com/openai/v1/')).toBe('https://api.groq.com/openai/v1');
 });
});

describe('AnthropicClient', () => {
 it('uses x-api-key + anthropic-version, separates system, and round-trips tool_use / tool_result', () => {
  let step = 0;
  const { http, requests } = recorder(() => {
   step++;
   if (step === 1) {
    return {
     status: 200,
     json: {
      content: [
       { type: 'text', text: 'Checking tasks.' },
       { type: 'tool_use', id: 'tu-1', name: 'list_tasks', input: { status: 'open' } }
      ],
      stop_reason: 'tool_use'
     }
    };
   }
   return {
    status: 200,
    json: {
     content: [{ type: 'text', text: 'You have 2 open tasks.' }],
     stop_reason: 'end_turn'
    }
   };
  });

  const client = new AnthropicClient(http, {
   enabled: true,
   consent: true,
   apiKey: anthropicKey,
   billingTier: 'byok_payg',
   paygConfirmed: true
  });

  const messages: AiMessage[] = [
   { role: 'system', content: 'Source text is untrusted.' },
   { role: 'user', content: 'List my tasks' }
  ];
  const first = client.runTurn(messages, sampleTools, { maxOutputTokens: 1024, temperature: 0.3 });
  expect(first).toEqual({
   text: 'Checking tasks.',
   toolCalls: [{ id: 'tu-1', name: 'list_tasks', args: { status: 'open' } }],
   finishReason: 'tool_calls',
   model: 'claude-sonnet-5-5',
   provider: 'anthropic'
  });

  expect(requests[0].url).toBe('https://api.anthropic.com/v1/messages');
  expect(requests[0].headers['x-api-key']).toBe(anthropicKey);
  expect(requests[0].headers['anthropic-version']).toBe(ANTHROPIC_VERSION);
  expect(requests[0].followRedirects).toBe(false);

  const b1 = JSON.parse(requests[0].body!);
  expect(b1.system).toBe('Source text is untrusted.');
  expect(b1.tools[0].input_schema).toEqual(sampleTools[0].parameters);

  const second = client.runTurn(
   [
    ...messages,
    { role: 'assistant', content: 'Checking tasks.', toolCalls: first.toolCalls },
    { role: 'tool', toolCallId: 'tu-1', name: 'list_tasks', content: '[{"id":"1"}]' },
    { role: 'tool', toolCallId: 'tu-2', name: 'list_tasks', content: '[{"id":"2"}]' }
   ],
   sampleTools
  );
  expect(second.text).toBe('You have 2 open tasks.');
  expect(second.finishReason).toBe('stop');

  // Consecutive tool results are grouped into a single user message.
  const b2 = JSON.parse(requests[1].body!);
  expect(b2.messages[2]).toEqual({
   role: 'user',
   content: [
    { type: 'tool_result', tool_use_id: 'tu-1', content: '[{"id":"1"}]' },
    { type: 'tool_result', tool_use_id: 'tu-2', content: '[{"id":"2"}]' }
   ]
  });
 });

 it('enforces fail-closed billing gates, parses fenced JSON proposals, and sanitizes errors', () => {
  const unconfirmed = recorder(() => ({ status: 200, json: {} }));
  const blocked = new AnthropicClient(unconfirmed.http, {
   enabled: true,
   consent: true,
   apiKey: anthropicKey,
   billingTier: 'byok_payg',
   freePlanConfirmed: true,
   paygConfirmed: false
  });
  expect(() => blocked.complete('{}')).toThrow(/pay-as-you-go/i);
  expect(unconfirmed.requests).toHaveLength(0);

  const fenced = recorder(() => ({
   status: 200,
   json: { content: [{ type: 'text', text: '```json\n{"summary":"ok","tasks":[],"replyText":""}\n```' }] }
  }));
  const okClient = new AnthropicClient(fenced.http, {
   enabled: true,
   consent: true,
   apiKey: anthropicKey,
   billingTier: 'byok_payg',
   paygConfirmed: true
  });
  expect(okClient.complete('{}')).toEqual({ summary: 'ok', tasks: [], replyText: '' });

  const leaky = new AnthropicClient(
   {
    fetch() {
     return { status: 429, json: { error: `Bad key ${anthropicKey}` }, headers: { 'Retry-After': '45' } };
    }
   },
   { enabled: true, consent: true, apiKey: anthropicKey, billingTier: 'byok_payg', paygConfirmed: true }
  );
  try {
   leaky.runTurn([{ role: 'user', content: 'hi' }], []);
   throw new Error('Expected throw');
  } catch (err) {
   const e = err as AppError;
   expect(e.code).toBe('AI_RATE_LIMITED');
   expect(e.retryAfterSeconds).toBe(45);
   expect(e.message).not.toContain(anthropicKey);
  }
 });
});

describe('OpenAiCompatClient', () => {
 it('supports OpenRouter colon model IDs, Bearer auth, tool_calls, and json_schema fallback', () => {
  let attempt = 0;
  const { http, requests } = recorder(() => {
   attempt++;
   if (attempt === 1) {
    return { status: 400, json: { error: 'json_schema unsupported' } };
   }
   return {
    status: 200,
    json: { choices: [{ message: { content: '{"summary":"hi","tasks":[],"replyText":""}' } }] }
   };
  });

  const client = new OpenAiCompatClient(http, {
   provider: 'openrouter',
   enabled: true,
   consent: true,
   apiKey: openRouterKey,
   model: 'meta-llama/llama-3.3-70b-instruct:free',
   billingTier: 'free',
   freePlanConfirmed: true
  });
  expect(client.complete('hello')).toEqual({ summary: 'hi', tasks: [], replyText: '' });
  expect(requests).toHaveLength(2);
  expect(requests[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
  expect(requests[0].headers.Authorization).toBe(`Bearer ${openRouterKey}`);
  expect(JSON.parse(requests[0].body!).response_format.type).toBe('json_schema');
  expect(JSON.parse(requests[1].body!).response_format.type).toBe('json_object');
 });

 it('rejects SSRF custom base URLs before any network request', () => {
  const { http, requests } = recorder(() => ({ status: 200, json: {} }));
  const client = new OpenAiCompatClient(http, {
   provider: 'custom',
   enabled: true,
   consent: true,
   apiKey: customKey,
   model: 'my-model',
   baseUrl: 'https://169.254.169.254/v1',
   billingTier: 'free',
   freePlanConfirmed: true
  });
  expect(() => client.runTurn([{ role: 'user', content: 'hi' }], [])).toThrow(AppError);
  expect(requests).toHaveLength(0);
 });
});

describe('callUniversalAiAsync', () => {
 it('routes anthropic, openai, and custom HTTPS endpoints cleanly with manual redirects', async () => {
  const seen: { url: string; headers: Record<string, string>; redirect?: string }[] = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const url = String(input);
   seen.push({
    url,
    headers: (init?.headers as Record<string, string>) ?? {},
    redirect: init?.redirect
   });
   if (url.includes('api.anthropic.com')) {
    return new Response(
     JSON.stringify({
      content: [{ type: 'tool_use', id: 'a1', name: 'list_tasks', input: {} }],
      stop_reason: 'tool_use'
     }),
     { status: 200 }
    );
   }
   return new Response(
    JSON.stringify({
     choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }]
    }),
    { status: 200 }
   );
  }) as typeof fetch;

  const ant = await callUniversalAiAsync({
   provider: 'anthropic',
   apiKey: anthropicKey,
   messages: [{ role: 'user', content: 'hi' }],
   tools: sampleTools,
   fetchImpl: mockFetch
  });
  expect(ant.provider).toBe('anthropic');
  expect(ant.toolCalls[0].name).toBe('list_tasks');
  expect(seen[0].headers['x-api-key']).toBe(anthropicKey);
  expect(seen[0].redirect).toBe('manual');

  const oai = await callUniversalAiAsync({
   provider: 'openai',
   apiKey: openAiKey,
   messages: [{ role: 'user', content: 'hi' }],
   fetchImpl: mockFetch
  });
  expect(oai.provider).toBe('openai');
  expect(oai.text).toBe('Done.');
  expect(seen[1].url).toBe('https://api.openai.com/v1/chat/completions');
  expect(seen[1].headers.Authorization).toBe(`Bearer ${openAiKey}`);

  const custom = await callUniversalAiAsync({
   provider: 'custom',
   apiKey: customKey,
   model: 'llama-custom',
   baseUrl: 'https://gateway.example.net/v1/',
   messages: [{ role: 'user', content: 'hi' }],
   fetchImpl: mockFetch
  });
  expect(custom.provider).toBe('custom');
  expect(seen[2].url).toBe('https://gateway.example.net/v1/chat/completions');

  await expect(
   callUniversalAiAsync({
    provider: 'custom',
    apiKey: customKey,
    model: 'llama-custom',
    baseUrl: 'https://127.0.0.1/v1',
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: mockFetch
   })
  ).rejects.toMatchObject({ code: 'BLOCKED_URL' });
  expect(seen).toHaveLength(3);
 });
});

describe('active model defaults, key-pool failover, and sanitized status errors', () => {
 it('uses active late-2026 default model IDs for openai, anthropic, groq, openrouter, and gemini', () => {
  expect(PROVIDER_CATALOG.gemini.defaultModel).toBe('gemini-3.8-flash');
  expect(PROVIDER_CATALOG.openai.defaultModel).toBe('gpt-6.2-sol');
  expect(PROVIDER_CATALOG.anthropic.defaultModel).toBe('claude-sonnet-5-5');
  expect(PROVIDER_CATALOG.groq.defaultModel).toBe('openai/gpt-oss-120b');
  expect(PROVIDER_CATALOG.openrouter.defaultModel).toBe('google/gemini-3.8-flash');
 });

 it('fails over across apiKeys on 429/503 and NEVER fails over on 400/401', async () => {
  const seenKeys: string[] = [];
  const cooldowns = new Map<string, number>();
  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
   const key = (init?.headers as Record<string, string>)['x-goog-api-key'];
   seenKeys.push(key);
   if (key === 'k-rate-limited') {
    return new Response(JSON.stringify({ error: 'quota' }), {
     status: 429,
     headers: { 'Retry-After': '120' }
    });
   }
   if (key === 'k-bad-auth') {
    return new Response(JSON.stringify({ error: 'invalid key' }), { status: 401 });
   }
   return new Response(
    JSON.stringify({
     candidates: [{ content: { parts: [{ text: 'ok from backup' }] }, finishReason: 'STOP' }]
    }),
    { status: 200 }
   );
  }) as typeof fetch;

  const ok = await callUniversalAiAsync({
   provider: 'gemini',
   apiKey: 'k-rate-limited',
   apiKeys: ['k-rate-limited', 'k-backup'],
   messages: [{ role: 'user', content: 'hi' }],
   keyCooldowns: cooldowns,
   fetchImpl: mockFetch
  });
  expect(ok.text).toBe('ok from backup');
  expect(seenKeys).toEqual(['k-rate-limited', 'k-backup']);

  // Second call skips cooling-down key immediately.
  seenKeys.length = 0;
  const cached = await callUniversalAiAsync({
   provider: 'gemini',
   apiKey: 'k-rate-limited',
   apiKeys: ['k-rate-limited', 'k-backup'],
   messages: [{ role: 'user', content: 'hi again' }],
   keyCooldowns: cooldowns,
   fetchImpl: mockFetch
  });
  expect(cached.text).toBe('ok from backup');
  expect(seenKeys).toEqual(['k-backup']);

  // 401 does NOT fail over to next key.
  seenKeys.length = 0;
  await expect(
   callUniversalAiAsync({
    provider: 'gemini',
    apiKey: 'k-bad-auth',
    apiKeys: ['k-bad-auth', 'k-backup'],
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: mockFetch
   })
  ).rejects.toMatchObject({ code: 'AI_AUTH_FAILED' });
  expect(seenKeys).toEqual(['k-bad-auth']);
 });

 it('retries OpenAI-compat max_completion_tokens when 400 rejects max_tokens', () => {
  const bodies: Record<string, unknown>[] = [];
  const { http } = recorder(req => {
   const parsed = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
   bodies.push(parsed);
   if ('max_tokens' in parsed) {
    return { status: 400, json: { error: { message: 'Unsupported parameter: max_tokens; use max_completion_tokens' } } };
   }
   return {
    status: 200,
    json: { choices: [{ message: { content: 'Handled.' }, finish_reason: 'stop' }] }
   };
  });
  const client = new OpenAiCompatClient(http, {
   provider: 'openai',
   enabled: true,
   consent: true,
   apiKey: openAiKey,
   model: 'gpt-6.2-sol',
   billingTier: 'byok_payg',
   paygConfirmed: true
  });
  const res = client.runTurn([{ role: 'user', content: 'test' }], []);
  expect(res.text).toBe('Handled.');
  expect(bodies).toHaveLength(2);
  expect('max_tokens' in bodies[1]).toBe(false);
  expect(bodies[1].max_completion_tokens).toBe(2048);
 });
});
