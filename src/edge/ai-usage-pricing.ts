// AI model context windows, pricing tables, cost estimation, milestone detection, and currency formatting.
import type { AiBillingTier, AiCurrency, AiUsageBudget } from '../shared/contracts.js';

export const MAX_DAILY_REQUEST_LIMIT = 1_000_000;
export const MAX_MONTHLY_TOKEN_LIMIT = 1_000_000_000;
export const MIN_CONTEXT_WINDOW_OVERRIDE = 1_000;
export const MAX_CONTEXT_WINDOW_OVERRIDE = 10_000_000;
export const DEFAULT_AI_CURRENCY: AiCurrency = 'INR';
export const DEFAULT_INR_PER_USD = 85;
export const MIN_INR_PER_USD = 10;
export const MAX_INR_PER_USD = 500;
export const MIN_WEEKLY_CAP_INR = 100;
export const MIN_WEEKLY_CAP_USD = 1;
export const MAX_WEEKLY_CAP_AMOUNT = 10_000_000;
export const BASE_SPEND_MILESTONES_USD: readonly number[] = [1, 2, 5, 10, 20, 50, 100];
export const SPEND_MILESTONE_STEP_AFTER_100_USD = 100;

const EPSILON = 1e-9;

export type ExtendedAiUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  thoughtsTokens?: number;
  cachedInputTokens?: number;
  cachedContentTokenCount?: number;
};

export interface ModelPricingUsdPerMillion {
  input: number;
  output: number;
  thoughts?: number;
  cachedInput?: number;
}

export function normalizeTier(tier: unknown): AiBillingTier {
  return tier === 'byok_payg' ? 'byok_payg' : 'free';
}

export function normalizeCurrency(currency: unknown): AiCurrency {
  return currency === 'USD' ? 'USD' : DEFAULT_AI_CURRENCY;
}

export function safeNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

