import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AnthropicClient } from '../../src/ai/anthropic.js';
import { GeminiClient } from '../../src/ai/gemini.js';
import { GroqClient } from '../../src/ai/groq.js';
import { OpenAiCompatClient } from '../../src/ai/openai-compat.js';
import {
 extractAnthropicUsage,
 extractGeminiUsage,
 extractOpenAiUsage
} from '../../src/ai/provider.js';
import {
 AI_USAGE_BUDGET_ID,
 AI_USAGE_BUDGET_KIND,
 AI_USAGE_DAILY_KIND,
 AI_USAGE_LAST_TURN_ID,
 AI_USAGE_META_KIND,
 AI_USAGE_MONTHLY_KIND,
 AI_USAGE_NOTE,
 MAX_DAILY_BUCKETS,
 MAX_MONTHLY_BUCKETS,
 buildAiUsageSummary,
 getDefaultAiUsageBudget,
 getModelContextWindow,
 recordAiUsageEvent,
 saveAiUsageBudget
} from '../../src/edge/ai-usage.js';
import { EdgeD1Store } from '../../src/edge/d1-store.js';
import { callGeminiAsync, callUniversalAiSingleKeyAsync } from '../../src/edge/google-async.js';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { AppError, type Clock, type HttpPort, type HttpResponse } from '../../src/shared/contracts.js';

const fixtureKey = ['fixture', 'usage', 'key', '123'].join('-');

function makeClock(isoStr: string): Clock {
 const ms = Date.parse(isoStr);
 return {
  now: () => ms,
  iso: () => new Date(ms).toISOString()
 };
}

function mockHttp(response: HttpResponse): HttpPort {
 return {
  fetch: () => response
 };
}

async function createStore(clock: Clock): Promise<EdgeD1Store> {
 const db = new InMemoryD1Database();
 const sql = readFileSync(resolve('migrations/0001_init.sql'), 'utf8');
 await db.exec(sql);
 return EdgeD1Store.load(db, 'tenant-usage-1', clock);
}

describe('token usage extraction helpers', () => {
 it('extracts Gemini usageMetadata including optional thoughtsTokenCount and clamps bad values', () => {
  expect(
   extractGeminiUsage({
    usageMetadata: {
     promptTokenCount: 120,
     candidatesTokenCount: 45,
     thoughtsTokenCount: 30,
     totalTokenCount: 195
    }
   })
  ).toEqual({
   promptTokens: 120,
   completionTokens: 45,
   thoughtsTokens: 30,
   totalTokens: 195
  });

  // Computes total when totalTokenCount is absent and omits negative thoughtsTokenCount.
  expect(
   extractGeminiUsage({
    usageMetadata: {
     promptTokenCount: 100.9,
     candidatesTokenCount: 25.4,
     thoughtsTokenCount: -8
    }
   })
  ).toEqual({
   promptTokens: 100,
   completionTokens: 25,
   totalTokens: 125
  });

  // Missing totalTokenCount includes thoughts when thoughts is valid.
  expect(
   extractGeminiUsage({
    usageMetadata: {
     promptTokenCount: 50,
     candidatesTokenCount: 10,
     thoughtsTokenCount: 20
    }
   })
  ).toEqual({
   promptTokens: 50,
   completionTokens: 10,
   thoughtsTokens: 20,
   totalTokens: 80
  });

  // Preserves explicit zero usage.
  expect(
   extractGeminiUsage({
    usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 }
   })
  ).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });

  // Returns undefined when absent or entirely invalid/non-finite/negative.
  expect(extractGeminiUsage(null)).toBeUndefined();
  expect(extractGeminiUsage({})).toBeUndefined();
  expect(extractGeminiUsage({ usageMetadata: {} })).toBeUndefined();
  expect(
   extractGeminiUsage({
    usageMetadata: {
     promptTokenCount: -5,
     candidatesTokenCount: Number.NaN,
     totalTokenCount: Number.POSITIVE_INFINITY,
     thoughtsTokenCount: 'bad'
    }
   })
  ).toBeUndefined();
 });

 it('extracts Anthropic usage as input + output and rejects invalid fields', () => {
  expect(
   extractAnthropicUsage({ usage: { input_tokens: 210, output_tokens: 84 } })
  ).toEqual({
   promptTokens: 210,
   completionTokens: 84,
   totalTokens: 294
  });

  expect(
   extractAnthropicUsage({ usage: { input_tokens: -10, output_tokens: 15.8 } })
  ).toEqual({
   promptTokens: 0,
   completionTokens: 15,
   totalTokens: 15
  });

  expect(extractAnthropicUsage({})).toBeUndefined();
  expect(extractAnthropicUsage({ usage: { input_tokens: Number.NaN, output_tokens: -1 } })).toBeUndefined();
 });

 it('extracts OpenAI/Groq usage and falls back to prompt + completion when total is absent or zero', () => {
  expect(
   extractOpenAiUsage({ usage: { prompt_tokens: 300, completion_tokens: 90, total_tokens: 390 } })
  ).toEqual({
   promptTokens: 300,
   completionTokens: 90,
   totalTokens: 390
  });

  expect(
   extractOpenAiUsage({ usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 0 } })
  ).toEqual({
   promptTokens: 40,
   completionTokens: 12,
   totalTokens: 52
  });

  expect(extractOpenAiUsage({ usage: { prompt_tokens: Number.POSITIVE_INFINITY } })).toBeUndefined();
  expect(extractOpenAiUsage(undefined)).toBeUndefined();
 });
});

