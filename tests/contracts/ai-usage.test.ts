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
 AI_USAGE_SPEND_ALERTS_ID,
 AI_USAGE_WEEKLY_KIND,
 DEFAULT_AI_CURRENCY,
 DEFAULT_INR_PER_USD,
 MAX_DAILY_BUCKETS,
 MAX_MONTHLY_BUCKETS,
 MAX_SPEND_ALERTS,
 MAX_WEEKLY_BUCKETS,
 assertWithinWeeklySpendCap,
 buildAiUsageSummary,
 detectCrossedSpendMilestones,
 dismissSpendAlerts,
 estimateAiUsageCostUsd,
 formatCurrencyAmount,
 getDefaultAiUsageBudget,
 getLocalWeekInfo,
 getLocalWeekKey,
 getModelContextWindow,
 getModelPricingUsdPerMillion,
 getNextSpendMilestoneUsd,
 reconcileWeeklySpendCap,
 recordAiUsageEvent,
 reserveWeeklySpendCap,
 resetWeeklySpend,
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
   store.list(AI_USAGE_WEEKLY_KIND),
   store.get(AI_USAGE_META_KIND, AI_USAGE_LAST_TURN_ID),
   store.get(AI_USAGE_META_KIND, AI_USAGE_SPEND_ALERTS_ID)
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