export function safeNonNegFloat(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

export function roundUsd(value: number): number {
  return Math.round(safeNonNegFloat(value) * 1_000_000) / 1_000_000;
}

export function roundMoney(value: number): number {
  return Math.round(safeNonNegFloat(value) * 100) / 100;
}

export function normalizeUsage(usage?: ExtendedAiUsage): {
  promptTokens: number;
  completionTokens: number;
  thoughtsTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
} {
 if (!usage || typeof usage !== 'object') {
  return {
   promptTokens: 0,
   completionTokens: 0,
   thoughtsTokens: 0,
   cachedInputTokens: 0,
   totalTokens: 0
  };
 }
 const promptTokens = safeNonNegInt(usage.promptTokens);
 const completionTokens = safeNonNegInt(usage.completionTokens);
 const thoughtsTokens = safeNonNegInt(usage.thoughtsTokens);
 const rawCached = safeNonNegInt(usage.cachedInputTokens ?? usage.cachedContentTokenCount);
 const cachedInputTokens = Math.min(rawCached, promptTokens);
 const rawTotal = safeNonNegInt(usage.totalTokens);
 const totalTokens = rawTotal > 0 ? rawTotal : promptTokens + completionTokens + thoughtsTokens;
 return { promptTokens, completionTokens, thoughtsTokens, cachedInputTokens, totalTokens };
}


export function getModelContextWindow(provider: string, model: string): number {
 const p = String(provider ?? '').trim().toLowerCase();
 const m = String(model ?? '').trim().toLowerCase();

 if (p === 'gemini' || m.startsWith('gemini-') || m.includes('/gemini-')) {
  return 1_048_576;
 }
 if (p === 'anthropic' || m.includes('claude')) {
  return 200_000;
 }
 if (m.includes('gpt-4.1')) {
  return 1_047_576;
 }
 if (
  m.includes('gpt-6') ||
  m.includes('gpt-5') ||
  m.startsWith('o1') ||
  m.startsWith('o3') ||
  m.startsWith('o4') ||
  m.includes('/o1') ||
  m.includes('/o3') ||
  m.includes('/o4')
 ) {
  return 200_000;
 }
 if (
  m.includes('gpt-oss-') ||
  m.includes('qwen3') ||
  m.includes('llama-3.3') ||
  m.includes('llama-v3p3') ||
  m.includes('grok-3')
 ) {
  return 131_072;
 }
 return 128_000;
}

export function getModelPricingUsdPerMillion(provider: string, model: string): ModelPricingUsdPerMillion {
 const p = String(provider ?? '').trim().toLowerCase();
 const m = String(model ?? '').trim().toLowerCase();

 // Open-weight GPT-OSS / Qwen / Llama hosted on Groq (check before generic OpenAI prefix).
 if (p === 'groq') {
  if (m.includes('gpt-oss-20b') || m.includes('8b')) {
   return { input: 0.10, output: 0.30, cachedInput: 0.05 };
  }
  if (m.includes('gpt-oss-120b') || m.includes('qwen') || m.includes('70b')) {
   return { input: 0.60, output: 0.80, cachedInput: 0.30 };
  }
  return { input: 0.59, output: 0.79, cachedInput: 0.30 };
 }

 // Google Gemini (direct or via OpenRouter) — covers gemini-2.5-*, gemini-3.*, and future families.
 if (p === 'gemini' || m.startsWith('gemini-') || m.includes('/gemini-')) {
  if (m.includes('flash-lite')) {
   return { input: 0.10, output: 0.40, thoughts: 0.40, cachedInput: 0.025 };
  }
  if (m.includes('flash')) {
   return { input: 0.30, output: 2.50, thoughts: 2.50, cachedInput: 0.075 };
  }
  if (m.includes('pro') || m.includes('hydrogen')) {
   return { input: 1.25, output: 10.00, thoughts: 10.00, cachedInput: 0.3125 };
  }
  return { input: 0.50, output: 3.00, thoughts: 3.00, cachedInput: 0.125 };
 }

 // Anthropic Claude (direct or via OpenRouter) — includes claude-fable-5-2.
 if (p === 'anthropic' || m.includes('claude')) {
  if (m.includes('fable-5-2') || m.includes('fable')) {
   return { input: 5.00, output: 25.00, cachedInput: 0.50 };
  }
  if (m.includes('haiku')) {
   return { input: 1.00, output: 5.00, cachedInput: 0.10 };
  }
  if (m.includes('opus')) {
   return { input: 15.00, output: 75.00, cachedInput: 1.50 };
  }
  return { input: 3.00, output: 15.00, cachedInput: 0.30 };
 }

 // DeepSeek (direct or via OpenRouter)
 if (p === 'deepseek' || m.includes('deepseek')) {
  if (m.includes('reasoner') || m.includes('-r1')) {
   return { input: 0.55, output: 2.19, thoughts: 2.19, cachedInput: 0.14 };
  }
  return { input: 0.27, output: 1.10, cachedInput: 0.07 };
 }

 // Mistral (direct or via OpenRouter)
 if (p === 'mistral' || m.includes('mistral') || m.includes('mixtral')) {
  if (m.includes('small') || m.includes('nemo') || m.includes('ministral')) {
   return { input: 0.20, output: 0.60, cachedInput: 0.05 };
  }
  if (m.includes('large')) {
   return { input: 2.00, output: 6.00, cachedInput: 0.50 };
  }
  return { input: 1.00, output: 3.00, cachedInput: 0.25 };
 }

 // xAI Grok (direct or via OpenRouter)
 if (p === 'xai' || m.includes('grok')) {
  if (m.includes('mini')) {
   return { input: 0.30, output: 0.50, thoughts: 0.50, cachedInput: 0.075 };
  }
  return { input: 3.00, output: 15.00, cachedInput: 0.75 };
 }

 // Together AI
 if (p === 'together') {
  if (m.includes('8b') || m.includes('small')) {
   return { input: 0.20, output: 0.20, cachedInput: 0.05 };
  }
  if (m.includes('405b') || m.includes('671b')) {
   return { input: 3.50, output: 3.50, cachedInput: 0.875 };
  }
  return { input: 0.90, output: 0.90, cachedInput: 0.225 };
 }

 // Fireworks AI
 if (p === 'fireworks') {
  if (m.includes('8b') || m.includes('small')) {
   return { input: 0.20, output: 0.20, cachedInput: 0.05 };
  }
  if (m.includes('405b') || m.includes('671b')) {
   return { input: 3.00, output: 3.00, cachedInput: 0.75 };
  }
  return { input: 0.90, output: 0.90, cachedInput: 0.225 };
 }

 // OpenAI (direct or via OpenRouter, excluding open-weight gpt-oss handled below)
 if (
  !m.includes('gpt-oss-') &&
  (p === 'openai' ||
   m.startsWith('gpt-') ||
   m.includes('/gpt-') ||
   /^(o1|o3|o4)/.test(m) ||
   /\/(o1|o3|o4)/.test(m))
 ) {
  if (m.includes('gpt-6')) {
   if (m.includes('mini') || m.includes('nano')) {
    return { input: 0.40, output: 1.60, cachedInput: 0.10 };
   }
   if (m.includes('pro')) {
    return { input: 10.00, output: 40.00, thoughts: 40.00, cachedInput: 2.50 };
   }
   return { input: 2.50, output: 10.00, cachedInput: 0.625 };
  }
  if (m.includes('nano') || m.includes('4o-mini') || m.includes('4.1-mini') || m.includes('5-mini')) {
   return { input: 0.25, output: 1.00, cachedInput: 0.0625 };
  }
  if (m.includes('o3-mini') || m.includes('o4-mini') || m.includes('o1-mini')) {
   return { input: 1.10, output: 4.40, thoughts: 4.40, cachedInput: 0.275 };
  }
  if (/^(o1|o3|o4)/.test(m) || /\/(o1|o3|o4)/.test(m)) {
   return { input: 10.00, output: 40.00, thoughts: 40.00, cachedInput: 2.50 };
  }
  return { input: 2.50, output: 10.00, cachedInput: 0.625 };
 }

 // OpenRouter fallback for open-weight or uncategorized routed models
 if (p === 'openrouter') {
  if (m.includes('gpt-oss-') || m.includes('llama') || m.includes('qwen')) {
   return { input: 0.60, output: 0.80, cachedInput: 0.15 };
  }
  return { input: 1.00, output: 3.00, cachedInput: 0.25 };
 }

 // Conservative fallback for unknown / custom paid models
 return { input: 2.00, output: 8.00, thoughts: 8.00, cachedInput: 0.50 };
}

export function estimateAiUsageCostUsd(
 provider: string,
 model: string,
 tier: AiBillingTier,
 usage?: ExtendedAiUsage
): number {
 if (normalizeTier(tier) === 'free') return 0;
 const normalized = normalizeUsage(usage);
 if (
  normalized.promptTokens === 0 &&
  normalized.completionTokens === 0 &&
  normalized.thoughtsTokens === 0 &&
  normalized.totalTokens === 0
 ) {
  return 0;
 }
 const pricing = getModelPricingUsdPerMillion(provider, model);
 if (
  normalized.promptTokens === 0 &&
  normalized.completionTokens === 0 &&
  normalized.thoughtsTokens === 0 &&
  normalized.totalTokens > 0
 ) {
  return roundUsd((normalized.totalTokens / 1_000_000) * pricing.output);
 }
 const uncachedPromptTokens = Math.max(0, normalized.promptTokens - normalized.cachedInputTokens);
 const cachedRate = pricing.cachedInput ?? pricing.input * 0.25;
 const inputCost =
  (uncachedPromptTokens / 1_000_000) * pricing.input +
  (normalized.cachedInputTokens / 1_000_000) * cachedRate;
 const outputCost = (normalized.completionTokens / 1_000_000) * pricing.output;
 const thoughtsRate = pricing.thoughts ?? pricing.output;
 const thoughtsCost = (normalized.thoughtsTokens / 1_000_000) * thoughtsRate;
 return roundUsd(inputCost + outputCost + thoughtsCost);
}

export function getNextSpendMilestoneUsd(
 currentSpendUsd: number,
 notifiedList: readonly number[] = []
): number {
 const spend = safeNonNegFloat(currentSpendUsd);
 const notified = new Set(
  notifiedList.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0)
 );

 for (const m of BASE_SPEND_MILESTONES_USD) {
  if (m > spend + EPSILON && !notified.has(m)) {
   return m;
  }
 }

 let candidate = Math.max(
  200,
  (Math.floor((spend + EPSILON) / SPEND_MILESTONE_STEP_AFTER_100_USD) + 1) * SPEND_MILESTONE_STEP_AFTER_100_USD
 );
 while (notified.has(candidate)) {
  candidate += SPEND_MILESTONE_STEP_AFTER_100_USD;
 }
 return candidate;
}