describe('provider adapters attach extracted usage on runTurn', () => {
 const baseCfg = {
  enabled: true,
  consent: true,
  apiKey: fixtureKey,
  freePlanConfirmed: true
 };

 it('attaches usage in GeminiClient, AnthropicClient, GroqClient, and OpenAiCompatClient', () => {
  const gemini = new GeminiClient(
   mockHttp({
    status: 200,
    json: {
     candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
     usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, thoughtsTokenCount: 3, totalTokenCount: 21 }
    }
   }),
   { ...baseCfg, model: 'gemini-3.8-flash' }
  );
  expect(gemini.runTurn([{ role: 'user', content: 'hi' }], []).usage).toEqual({
   promptTokens: 11,
   completionTokens: 7,
   thoughtsTokens: 3,
   totalTokens: 21
  });

  const geminiNoUsage = new GeminiClient(
   mockHttp({
    status: 200,
    json: { candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] }
   }),
   { ...baseCfg, model: 'gemini-3.8-flash' }
  );
  expect(geminiNoUsage.runTurn([{ role: 'user', content: 'hi' }], []).usage).toBeUndefined();

  const anthropic = new AnthropicClient(
   mockHttp({
    status: 200,
    json: {
     content: [{ type: 'text', text: 'ok' }],
     stop_reason: 'end_turn',
     usage: { input_tokens: 42, output_tokens: 18 }
    }
   }),
   { ...baseCfg, model: 'claude-sonnet-5-5' }
  );
  expect(anthropic.runTurn([{ role: 'user', content: 'hi' }], []).usage).toEqual({
   promptTokens: 42,
   completionTokens: 18,
   totalTokens: 60
  });

  const groq = new GroqClient(
   mockHttp({
    status: 200,
    json: {
     choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
     usage: { prompt_tokens: 55, completion_tokens: 15, total_tokens: 70 }
    }
   }),
   { ...baseCfg, model: 'openai/gpt-oss-120b' }
  );
  expect(groq.runTurn([{ role: 'user', content: 'hi' }], []).usage).toEqual({
   promptTokens: 55,
   completionTokens: 15,
   totalTokens: 70
  });

  const openai = new OpenAiCompatClient(
   mockHttp({
    status: 200,
    json: {
     choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
     usage: { prompt_tokens: 64, completion_tokens: 16, total_tokens: 80 }
    }
   }),
   { ...baseCfg, provider: 'openai', model: 'gpt-6.2-sol' }
  );
  expect(openai.runTurn([{ role: 'user', content: 'hi' }], []).usage).toEqual({
   promptTokens: 64,
   completionTokens: 16,
   totalTokens: 80
  });
 });

 it('attaches usage in edge google-async callGeminiAsync and callUniversalAiSingleKeyAsync', async () => {
  const geminiTurn = await callGeminiAsync({
   apiKey: fixtureKey,
   model: 'gemini-3.5-flash-lite',
   messages: [{ role: 'user', content: 'ping' }],
   fetchImpl: (async () =>
    new Response(
     JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'pong' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, thoughtsTokenCount: 4, totalTokenCount: 29 }
     }),
     { status: 200 }
    )) as typeof fetch
  });
  expect(geminiTurn.usage).toEqual({
   promptTokens: 20,
   completionTokens: 5,
   thoughtsTokens: 4,
   totalTokens: 29
  });

  const anthropicTurn = await callUniversalAiSingleKeyAsync({
   provider: 'anthropic',
   apiKey: fixtureKey,
   model: 'claude-haiku-5-5',
   messages: [{ role: 'user', content: 'ping' }],
   fetchImpl: (async () =>
    new Response(
     JSON.stringify({
      content: [{ type: 'text', text: 'pong' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 33, output_tokens: 9 }
     }),
     { status: 200 }
    )) as typeof fetch
  });
  expect(anthropicTurn.usage).toEqual({
   promptTokens: 33,
   completionTokens: 9,
   totalTokens: 42
  });

  const openAiTurn = await callUniversalAiSingleKeyAsync({
   provider: 'openrouter',
   apiKey: fixtureKey,
   model: 'openai/gpt-oss-120b:free',
   messages: [{ role: 'user', content: 'ping' }],
   fetchImpl: (async () =>
    new Response(
     JSON.stringify({
      choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 }
     }),
     { status: 200 }
    )) as typeof fetch
  });
  expect(openAiTurn.usage).toEqual({
   promptTokens: 80,
   completionTokens: 20,
   totalTokens: 100
  });
 });
});