describe('weekly paid API spending cap, currency (INR/USD), milestones, and alerts', () => {
 it('provides conservative pricing across all supported providers and charges $0 on free tier', () => {
  const providers: Array<[string, string]> = [
   ['gemini', 'gemini-3.8-flash'],
   ['gemini', 'gemini-3.5-flash-lite'],
   ['gemini', 'gemini-4-hydrogen'],
   ['openai', 'gpt-6.2-sol'],
   ['openai', 'o3-mini'],
   ['anthropic', 'claude-sonnet-5-5'],
   ['anthropic', 'claude-haiku-5-5'],
   ['anthropic', 'claude-opus-5-5'],
   ['groq', 'openai/gpt-oss-120b'],
   ['groq', 'openai/gpt-oss-20b'],
   ['openrouter', 'google/gemini-3.8-flash'],
   ['openrouter', 'anthropic/claude-sonnet-5-5'],
   ['openrouter', 'mystery/routed-model'],
   ['deepseek', 'deepseek-chat'],
   ['deepseek', 'deepseek-reasoner'],
   ['mistral', 'mistral-small-latest'],
   ['mistral', 'mistral-large-latest'],
   ['xai', 'grok-3-mini'],
   ['xai', 'grok-3'],
   ['together', 'meta-llama/Llama-3.3-70B-Instruct-Turbo'],
   ['fireworks', 'accounts/fireworks/models/llama-v3p3-70b-instruct'],
   ['custom', 'private-vllm-endpoint']
  ];

  for (const [provider, model] of providers) {
   const pricing = getModelPricingUsdPerMillion(provider, model);
   expect(pricing.input).toBeGreaterThan(0);
   expect(pricing.output).toBeGreaterThan(0);

   // Free tier ALWAYS computes $0 spend regardless of tokens.
   expect(
    estimateAiUsageCostUsd(provider, model, 'free', {
     promptTokens: 500_000,
     completionTokens: 200_000,
     thoughtsTokens: 100_000,
     totalTokens: 800_000
    })
   ).toBe(0);

   // Paid tier computes strictly positive USD spend.
   expect(
    estimateAiUsageCostUsd(provider, model, 'byok_payg', {
     promptTokens: 100_000,
     completionTokens: 50_000,
     thoughtsTokens: 10_000,
     totalTokens: 160_000
    })
   ).toBeGreaterThan(0);
  }

  // Exact math spot-check for Gemini 3.8 Flash (input $0.30/1M, output $2.50/1M, thoughts $2.50/1M).
  expect(
   estimateAiUsageCostUsd('gemini', 'gemini-3.8-flash', 'byok_payg', {
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    thoughtsTokens: 1_000_000,
    totalTokens: 3_000_000
   })
  ).toBe(5.3);
 });

 it('validates INR min 100, USD min 1, FX bounds (10..500), max 10_000_000, and rejects negative/zero caps', async () => {
  const clock = makeClock('2026-12-23T12:00:00.000Z');
  const store = await createStore(clock);

  // Defaults in summary when untouched
  const initialSummary = buildAiUsageSummary(store, clock, {
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   tier: 'byok_payg',
   timeZone: 'Asia/Kolkata'
  });
  expect(initialSummary.currency).toBe(DEFAULT_AI_CURRENCY);
  expect(initialSummary.inrPerUsd).toBe(DEFAULT_INR_PER_USD);
  expect(initialSummary.weeklyCapEnabled).toBe(false);
  expect(initialSummary.weeklyCapAmount).toBeNull();
  expect(initialSummary.weeklyCapUsd).toBeNull();
  expect(initialSummary.weeklyRemainingUsd).toBeNull();
  expect(initialSummary.weeklyCapReached).toBe(false);
  expect(initialSummary.nextMilestoneUsd).toBe(1);

  // Valid INR cap at exact minimum (100)
  const inrSaved = saveAiUsageBudget(
   store,
   { currency: 'INR', inrPerUsd: 85, weeklySpendCapEnabled: true, weeklySpendCapAmount: 100 },
   'byok_payg',
   'gemini'
  );
  expect(inrSaved.currency).toBe('INR');
  expect(inrSaved.inrPerUsd).toBe(85);
  expect(inrSaved.weeklySpendCapEnabled).toBe(true);
  expect(inrSaved.weeklySpendCapAmount).toBe(100);

  // Valid USD cap at exact minimum (1)
  const usdSaved = saveAiUsageBudget(
   store,
   { currency: 'USD', inrPerUsd: 90, weeklySpendCapEnabled: true, weeklySpendCapAmount: 1 },
   'byok_payg',
   'openai'
  );
  expect(usdSaved.currency).toBe('USD');
  expect(usdSaved.weeklySpendCapAmount).toBe(1);

  // Invalid inputs MUST throw AppError('INVALID_INPUT')
  const invalidPayloads: Record<string, unknown>[] = [
   { currency: 'EUR', weeklySpendCapEnabled: false },
   { currency: 'INR', inrPerUsd: 9, weeklySpendCapEnabled: false },
   { currency: 'INR', inrPerUsd: 501, weeklySpendCapEnabled: false },
   { currency: 'INR', inrPerUsd: Number.NaN, weeklySpendCapEnabled: false },
   { currency: 'INR', weeklySpendCapEnabled: true, weeklySpendCapAmount: 99 },
   { currency: 'INR', weeklySpendCapEnabled: true, weeklySpendCapAmount: 99.99 },
   { currency: 'INR', weeklySpendCapEnabled: true, weeklySpendCapAmount: 0 },
   { currency: 'INR', weeklySpendCapEnabled: true, weeklySpendCapAmount: -100 },
   { currency: 'INR', weeklySpendCapEnabled: true, weeklySpendCapAmount: null },
   { currency: 'INR', weeklySpendCapEnabled: false, weeklySpendCapAmount: -5 },
   { currency: 'INR', weeklySpendCapEnabled: false, weeklySpendCapAmount: 0 },
   { currency: 'USD', weeklySpendCapEnabled: true, weeklySpendCapAmount: 0.99 },
   { currency: 'USD', weeklySpendCapEnabled: true, weeklySpendCapAmount: 0 },
   { currency: 'USD', weeklySpendCapEnabled: true, weeklySpendCapAmount: -1 },
   { currency: 'USD', weeklySpendCapEnabled: true, weeklySpendCapAmount: 10_000_001 },
   { currency: 'USD', weeklySpendCapEnabled: 'yes' }
  ];

  for (const payload of invalidPayloads) {
   let caught: unknown;
   try {
    saveAiUsageBudget(store, payload, 'byok_payg', 'gemini');
   } catch (err) {
    caught = err;
   }
   expect(caught).toBeInstanceOf(AppError);
   expect((caught as AppError).code).toBe('INVALID_INPUT');
  }
 });

 it('computes $1/$2/$5/$10/$20/$50/$100/$200/$300+ milestones cleanly for both capped and uncapped paid usage', async () => {
  expect(getNextSpendMilestoneUsd(0, [])).toBe(1);
  expect(getNextSpendMilestoneUsd(0.99, [])).toBe(1);
  expect(getNextSpendMilestoneUsd(1, [1])).toBe(2);
  expect(getNextSpendMilestoneUsd(2, [1, 2])).toBe(5);
  expect(getNextSpendMilestoneUsd(5, [1, 2, 5])).toBe(10);
  expect(getNextSpendMilestoneUsd(10, [1, 2, 5, 10])).toBe(20);
  expect(getNextSpendMilestoneUsd(20, [1, 2, 5, 10, 20])).toBe(50);
  expect(getNextSpendMilestoneUsd(50, [1, 2, 5, 10, 20, 50])).toBe(100);
  expect(getNextSpendMilestoneUsd(100, [1, 2, 5, 10, 20, 50, 100])).toBe(200);
  expect(getNextSpendMilestoneUsd(200, [1, 2, 5, 10, 20, 50, 100, 200])).toBe(300);
  expect(getNextSpendMilestoneUsd(350, [1, 2, 5, 10, 20, 50, 100, 200, 300])).toBe(400);

  expect(detectCrossedSpendMilestones(0, 0.5, [])).toEqual([]);
  expect(detectCrossedSpendMilestones(0.5, 1.0, [])).toEqual([1]);
  expect(detectCrossedSpendMilestones(1.0, 2.5, [1])).toEqual([2]);
  expect(detectCrossedSpendMilestones(2.5, 55, [1, 2])).toEqual([5, 10, 20, 50]);
  expect(detectCrossedSpendMilestones(55, 310, [1, 2, 5, 10, 20, 50])).toEqual([100, 200, 300]);
  // Never duplicates already-notified milestones
  expect(detectCrossedSpendMilestones(95, 105, [1, 2, 5, 10, 20, 50, 100])).toEqual([]);

  // End-to-end uncapped paid usage triggers all milestones and bounds stored alerts to MAX_SPEND_ALERTS (20).
  const clock = makeClock('2026-12-23T12:00:00.000Z');
  const store = await createStore(clock);

  // Anthropic Opus ($15/1M input, $75/1M output): 1M input + 0 output = $15 per event
  // Step 1: $0 -> $1.50 (100k input) => crosses [$1]
  const r1 = recordAiUsageEvent(store, clock, {
   provider: 'anthropic',
   model: 'claude-opus-5-5',
   tier: 'byok_payg',
   usage: { promptTokens: 100_000, completionTokens: 0, totalTokens: 100_000 },
   timeZone: 'Asia/Kolkata'
  });
  expect(r1.estimatedCostUsd).toBe(1.5);
  expect(r1.crossedMilestonesUsd).toEqual([1]);
  expect(r1.weeklyCapReached).toBe(false);

  // Step 2: $1.50 -> $3.00 => crosses [$2]
  const r2 = recordAiUsageEvent(store, clock, {
   provider: 'anthropic',
   model: 'claude-opus-5-5',
   tier: 'byok_payg',
   usage: { promptTokens: 100_000, completionTokens: 0, totalTokens: 100_000 },
   timeZone: 'Asia/Kolkata'
  });
  expect(r2.crossedMilestonesUsd).toEqual([2]);

  // Step 3: jump to $303.00 (+$300 via 4M output tokens at $75/1M) => crosses [5, 10, 20, 50, 100, 200, 300]
  const r3 = recordAiUsageEvent(store, clock, {
   provider: 'anthropic',
   model: 'claude-opus-5-5',
   tier: 'byok_payg',
   usage: { promptTokens: 0, completionTokens: 4_000_000, totalTokens: 4_000_000 },
   timeZone: 'Asia/Kolkata'
  });
  expect(r3.crossedMilestonesUsd).toEqual([5, 10, 20, 50, 100, 200, 300]);

  const summary = buildAiUsageSummary(store, clock, {
   provider: 'anthropic',
   model: 'claude-opus-5-5',
   tier: 'byok_payg',
   timeZone: 'Asia/Kolkata'
  });
  expect(summary.weeklyCapEnabled).toBe(false);
  expect(summary.weeklySpendUsd).toBe(303);
  expect(summary.notifiedMilestonesUsd).toEqual([1, 2, 5, 10, 20, 50, 100, 200, 300]);
  expect(summary.nextMilestoneUsd).toBe(400);
  expect(summary.activeSpendAlerts).toHaveLength(9);

  // Trigger 15 more $100 milestones to verify MAX_SPEND_ALERTS = 20 cap.
  for (let i = 0; i < 15; i++) {
   recordAiUsageEvent(store, clock, {
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    tier: 'byok_payg',
    usage: { promptTokens: 0, completionTokens: 2_000_000, totalTokens: 2_000_000 },
    timeZone: 'Asia/Kolkata'
   });
  }
  const storedAlerts = store.get<{ alerts: unknown[] }>(AI_USAGE_META_KIND, AI_USAGE_SPEND_ALERTS_ID)?.data.alerts ?? [];
  expect(storedAlerts).toHaveLength(MAX_SPEND_ALERTS);
 });

 it('enforces hard-stop AI_SPEND_CAP_REACHED on paid calls, never blocks free tier, and supports dismissSpendAlerts & resetWeeklySpend', async () => {
  const clock = makeClock('2026-12-23T12:00:00.000Z');
  const store = await createStore(clock);

  // Set weekly cap to ₹170 at ₹85/$ => exactly $2.00 cap
  saveAiUsageBudget(
   store,
   { currency: 'INR', inrPerUsd: 85, weeklySpendCapEnabled: true, weeklySpendCapAmount: 170 },
   'byok_payg',
   'openai'
  );

  // Under cap ($0 < $2): allowed
  expect(() =>
   assertWithinWeeklySpendCap(store, clock, {
    tier: 'byok_payg',
    provider: 'openai',
    timeZone: 'Asia/Kolkata'
   })
  ).not.toThrow();

  // Spend $1.25 (500k input on gpt-6.2-sol at $2.50/1M) => crosses $1, not capped yet
  const turn1 = recordAiUsageEvent(store, clock, {
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   usage: { promptTokens: 500_000, completionTokens: 0, totalTokens: 500_000 },
   timeZone: 'Asia/Kolkata'
  });
  expect(turn1.estimatedCostUsd).toBe(1.25);
  expect(turn1.crossedMilestonesUsd).toEqual([1]);
  expect(turn1.weeklyCapReached).toBe(false);

  expect(() =>
   assertWithinWeeklySpendCap(store, clock, {
    tier: 'byok_payg',
    provider: 'openai',
    timeZone: 'Asia/Kolkata'
   })
  ).not.toThrow();

  // Spend another $1.00 (100k output at $10/1M) => total $2.25 >= $2.00 cap!
  const turn2 = recordAiUsageEvent(store, clock, {
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   usage: { promptTokens: 0, completionTokens: 100_000, totalTokens: 100_000 },
   timeZone: 'Asia/Kolkata'
  });
  expect(turn2.weeklySpendUsd).toBe(2.25);
  expect(turn2.crossedMilestonesUsd).toEqual([2]);
  expect(turn2.weeklyCapReached).toBe(true);

  // Paid call is now hard-stopped with AI_SPEND_CAP_REACHED
  let capErr: unknown;
  try {
   assertWithinWeeklySpendCap(store, clock, {
    tier: 'byok_payg',
    provider: 'openai',
    timeZone: 'Asia/Kolkata'
   });
  } catch (err) {
   capErr = err;
  }
  expect(capErr).toBeInstanceOf(AppError);
  expect((capErr as AppError).code).toBe('AI_SPEND_CAP_REACHED');

  // Free tier is NEVER blocked by paid spending cap
  expect(() =>
   assertWithinWeeklySpendCap(store, clock, {
    tier: 'free',
    provider: 'gemini',
    timeZone: 'Asia/Kolkata'
   })
  ).not.toThrow();

  // Summary reflects cap reached and 2 active alerts ($1, $2)
  const cappedSummary = buildAiUsageSummary(store, clock, {
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   timeZone: 'Asia/Kolkata'
  });
  expect(cappedSummary.weeklyCapAmount).toBe(170);
  expect(cappedSummary.weeklyCapUsd).toBe(2);
  expect(cappedSummary.weeklyRemainingUsd).toBe(0);
  expect(cappedSummary.weeklySpendPct).toBe(100);
  expect(cappedSummary.weeklyCapReached).toBe(true);
  expect(cappedSummary.activeSpendAlerts).toHaveLength(2);

  // Dismiss single alert by ID
  const firstAlertId = cappedSummary.activeSpendAlerts[0].id;
  expect(dismissSpendAlerts(store, firstAlertId)).toBe(1);
  const afterSingleDismiss = buildAiUsageSummary(store, clock, {
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   timeZone: 'Asia/Kolkata'
  });
  expect(afterSingleDismiss.activeSpendAlerts).toHaveLength(1);
  expect(afterSingleDismiss.activeSpendAlerts[0].milestoneUsd).toBe(2);

  // Dismiss all remaining alerts
  expect(dismissSpendAlerts(store)).toBe(1);
  expect(
   buildAiUsageSummary(store, clock, {
    provider: 'openai',
    model: 'gpt-6.2-sol',
    tier: 'byok_payg',
    timeZone: 'Asia/Kolkata'
   }).activeSpendAlerts
  ).toHaveLength(0);

  // Manual reset ("Mark week cleared / Reset to $0") unblocks paid calls and clears milestones
  const resetRes = resetWeeklySpend(store, clock, 'Asia/Kolkata');
  expect(resetRes.weeklySpendUsd).toBe(0);
  expect(resetRes.clearedAt).toBe('2026-12-23T12:00:00.000Z');

  expect(() =>
   assertWithinWeeklySpendCap(store, clock, {
    tier: 'byok_payg',
    provider: 'openai',
    timeZone: 'Asia/Kolkata'
   })
  ).not.toThrow();

  const afterReset = buildAiUsageSummary(store, clock, {
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   timeZone: 'Asia/Kolkata'
  });
  expect(afterReset.weeklySpendUsd).toBe(0);
  expect(afterReset.weeklyCapReached).toBe(false);
  expect(afterReset.weeklyRemainingUsd).toBe(2);
  expect(afterReset.notifiedMilestonesUsd).toEqual([]);
  expect(afterReset.nextMilestoneUsd).toBe(1);
  expect(afterReset.activeSpendAlerts).toHaveLength(0);
 });

 it('rolls over cleanly at Monday 00:00 in user IANA timeZone and prunes weekly buckets past 16 weeks', async () => {
  // Sunday 2026-12-20 23:59 IST = 2026-12-20T18:29:00Z -> ISO week 2026-W51
  // Monday 2026-12-21 00:00 IST = 2026-12-20T18:30:00Z -> ISO week 2026-W52
  const sunNightIst = makeClock('2026-12-20T18:29:00.000Z');
  const monMidnightIst = makeClock('2026-12-20T18:30:00.000Z');

  expect(getLocalWeekKey(sunNightIst.now(), 'Asia/Kolkata')).toBe('2026-W51');
  expect(getLocalWeekKey(monMidnightIst.now(), 'Asia/Kolkata')).toBe('2026-W52');

  const monInfo = getLocalWeekInfo(monMidnightIst.now(), 'Asia/Kolkata');
  expect(monInfo.weekStartIso).toBe('2026-12-20T18:30:00.000Z');
  expect(monInfo.weekResetLabel).toContain('Mon');
  expect(monInfo.weekResetLabel).toContain('00:00');
  expect(monInfo.weekResetLabel).toContain('Asia/Kolkata');

  const store = await createStore(sunNightIst);
  saveAiUsageBudget(
   store,
   { currency: 'USD', weeklySpendCapEnabled: true, weeklySpendCapAmount: 1 },
   'byok_payg',
   'openai'
  );

  // Hit cap on Sunday 23:59 IST
  recordAiUsageEvent(store, sunNightIst, {
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   usage: { promptTokens: 0, completionTokens: 150_000, totalTokens: 150_000 },
   timeZone: 'Asia/Kolkata'
  });
  expect(() =>
   assertWithinWeeklySpendCap(store, sunNightIst, {
    tier: 'byok_payg',
    provider: 'openai',
    timeZone: 'Asia/Kolkata'
   })
  ).toThrow(AppError);

  // 1 minute later (Monday 00:00 IST): automatic fresh week! Spend = $0, alerts = [], cap unblocked!
  expect(() =>
   assertWithinWeeklySpendCap(store, monMidnightIst, {
    tier: 'byok_payg',
    provider: 'openai',
    timeZone: 'Asia/Kolkata'
   })
  ).not.toThrow();

  const freshWeekSummary = buildAiUsageSummary(store, monMidnightIst, {
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   timeZone: 'Asia/Kolkata'
  });
  expect(freshWeekSummary.weekKey).toBe('2026-W52');
  expect(freshWeekSummary.weeklySpendUsd).toBe(0);
  expect(freshWeekSummary.weeklyCapReached).toBe(false);
  expect(freshWeekSummary.activeSpendAlerts).toHaveLength(0);

  // Prune weekly buckets beyond MAX_WEEKLY_BUCKETS (16)
  const startWeekMs = Date.parse('2026-01-05T12:00:00.000Z'); // Monday 2026-W02
  for (let w = 0; w < 22; w++) {
   const wClock = makeClock(new Date(startWeekMs + w * 7 * 86_400_000).toISOString());
   recordAiUsageEvent(store, wClock, {
    provider: 'openai',
    model: 'gpt-6.2-sol',
    tier: 'byok_payg',
    usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
    timeZone: 'UTC'
   });
  }
  expect(store.list(AI_USAGE_WEEKLY_KIND)).toHaveLength(MAX_WEEKLY_BUCKETS);
 });

 it('prices modern models (gpt-6.*, claude-fable-5-2, gemini-2.5/3.*), applies cached input discounts, and formats INR/USD', () => {
  expect(getModelPricingUsdPerMillion('openai', 'gpt-6.2-sol')).toMatchObject({
   input: 2.5,
   output: 10,
   cachedInput: 0.625
  });
  expect(getModelPricingUsdPerMillion('openai', 'gpt-6-mini')).toMatchObject({
   input: 0.4,
   output: 1.6,
   cachedInput: 0.1
  });
  expect(getModelPricingUsdPerMillion('openai', 'gpt-6-pro')).toMatchObject({
   input: 10,
   output: 40,
   cachedInput: 2.5
  });
  expect(getModelPricingUsdPerMillion('anthropic', 'claude-fable-5-2')).toMatchObject({
   input: 5,
   output: 25,
   cachedInput: 0.5
  });
  expect(getModelPricingUsdPerMillion('gemini', 'gemini-2.5-flash')).toMatchObject({
   input: 0.3,
   output: 2.5,
   cachedInput: 0.075
  });
  expect(getModelPricingUsdPerMillion('gemini', 'gemini-2.5-pro')).toMatchObject({
   input: 1.25,
   output: 10,
   cachedInput: 0.3125
  });

  // Cached input discount via cachedInputTokens (OpenAI/Anthropic style)
  // 1M prompt with 800k cached on claude-fable-5-2: 0.2M*$5 + 0.8M*$0.50 = $1.00 + $0.40 = $1.40
  expect(
   estimateAiUsageCostUsd('anthropic', 'claude-fable-5-2', 'byok_payg', {
    promptTokens: 1_000_000,
    completionTokens: 0,
    totalTokens: 1_000_000,
    cachedInputTokens: 800_000
   })
  ).toBe(1.4);

  // Cached input discount via cachedContentTokenCount (Gemini style)
  // 1M prompt with 1M cached on gemini-2.5-flash: 1M * $0.075 = $0.075
  expect(
   estimateAiUsageCostUsd('gemini', 'gemini-2.5-flash', 'byok_payg', {
    promptTokens: 1_000_000,
    completionTokens: 0,
    totalTokens: 1_000_000,
    cachedContentTokenCount: 1_000_000
   })
  ).toBe(0.075);

  // Clamps cached tokens > promptTokens safely to promptTokens (never negative!)
  expect(
   estimateAiUsageCostUsd('gemini', 'gemini-3.8-flash', 'byok_payg', {
    promptTokens: 100_000,
    completionTokens: 0,
    totalTokens: 100_000,
    cachedInputTokens: 500_000
   })
  ).toBe(0.0075);

  expect(formatCurrencyAmount(2.5, 'USD')).toBe('$2.50');
  expect(formatCurrencyAmount(2, 'INR', 85)).toBe('₹170.00');
  expect(formatCurrencyAmount(1, 'INR')).toBe(`₹${DEFAULT_INR_PER_USD.toFixed(2)}`);
  expect(formatCurrencyAmount(-5, 'USD')).toBe('$0.00');
 });

 it('reserves spend atomically pre-debit, expires stale holds, and reconciles cleanly across VERSION_CONFLICT retries and week rollovers', async () => {
  const db = new InMemoryD1Database();
  const schema = readFileSync(resolve('migrations/0001_init.sql'), 'utf8');
  await db.exec(schema);

  const sunClock = makeClock('2026-12-20T18:29:00.000Z'); // Sun 23:59 IST (2026-W51)
  const monClock = makeClock('2026-12-20T18:30:00.000Z'); // Mon 00:00 IST (2026-W52)

  const seedStore = await EdgeD1Store.load(db, 'tenant-res', sunClock);
  saveAiUsageBudget(
   seedStore,
   { currency: 'USD', weeklySpendCapEnabled: true, weeklySpendCapAmount: 2 },
   'byok_payg',
   'openai'
  );
  await seedStore.flush();

  // Free tier never blocked and reserves $0.
  const freeRes = reserveWeeklySpendCap(seedStore, sunClock, {
   tier: 'free',
   provider: 'gemini',
   model: 'gemini-3.8-flash',
   estimatedUsd: 100,
   timeZone: 'Asia/Kolkata'
  });
  expect(freeRes.reservedUsd).toBe(0);

  // Reserve $1.20 on a $2.00 cap.
  const r1 = reserveWeeklySpendCap(seedStore, sunClock, {
   tier: 'byok_payg',
   provider: 'openai',
   model: 'gpt-6.2-sol',
   estimatedUsd: 1.2,
   ttlMs: 60_000,
   timeZone: 'Asia/Kolkata'
  });
  expect(r1.reservedUsd).toBe(1.2);
  expect(r1.activeReservedUsd).toBe(1.2);
  expect(r1.weekKey).toBe('2026-W51');
  await seedStore.flush();

  // A second concurrent reservation for $1.00 MUST fail (1.20 + 1.00 > 2.00).
  expect(() =>
   reserveWeeklySpendCap(seedStore, sunClock, {
    tier: 'byok_payg',
    provider: 'openai',
    model: 'gpt-6.2-sol',
    estimatedUsd: 1.0,
    timeZone: 'Asia/Kolkata'
   })
  ).toThrow(AppError);

  // A smaller reservation for $0.80 succeeds (1.20 + 0.80 == 2.00).
  const r2 = reserveWeeklySpendCap(seedStore, sunClock, {
   tier: 'byok_payg',
   provider: 'openai',
   model: 'gpt-6.2-sol',
   estimatedUsd: 0.8,
   ttlMs: 60_000,
   timeZone: 'Asia/Kolkata'
  });
  expect(r2.activeReservedUsd).toBe(2);
  await seedStore.flush();

  // Now simulate two concurrent workers loading the same snapshot to reconcile r1 and r2.
  const workerA = await EdgeD1Store.load(db, 'tenant-res', sunClock);
  const workerB = await EdgeD1Store.load(db, 'tenant-res', sunClock);

  // Worker A reconciles r1 with actual spend $0.50 (lower than $1.20 reserved) and flushes first.
  const recA = reconcileWeeklySpendCap(workerA, sunClock, {
   reservationId: r1.reservationId,
   weekKey: r1.weekKey,
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   usage: { promptTokens: 200_000, completionTokens: 0, totalTokens: 200_000 }, // $0.50
   timeZone: 'Asia/Kolkata'
  });
  expect(recA.releasedReservationId).toBe(r1.reservationId);
  expect(recA.releasedUsd).toBe(1.2);
  expect(recA.estimatedCostUsd).toBe(0.5);
  expect(recA.weeklySpendUsd).toBe(0.5);
  expect(recA.activeReservedUsd).toBe(0.8);
  await workerA.flush();

  // Worker B reconciles r2 as releaseOnly (failed upstream call), hits VERSION_CONFLICT, reloads, and retries!
  reconcileWeeklySpendCap(workerB, sunClock, {
   reservationId: r2.reservationId,
   weekKey: r2.weekKey,
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   releaseOnly: true,
   timeZone: 'Asia/Kolkata'
  });
  await expect(workerB.flush()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

  await workerB.reload();
  const recBRetry = reconcileWeeklySpendCap(workerB, sunClock, {
   reservationId: r2.reservationId,
   weekKey: r2.weekKey,
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   releaseOnly: true,
   timeZone: 'Asia/Kolkata'
  });
  expect(recBRetry.releasedReservationId).toBe(r2.reservationId);
  expect(recBRetry.activeReservedUsd).toBe(0);
  expect(recBRetry.weeklySpendUsd).toBe(0.5); // Worker A's spend preserved!
  await workerB.flush();

  // Cross-week rollover: reserve on Sunday 23:59 IST, reconcile on Monday 00:00 IST.
  const crossWeekStore = await EdgeD1Store.load(db, 'tenant-res', sunClock);
  const crossRes = reserveWeeklySpendCap(crossWeekStore, sunClock, {
   tier: 'byok_payg',
   provider: 'openai',
   model: 'gpt-6.2-sol',
   estimatedUsd: 1.0,
   ttlMs: 120_000,
   timeZone: 'Asia/Kolkata'
  });
  await crossWeekStore.flush();

  const monStore = await EdgeD1Store.load(db, 'tenant-res', monClock);
  const crossRec = reconcileWeeklySpendCap(monStore, monClock, {
   reservationId: crossRes.reservationId,
   weekKey: crossRes.weekKey,
   provider: 'openai',
   model: 'gpt-6.2-sol',
   tier: 'byok_payg',
   usage: { promptTokens: 100_000, completionTokens: 0, totalTokens: 100_000 }, // $0.25
   timeZone: 'Asia/Kolkata'
  });
  expect(crossRec.weekKey).toBe('2026-W52');
  expect(crossRec.releasedReservationId).toBe(crossRes.reservationId);
  expect(crossRec.weeklySpendUsd).toBe(0.25);
  await monStore.flush();

  // Expired reservation is automatically reclaimed and does not block subsequent calls.
  const expStart = makeClock('2026-12-21T10:00:00.000Z');
  const expLater = makeClock('2026-12-21T10:02:00.000Z');
  const expStore = await EdgeD1Store.load(db, 'tenant-res', expStart);
  reserveWeeklySpendCap(expStore, expStart, {
   tier: 'byok_payg',
   provider: 'openai',
   model: 'gpt-6.2-sol',
   estimatedUsd: 1.75,
   ttlMs: 60_000,
   timeZone: 'Asia/Kolkata'
  });
  expect(() =>
   reserveWeeklySpendCap(expStore, expStart, {
    tier: 'byok_payg',
    provider: 'openai',
    model: 'gpt-6.2-sol',
    estimatedUsd: 0.5,
    timeZone: 'Asia/Kolkata'
   })
  ).toThrow(AppError);
  // After 2 minutes (> 60s TTL), hold expired so new reservation succeeds!
  const afterExpiry = reserveWeeklySpendCap(expStore, expLater, {
   tier: 'byok_payg',
   provider: 'openai',
   model: 'gpt-6.2-sol',
   estimatedUsd: 1.0,
   timeZone: 'Asia/Kolkata'
  });
  expect(afterExpiry.activeReservedUsd).toBe(1.0);
 });
});