export function detectCrossedSpendMilestones(
 prevUsd: number,
 nextUsd: number,
 notifiedList: readonly number[] = []
): number[] {
 const prev = safeNonNegFloat(prevUsd);
 const next = safeNonNegFloat(nextUsd);
 if (next <= prev + EPSILON || next + EPSILON < 1) return [];

 const notified = new Set(
  notifiedList.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0)
 );
 const crossed: number[] = [];

 for (const m of BASE_SPEND_MILESTONES_USD) {
  if (m > next + EPSILON) break;
  if (prev + EPSILON < m && !notified.has(m)) {
   crossed.push(m);
  }
 }

 if (next + EPSILON >= 200) {
  const maxMilestone = Math.min(
   Math.floor((next + EPSILON) / SPEND_MILESTONE_STEP_AFTER_100_USD) * SPEND_MILESTONE_STEP_AFTER_100_USD,
   MAX_WEEKLY_CAP_AMOUNT
  );
  const startMilestone = Math.max(
   200,
   (Math.floor((prev + EPSILON) / SPEND_MILESTONE_STEP_AFTER_100_USD) + 1) * SPEND_MILESTONE_STEP_AFTER_100_USD
  );
  for (let m = startMilestone; m <= maxMilestone; m += SPEND_MILESTONE_STEP_AFTER_100_USD) {
   if (!notified.has(m)) {
    crossed.push(m);
   }
  }
 }

 return crossed;
}