describe('ai-usage ledger, budgets, pruning, and summary math', () => {
 it('returns sensible context window sizes and default budgets', () => {
  expect(getModelContextWindow('gemini', 'gemini-3.8-flash')).toBe(1_048_576);
  expect(getModelContextWindow('openrouter', 'google/gemini-3.8-flash')).toBe(1_048_576);
  expect(getModelContextWindow('anthropic', 'claude-sonnet-5-5')).toBe(200_000);
  expect(getModelContextWindow('openai', 'gpt-4.1')).toBe(1_047_576);
  expect(getModelContextWindow('openai', 'gpt-6.2-sol')).toBe(200_000);
  expect(getModelContextWindow('groq', 'openai/gpt-oss-120b')).toBe(131_072);
  expect(getModelContextWindow('custom', 'mystery-model')).toBe(128_000);

  expect(getDefaultAiUsageBudget('free', 'gemini')).toEqual({
   dailyRequestLimit: 1500,
   monthlyTokenLimit: 1_000_000
  });
  expect(getDefaultAiUsageBudget('free', 'groq')).toEqual({
   dailyRequestLimit: 1000,
   monthlyTokenLimit: 1_000_000
  });
  expect(getDefaultAiUsageBudget('free', 'openrouter')).toEqual({
   dailyRequestLimit: 200,
   monthlyTokenLimit: 500_000
  });
  expect(getDefaultAiUsageBudget('byok_payg', 'gemini')).toEqual({
   dailyRequestLimit: 5000,
   monthlyTokenLimit: 10_000_000
  });
 });

 it('aggregates daily and monthly buckets across providers, statuses, and day rollovers in D1', async () => {
  const day1 = makeClock('2026-12-20T10:00:00.000Z');
  const day2 = makeClock('2026-12-21T10:00:00.000Z');
  const nextMonth = makeClock('2027-01-02T10:00:00.000Z');
  const store = await createStore(day1);

  recordAiUsageEvent(store, day1, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'free',
   usage: { promptTokens: 1000, completionTokens: 200, thoughtsTokens: 50, totalTokens: 1250 },
   status: 'ok'
  });
  recordAiUsageEvent(store, day1, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'free',
   status: '429'
  });
  recordAiUsageEvent(store, day1, {
   provider: 'gemini',
   model: 'gemini-3.5-flash-lite',
   tier: 'free',
   status: '503'
  });
  recordAiUsageEvent(store, day1, {
   provider: 'anthropic',
   model: 'claude-sonnet-5-5',
   tier: 'byok_payg',
   usage: { promptTokens: 500, completionTokens: 100, totalTokens: 600 },
   status: 'ok'
  });

  // Day 2: new turn should reset today counters but keep monthly counters.
  // Passing unexpected sensitive fields at runtime must never persist them into D1.
  recordAiUsageEvent(
   store,
   day2,
   {
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    tier: 'free',
    usage: { promptTokens: 300, completionTokens: 100, totalTokens: 400 },
    status: 'ok',
    prompt: 'private-user-prompt-text',
    email: 'student@example.edu',
    apiKey: fixtureKey
   } as Parameters<typeof recordAiUsageEvent>[2]
  );

  await store.flush();

  const summary = buildAiUsageSummary(store, day2, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'free'
  });

  expect(summary.dateKey).toBe('2026-12-21');
  expect(summary.monthKey).toBe('2026-12');
  expect(summary.requestsToday).toBe(1);
  expect(summary.tokensToday).toBe(400);
  expect(summary.requestsMonth).toBe(5);
  expect(summary.tokensMonth).toBe(2250);
  expect(summary.lastPromptTokens).toBe(300);
  expect(summary.lastCompletionTokens).toBe(100);
  expect(summary.lastTurnTokens).toBe(400);
  expect(summary.contextWindowLimit).toBe(1_048_576);
  expect(summary.note).toBe(AI_USAGE_NOTE);

  const day1Summary = buildAiUsageSummary(store, day1, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'free'
  });
  const gemRow = day1Summary.providers.find(p => p.model === 'gemini-3.8-flash');
  expect(gemRow).toMatchObject({
   provider: 'gemini',
   tier: 'free',
   requestsToday: 2,
   tokensToday: 1250,
   requestsMonth: 3,
   tokensMonth: 1650,
   promptTokensMonth: 1300,
   completionTokensMonth: 300,
   thoughtsTokensMonth: 50,
   errors429Today: 1,
   errors503Today: 0
  });
  const liteRow = day1Summary.providers.find(p => p.model === 'gemini-3.5-flash-lite');
  expect(liteRow?.errors503Today).toBe(1);

  // Explicit lastTurnUsage overrides stored metadata for summary rendering.
  const overrideSummary = buildAiUsageSummary(store, day2, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'free',
   lastTurnUsage: { promptTokens: 500_000, completionTokens: 24_288, totalTokens: 524_288 }
  });
  expect(overrideSummary.contextPct).toBe(50);

  // Month rollover shows zero monthly totals cleanly.
  const rolledMonth = buildAiUsageSummary(store, nextMonth, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'free'
  });
  expect(rolledMonth.requestsMonth).toBe(0);
  expect(rolledMonth.tokensMonth).toBe(0);
  expect(rolledMonth.requestsToday).toBe(0);

  // Stored records contain only aggregate metadata — no prompts, emails, or secrets.
  const serialized = JSON.stringify([
   store.list(AI_USAGE_DAILY_KIND),
   store.list(AI_USAGE_MONTHLY_KIND),
   store.get(AI_USAGE_META_KIND, AI_USAGE_LAST_TURN_ID)
  ]);
  expect(serialized).not.toContain('private-user-prompt-text');
  expect(serialized).not.toContain('student@example.edu');
  expect(serialized).not.toContain('@');
  expect(serialized).not.toContain(fixtureKey);
 });

 it('prunes daily buckets past 45 entries and monthly buckets past 24 entries', async () => {
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const store = await createStore(makeClock('2026-01-01T00:00:00.000Z'));

  for (let i = 0; i < 55; i++) {
   const iso = new Date(start + i * 86_400_000).toISOString();
   recordAiUsageEvent(store, makeClock(iso), {
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    tier: 'free',
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
   });
  }
  const dailyIds = store.list(AI_USAGE_DAILY_KIND).map(r => r.id).sort();
  expect(dailyIds).toHaveLength(MAX_DAILY_BUCKETS);
  expect(dailyIds[0]).toBe('2026-01-11');
  expect(dailyIds[dailyIds.length - 1]).toBe('2026-02-24');

  for (let m = 0; m < 30; m++) {
   const d = new Date(Date.UTC(2024, m, 15));
   recordAiUsageEvent(store, makeClock(d.toISOString()), {
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    tier: 'free',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
   });
  }
  expect(store.list(AI_USAGE_MONTHLY_KIND)).toHaveLength(MAX_MONTHLY_BUCKETS);
 });

 it('folds excess distinct provider/model entries into other|other and keeps error events without wiping last_turn', async () => {
  const clock = makeClock('2026-12-23T12:00:00.000Z');
  const store = await createStore(clock);

  recordAiUsageEvent(store, clock, {
   provider: 'gemini',
   model: 'model-0',
   tier: 'free',
   usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 }
  });
  recordAiUsageEvent(store, clock, {
   provider: 'gemini',
   model: 'model-0',
   tier: 'free',
   status: '429'
  });
  expect(
   buildAiUsageSummary(store, clock, { provider: 'gemini', model: 'model-0', tier: 'free' }).lastTurnTokens
  ).toBe(120);

  for (let i = 1; i < 65; i++) {
   recordAiUsageEvent(store, clock, {
    provider: 'custom',
    model: `m-${i}`,
    tier: 'free',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
   });
  }
  const summary = buildAiUsageSummary(store, clock, {
   provider: 'gemini',
   model: 'model-0',
   tier: 'free'
  });
  expect(summary.providers.length).toBeLessThanOrEqual(61);
  expect(summary.providers.some(p => p.provider === 'other' && p.model === 'other')).toBe(true);
 });

 it('validates, persists, updates, and clears budget overrides in ai_usage_budget', async () => {
  const clock = makeClock('2026-12-23T12:00:00.000Z');
  const store = await createStore(clock);

  const saved = saveAiUsageBudget(
   store,
   { dailyRequestLimit: 200, monthlyTokenLimit: 50_000, contextWindowOverride: 64_000 },
   'free',
   'gemini'
  );
  expect(saved).toEqual({
   dailyRequestLimit: 200,
   monthlyTokenLimit: 50_000,
   contextWindowOverride: 64_000
  });
  expect(store.get(AI_USAGE_BUDGET_KIND, AI_USAGE_BUDGET_ID)?.version).toBe(1);

  // Clearing override with null.
  const clearedNull = saveAiUsageBudget(
   store,
   { dailyRequestLimit: 300, monthlyTokenLimit: 80_000, contextWindowOverride: null },
   'free',
   'gemini'
  );
  expect(clearedNull).toEqual({ dailyRequestLimit: 300, monthlyTokenLimit: 80_000 });
  expect('contextWindowOverride' in clearedNull).toBe(false);
  expect(store.get(AI_USAGE_BUDGET_KIND, AI_USAGE_BUDGET_ID)?.version).toBe(2);

  // Clearing override with empty string.
  saveAiUsageBudget(
   store,
   { dailyRequestLimit: 300, monthlyTokenLimit: 80_000, contextWindowOverride: 32_000 },
   'free',
   'gemini'
  );
  const clearedEmpty = saveAiUsageBudget(
   store,
   { dailyRequestLimit: 300, monthlyTokenLimit: 80_000, contextWindowOverride: '' },
   'free',
   'gemini'
  );
  expect('contextWindowOverride' in clearedEmpty).toBe(false);

  // Rejects invalid inputs cleanly.
  const badInputs: unknown[] = [
   null,
   'bad',
   [],
   { dailyRequestLimit: 0, monthlyTokenLimit: 10_000 },
   { dailyRequestLimit: -5, monthlyTokenLimit: 10_000 },
   { dailyRequestLimit: 10.5, monthlyTokenLimit: 10_000 },
   { dailyRequestLimit: Number.NaN, monthlyTokenLimit: 10_000 },
   { dailyRequestLimit: 2_000_000, monthlyTokenLimit: 10_000 },
   { dailyRequestLimit: 100, monthlyTokenLimit: 500 },
   { dailyRequestLimit: 100, monthlyTokenLimit: 2_000_000_000 },
   { dailyRequestLimit: 100, monthlyTokenLimit: 10_000, contextWindowOverride: 100 },
   { dailyRequestLimit: 100, monthlyTokenLimit: 10_000, contextWindowOverride: 99_999_999 },
   { dailyRequestLimit: 100, monthlyTokenLimit: 10_000, contextWindowOverride: '64000' }
  ];
  for (const bad of badInputs) {
   expect(() => saveAiUsageBudget(store, bad, 'free', 'gemini')).toThrow(AppError);
  }
 });

 it('clamps percentages cleanly to 0..100 and handles negative/non-finite usage inputs', async () => {
  const clock = makeClock('2026-12-23T12:00:00.000Z');
  const store = await createStore(clock);

  // Empty store -> all 0%.
  const empty = buildAiUsageSummary(store, clock, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'free'
  });
  expect(empty.dailyRequestPct).toBe(0);
  expect(empty.monthlyTokenPct).toBe(0);
  expect(empty.contextPct).toBe(0);

  saveAiUsageBudget(
   store,
   { dailyRequestLimit: 2, monthlyTokenLimit: 1_000, contextWindowOverride: 1_000 },
   'free',
   'gemini'
  );

  // Non-finite/negative usage safely clamped to 0.
  recordAiUsageEvent(store, clock, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'free',
   usage: { promptTokens: -50, completionTokens: Number.NaN, totalTokens: Number.POSITIVE_INFINITY }
  });
  const afterBad = buildAiUsageSummary(store, clock, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'free'
  });
  expect(afterBad.requestsToday).toBe(1);
  expect(afterBad.dailyRequestPct).toBe(50);
  expect(afterBad.tokensToday).toBe(0);
  expect(afterBad.monthlyTokenPct).toBe(0);
  expect(afterBad.contextPct).toBe(0);

  // Exceeding limits clamps to 100%.
  for (let i = 0; i < 3; i++) {
   recordAiUsageEvent(store, clock, {
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    tier: 'free',
    usage: { promptTokens: 800, completionTokens: 400, totalTokens: 1200 }
   });
  }
  const over = buildAiUsageSummary(store, clock, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'free'
  });
  expect(over.requestsToday).toBe(4);
  expect(over.dailyRequestPct).toBe(100);
  expect(over.tokensMonth).toBe(3600);
  expect(over.monthlyTokenPct).toBe(100);
  expect(over.contextPct).toBe(100);
  expect(over.contextWindowLimit).toBe(1_000);
 });
});