export function getDefaultAiUsageBudget(tier: AiBillingTier, provider: string): AiUsageBudget {
 const normalizedTier = normalizeTier(tier);
 if (normalizedTier === 'byok_payg') {
  return {
   dailyRequestLimit: 5000,
   monthlyTokenLimit: 10_000_000
  };
 }
 const p = String(provider ?? '').trim().toLowerCase();
 if (p === 'gemini') {
  return {
   dailyRequestLimit: 1500,
   monthlyTokenLimit: 1_000_000
  };
 }
 if (p === 'groq') {
  return {
   dailyRequestLimit: 1000,
   monthlyTokenLimit: 1_000_000
  };
 }
 if (p === 'openrouter') {
  return {
   dailyRequestLimit: 200,
   monthlyTokenLimit: 500_000
  };
 }
 return {
  dailyRequestLimit: 500,
  monthlyTokenLimit: 1_000_000
 };
}

export function formatCurrencyAmount(
 usd: number,
 currency: AiCurrency,
 inrPerUsd = DEFAULT_INR_PER_USD
): string {
 const safeUsd = safeNonNegFloat(usd);
 const safeCurrency = normalizeCurrency(currency);
 const safeRate =
  typeof inrPerUsd === 'number' &&
  Number.isFinite(inrPerUsd) &&
  inrPerUsd >= MIN_INR_PER_USD &&
  inrPerUsd <= MAX_INR_PER_USD
   ? inrPerUsd
   : DEFAULT_INR_PER_USD;
 if (safeCurrency === 'INR') {
  return `₹${roundMoney(safeUsd * safeRate).toFixed(2)}`;
 }
 return `$${roundMoney(safeUsd).toFixed(2)}`;
}

function formatMoneyAmount(amountUsd: number, currency: AiCurrency, inrPerUsd: number): string {
 return formatCurrencyAmount(amountUsd, currency, inrPerUsd);
}

