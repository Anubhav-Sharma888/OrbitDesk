import {
 AppError,
 type AiBillingTier,
 type AiCurrency,
 type AiProviderUsageRow,
 type AiSpendAlert,
 type AiUsage,
 type AiUsageBudget,
 type AiUsageSummary,
 type Clock,
 type RecordStore
} from '../shared/contracts.js';

export const AI_USAGE_DAILY_KIND = 'ai_usage_daily';
export const AI_USAGE_MONTHLY_KIND = 'ai_usage_monthly';
export const AI_USAGE_WEEKLY_KIND = 'ai_usage_weekly';
export const AI_USAGE_BUDGET_KIND = 'ai_usage_budget';
export const AI_USAGE_META_KIND = 'ai_usage_meta';
export const AI_USAGE_BUDGET_ID = 'owner';
export const AI_USAGE_LAST_TURN_ID = 'last_turn';
export const AI_USAGE_SPEND_ALERTS_ID = 'spend_alerts';

export const MAX_DAILY_BUCKETS = 45;
export const MAX_MONTHLY_BUCKETS = 24;
export const MAX_WEEKLY_BUCKETS = 16;
export const MAX_SPEND_ALERTS = 20;
const MAX_ENTRIES_PER_BUCKET = 60;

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
export const DEFAULT_RESERVATION_TTL_MS = 10 * 60 * 1000;
const MIN_RESERVATION_TTL_MS = 1_000;
const MAX_RESERVATION_TTL_MS = 60 * 60 * 1000;
const MAX_ACTIVE_RESERVATIONS = 50;

export const AI_USAGE_NOTE =
 'Tracked from provider token responses; exact billing balance lives in your provider console.';

export type ExtendedAiUsage = AiUsage & {
 cachedInputTokens?: number;
 cachedContentTokenCount?: number;
};

export interface ModelPricingUsdPerMillion {
 input: number;
 output: number;
 thoughts?: number;
 cachedInput?: number;
}

export interface LocalWeekInfo {
 weekKey: string;
 weekStartIso: string;
 weekResetLabel: string;
 timeZone: string;
}

export interface RecordAiUsageResult {
 estimatedCostUsd: number;
 weeklySpendUsd: number;
 crossedMilestonesUsd: number[];
 weeklyCapReached: boolean;
}

export interface ReserveWeeklySpendCapOptions {
 tier: AiBillingTier;
 provider: string;
 model?: string;
 timeZone?: string;
 estimatedUsd?: number;
 estimatedInputTokens?: number;
 estimatedOutputTokens?: number;
 reservationId?: string;
 ttlMs?: number;
}

export interface ReserveWeeklySpendCapResult {
 reservationId: string;
 reservedUsd: number;
 weekKey: string;
 activeReservedUsd: number;
 weeklySpendUsd: number;
 weeklyCapUsd: number | null;
}

export interface ReconcileWeeklySpendCapOptions {
 reservationId?: string;
 weekKey?: string;
 provider: string;
 model: string;
 tier: AiBillingTier;
 usage?: ExtendedAiUsage;
 actualCostUsd?: number;
 status?: 'ok' | '429' | '503' | 'error';
 timeZone?: string;
 releaseOnly?: boolean;
}

export interface ReconcileWeeklySpendCapResult extends RecordAiUsageResult {
 weekKey: string;
 releasedReservationId: string | null;
 releasedUsd: number;
 activeReservedUsd: number;
}

export interface ResetWeeklySpendResult {
 weekKey: string;
 clearedAt: string;
 weeklySpendUsd: number;
}

interface SpendReservation {
 amountUsd: number;
 expiresAt: number;
 createdAt: number;
 provider: string;
 model: string;
}

interface UsageBucketEntry {
 provider: string;
 model: string;
 tier: AiBillingTier;
 requests: number;
 promptTokens: number;
 completionTokens: number;
 thoughtsTokens: number;
 totalTokens: number;
 errors429: number;
 errors503: number;
}

interface UsageBucketRecord {
 period: string;
 entries: Record<string, UsageBucketEntry>;
}

interface WeeklySpendEntry {
 provider: string;
 model: string;
 requests: number;
 spendUsd: number;
}

interface WeeklySpendBucketRecord {
 weekKey: string;
 weekStartIso: string;
 timeZone: string;
 spendUsd: number;
 paidRequests: number;
 notifiedMilestonesUsd: number[];
 clearedAt?: string;
 activeReservations?: Record<string, SpendReservation>;
 entries: Record<string, WeeklySpendEntry>;
}

interface SpendAlertsMetaRecord {
 alerts: AiSpendAlert[];
}

interface LastTurnUsageRecord {
 provider: string;
 model: string;
 tier: AiBillingTier;
 promptTokens: number;
 completionTokens: number;
 thoughtsTokens: number;
 totalTokens: number;
 at: string;
}

const SAFE_ID_RE = /^[-A-Za-z0-9_./:]{1,100}$/;
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const WEEKDAY_INDEX: Record<string, number> = {
 Sun: 0,
 Mon: 1,
 Tue: 2,
 Wed: 3,
 Thu: 4,
 Fri: 5,
 Sat: 6
};

const EPSILON = 1e-9;

function sanitizeLabel(value: unknown, fallback = 'unknown'): string {
 if (typeof value !== 'string') return fallback;
 const trimmed = value.trim();
 if (!trimmed || /[\r\n\0|]/.test(trimmed)) return fallback;
 return SAFE_ID_RE.test(trimmed) ? trimmed : trimmed.replace(/[^-A-Za-z0-9_./:]/g, '_').slice(0, 100) || fallback;
}

function normalizeTier(tier: unknown): AiBillingTier {
 return tier === 'byok_payg' ? 'byok_payg' : 'free';
}

function normalizeCurrency(currency: unknown): AiCurrency {
 return currency === 'USD' ? 'USD' : 'INR';
}

function safeNonNegInt(value: unknown): number {
 return typeof value === 'number' && Number.isFinite(value) && value > 0
  ? Math.floor(value)
  : 0;
}

function safeNonNegFloat(value: unknown): number {
 return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function roundUsd(value: number): number {
 if (!Number.isFinite(value) || value <= 0) return 0;
 return Math.round(value * 1_000_000) / 1_000_000;
}

function roundMoney(value: number): number {
 if (!Number.isFinite(value) || value <= 0) return 0;
 return Math.round(value * 100) / 100;
}

function isValidTimeZone(tz: unknown): tz is string {
 if (typeof tz !== 'string') return false;
 const trimmed = tz.trim();
 if (!trimmed || trimmed.length > 100) return false;
 try {
  new Intl.DateTimeFormat('en-CA', { timeZone: trimmed });
  return true;
 } catch {
  return false;
 }
}

function safeTimeZone(timeZone?: string): string {
 return isValidTimeZone(timeZone) ? timeZone.trim() : 'UTC';
}

function getLocalDateParts(
 nowMs: number,
 timeZone: string
): { year: number; month: number; day: number; dayOfWeek: number; hour: number; minute: number } {
 const safeMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
 const parts = new Intl.DateTimeFormat('en-CA', {
  timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
 }).formatToParts(new Date(safeMs));

 const map: Record<string, string> = {};
 for (const part of parts) {
  map[part.type] = part.value;
 }

 const year = Number(map.year ?? '1970');
 const month = Number(map.month ?? '1');
 const day = Number(map.day ?? '1');
 const rawHour = Number(map.hour ?? '0');
 const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
 const rawMinute = Number(map.minute ?? '0');
 const minute = Number.isFinite(rawMinute) ? rawMinute % 60 : 0;
 const dayOfWeek = WEEKDAY_INDEX[map.weekday ?? ''] ?? new Date(safeMs).getUTCDay();

 return { year, month, day, dayOfWeek, hour, minute };
}

function localWallClockToUtcMs(
 year: number,
 month: number,
 day: number,
 hour: number,
 minute: number,
 timeZone: string
): number {
 const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
 const obs1 = getLocalDateParts(targetAsUtc, timeZone);
 const obs1AsUtc = Date.UTC(obs1.year, obs1.month - 1, obs1.day, obs1.hour, obs1.minute, 0, 0);
 const offset1 = obs1AsUtc - targetAsUtc;
 const candidate1 = targetAsUtc - offset1;

 const obs2 = getLocalDateParts(candidate1, timeZone);
 const obs2AsUtc = Date.UTC(obs2.year, obs2.month - 1, obs2.day, obs2.hour, obs2.minute, 0, 0);
 const offset2 = obs2AsUtc - candidate1;
 if (offset2 === offset1) {
  return candidate1;
 }
 const candidate2 = targetAsUtc - offset2;
 const obs3 = getLocalDateParts(candidate2, timeZone);
 if (
  obs3.year === year &&
  obs3.month === month &&
  obs3.day === day &&
  obs3.hour === hour &&
  obs3.minute === minute
 ) {
  return candidate2;
 }
 return candidate1;
}

export function getLocalWeekInfo(nowMs: number, timeZone?: string): LocalWeekInfo {
 const zone = safeTimeZone(timeZone);
 const local = getLocalDateParts(nowMs, zone);
 const isoDow = (local.dayOfWeek + 6) % 7; // 0 = Monday .. 6 = Sunday

 // Compute ISO week year and week number from local civil date.
 const thursdayDate = new Date(Date.UTC(local.year, local.month - 1, local.day + (3 - isoDow)));
 const isoYear = thursdayDate.getUTCFullYear();
 const yearStart = Date.UTC(isoYear, 0, 1);
 const weekNo = Math.floor((thursdayDate.getTime() - yearStart) / (7 * 86_400_000)) + 1;
 const weekKey = `${isoYear}-W${String(weekNo).padStart(2, '0')}`;

 // Monday 00:00 in user's local time zone.
 const mondayDate = new Date(Date.UTC(local.year, local.month - 1, local.day - isoDow));
 const weekStartMs = localWallClockToUtcMs(
  mondayDate.getUTCFullYear(),
  mondayDate.getUTCMonth() + 1,
  mondayDate.getUTCDate(),
  0,
  0,
  zone
 );

 // Next Monday for clear reset label.
 const nextMondayDate = new Date(Date.UTC(local.year, local.month - 1, local.day - isoDow + 7));
 const nextMonMonth = SHORT_MONTHS[nextMondayDate.getUTCMonth()] ?? 'Jan';
 const nextMonDay = nextMondayDate.getUTCDate();
 const weekResetLabel = `Resets Mon ${nextMonMonth} ${nextMonDay}, 00:00 (${zone})`;

 return {
  weekKey,
  weekStartIso: new Date(weekStartMs).toISOString(),
  weekResetLabel,
  timeZone: zone
 };
}

export function getLocalWeekKey(nowMs: number, timeZone?: string): string {
 return getLocalWeekInfo(nowMs, timeZone).weekKey;
}

function normalizeUsage(usage?: ExtendedAiUsage): {
 promptTokens: number;
 completionTokens: number;
 thoughtsTokens: number;
 cachedInputTokens: number;
 totalTokens: number;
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

function utcPeriodKeys(clock: Clock): { dateKey: string; monthKey: string } {
 const ms = clock.now();
 const safeMs = typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now();
 const iso = new Date(safeMs).toISOString();
 return {
  dateKey: iso.slice(0, 10),
  monthKey: iso.slice(0, 7)
 };
}

function entryKey(provider: string, model: string, tier: AiBillingTier): string {
 return `${provider}|${model}|${tier}`;
}

function clampPct(used: number, limit: number): number {
 if (!Number.isFinite(used) || used <= 0 || !Number.isFinite(limit) || limit <= 0) return 0;
 return Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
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

function readStoredBudget(
 store: RecordStore,
 tier: AiBillingTier,
 provider: string
): AiUsageBudget {
 const defaults = getDefaultAiUsageBudget(tier, provider);
 const row = store.get<Partial<AiUsageBudget>>(AI_USAGE_BUDGET_KIND, AI_USAGE_BUDGET_ID);
 if (!row?.data || typeof row.data !== 'object') return defaults;
 const raw = row.data;
 const dailyRequestLimit =
  typeof raw.dailyRequestLimit === 'number' &&
  Number.isSafeInteger(raw.dailyRequestLimit) &&
  raw.dailyRequestLimit >= 1 &&
  raw.dailyRequestLimit <= MAX_DAILY_REQUEST_LIMIT
   ? raw.dailyRequestLimit
   : defaults.dailyRequestLimit;
 const monthlyTokenLimit =
  typeof raw.monthlyTokenLimit === 'number' &&
  Number.isSafeInteger(raw.monthlyTokenLimit) &&
  raw.monthlyTokenLimit >= 1_000 &&
  raw.monthlyTokenLimit <= MAX_MONTHLY_TOKEN_LIMIT
   ? raw.monthlyTokenLimit
   : defaults.monthlyTokenLimit;
 const contextWindowOverride =
  typeof raw.contextWindowOverride === 'number' &&
  Number.isSafeInteger(raw.contextWindowOverride) &&
  raw.contextWindowOverride >= MIN_CONTEXT_WINDOW_OVERRIDE &&
  raw.contextWindowOverride <= MAX_CONTEXT_WINDOW_OVERRIDE
   ? raw.contextWindowOverride
   : undefined;

 const currency: AiCurrency | undefined =
  raw.currency === 'INR' || raw.currency === 'USD' ? raw.currency : undefined;
 const inrPerUsd =
  typeof raw.inrPerUsd === 'number' &&
  Number.isFinite(raw.inrPerUsd) &&
  raw.inrPerUsd >= MIN_INR_PER_USD &&
  raw.inrPerUsd <= MAX_INR_PER_USD
   ? roundMoney(raw.inrPerUsd)
   : undefined;
 const weeklySpendCapEnabled =
  typeof raw.weeklySpendCapEnabled === 'boolean' ? raw.weeklySpendCapEnabled : undefined;
 const weeklySpendCapAmount =
  typeof raw.weeklySpendCapAmount === 'number' &&
  Number.isFinite(raw.weeklySpendCapAmount) &&
  raw.weeklySpendCapAmount > 0 &&
  raw.weeklySpendCapAmount <= MAX_WEEKLY_CAP_AMOUNT
   ? roundMoney(raw.weeklySpendCapAmount)
   : undefined;

 return {
  dailyRequestLimit,
  monthlyTokenLimit,
  ...(contextWindowOverride !== undefined ? { contextWindowOverride } : {}),
  ...(currency !== undefined ? { currency } : {}),
  ...(inrPerUsd !== undefined ? { inrPerUsd } : {}),
  ...(weeklySpendCapEnabled !== undefined ? { weeklySpendCapEnabled } : {}),
  ...(weeklySpendCapAmount !== undefined ? { weeklySpendCapAmount } : {})
 };
}

function resolveSpendConfig(budget: AiUsageBudget): {
 currency: AiCurrency;
 inrPerUsd: number;
 weeklyCapEnabled: boolean;
 weeklyCapAmount: number | null;
 weeklyCapUsd: number | null;
} {
 const currency = normalizeCurrency(budget.currency ?? DEFAULT_AI_CURRENCY);
 const inrPerUsd =
  typeof budget.inrPerUsd === 'number' &&
  Number.isFinite(budget.inrPerUsd) &&
  budget.inrPerUsd >= MIN_INR_PER_USD &&
  budget.inrPerUsd <= MAX_INR_PER_USD
   ? budget.inrPerUsd
   : DEFAULT_INR_PER_USD;
 const weeklyCapEnabled = budget.weeklySpendCapEnabled === true;
 if (!weeklyCapEnabled || typeof budget.weeklySpendCapAmount !== 'number' || budget.weeklySpendCapAmount <= 0) {
  return {
   currency,
   inrPerUsd,
   weeklyCapEnabled: false,
   weeklyCapAmount: null,
   weeklyCapUsd: null
  };
 }
 const weeklyCapAmount = roundMoney(budget.weeklySpendCapAmount);
 const weeklyCapUsd = currency === 'INR' ? roundUsd(weeklyCapAmount / inrPerUsd) : roundUsd(weeklyCapAmount);
 return {
  currency,
  inrPerUsd,
  weeklyCapEnabled: true,
  weeklyCapAmount,
  weeklyCapUsd
 };
}

function parseBoundedInt(
 value: unknown,
 field: string,
 min: number,
 max: number
): number {
 if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
  throw new AppError('INVALID_INPUT', `${field} must be a whole number between ${min} and ${max}`);
 }
 if (value < min || value > max) {
  throw new AppError('INVALID_INPUT', `${field} must be between ${min} and ${max}`);
 }
 return value;
}

function parseBoundedNumber(
 value: unknown,
 field: string,
 min: number,
 max: number
): number {
 if (typeof value !== 'number' || !Number.isFinite(value)) {
  throw new AppError('INVALID_INPUT', `${field} must be a number between ${min} and ${max}`);
 }
 if (value < min || value > max) {
  throw new AppError('INVALID_INPUT', `${field} must be between ${min} and ${max}`);
 }
 return roundMoney(value);
}

export function saveAiUsageBudget(
 store: RecordStore,
 input: unknown,
 tier: AiBillingTier,
 provider: string
): AiUsageBudget {
 if (!input || typeof input !== 'object' || Array.isArray(input)) {
  throw new AppError('INVALID_INPUT', 'Supply a valid AI usage budget object');
 }
 const raw = input as Record<string, unknown>;
 const baseline = readStoredBudget(store, tier, provider);

 const dailyRequestLimit =
  raw.dailyRequestLimit === undefined
   ? baseline.dailyRequestLimit
   : parseBoundedInt(raw.dailyRequestLimit, 'Daily request limit', 1, MAX_DAILY_REQUEST_LIMIT);
 const monthlyTokenLimit =
  raw.monthlyTokenLimit === undefined
   ? baseline.monthlyTokenLimit
   : parseBoundedInt(raw.monthlyTokenLimit, 'Monthly token limit', 1_000, MAX_MONTHLY_TOKEN_LIMIT);

 let contextWindowOverride: number | undefined;
 if (raw.contextWindowOverride === undefined) {
  // Keep previous override ONLY when caller didn't pass contextWindowOverride AND didn't explicitly clear it?
  // Note: existing callers pass { dailyRequestLimit, monthlyTokenLimit } without contextWindowOverride expecting it cleared,
  // unless they are only updating spend fields. Preserve when only spend fields are provided.
  const hasTokenBudgetFields =
   raw.dailyRequestLimit !== undefined || raw.monthlyTokenLimit !== undefined;
  contextWindowOverride = hasTokenBudgetFields ? undefined : baseline.contextWindowOverride;
 } else if (raw.contextWindowOverride === null || raw.contextWindowOverride === '') {
  contextWindowOverride = undefined;
 } else {
  contextWindowOverride = parseBoundedInt(
   raw.contextWindowOverride,
   'Context window override',
   MIN_CONTEXT_WINDOW_OVERRIDE,
   MAX_CONTEXT_WINDOW_OVERRIDE
  );
 }

 const spendFieldsTouched =
  raw.currency !== undefined ||
  raw.inrPerUsd !== undefined ||
  raw.weeklySpendCapEnabled !== undefined ||
  raw.weeklySpendCapAmount !== undefined;
 const hadSpendFields =
  baseline.currency !== undefined ||
  baseline.inrPerUsd !== undefined ||
  baseline.weeklySpendCapEnabled !== undefined ||
  baseline.weeklySpendCapAmount !== undefined;

 let currency: AiCurrency | undefined = baseline.currency;
 if (raw.currency !== undefined) {
  if (raw.currency !== 'INR' && raw.currency !== 'USD') {
   throw new AppError('INVALID_INPUT', 'Currency must be INR or USD');
  }
  currency = raw.currency;
 }

 let inrPerUsd: number | undefined = baseline.inrPerUsd;
 if (raw.inrPerUsd !== undefined) {
  inrPerUsd = parseBoundedNumber(raw.inrPerUsd, 'INR per USD rate', MIN_INR_PER_USD, MAX_INR_PER_USD);
 }

 let weeklySpendCapEnabled: boolean | undefined = baseline.weeklySpendCapEnabled;
 if (raw.weeklySpendCapEnabled !== undefined) {
  if (typeof raw.weeklySpendCapEnabled !== 'boolean') {
   throw new AppError('INVALID_INPUT', 'Weekly spend cap enabled must be a boolean');
  }
  weeklySpendCapEnabled = raw.weeklySpendCapEnabled;
 }

 let weeklySpendCapAmount: number | undefined = baseline.weeklySpendCapAmount;
 if (raw.weeklySpendCapAmount === null || raw.weeklySpendCapAmount === '') {
  weeklySpendCapAmount = undefined;
 } else if (raw.weeklySpendCapAmount !== undefined) {
  if (typeof raw.weeklySpendCapAmount !== 'number' || !Number.isFinite(raw.weeklySpendCapAmount)) {
   throw new AppError('INVALID_INPUT', 'Weekly spending cap amount must be a valid positive number');
  }
  if (raw.weeklySpendCapAmount <= 0) {
   throw new AppError('INVALID_INPUT', 'Weekly spending cap amount must be greater than 0');
  }
  if (raw.weeklySpendCapAmount > MAX_WEEKLY_CAP_AMOUNT) {
   throw new AppError('INVALID_INPUT', `Weekly spending cap amount must be at most ${MAX_WEEKLY_CAP_AMOUNT}`);
  }
  weeklySpendCapAmount = roundMoney(raw.weeklySpendCapAmount);
 }

 const effectiveCurrency = currency ?? DEFAULT_AI_CURRENCY;
 const effectiveInrPerUsd = inrPerUsd ?? DEFAULT_INR_PER_USD;
 const effectiveCapEnabled = weeklySpendCapEnabled === true;

 if (effectiveCapEnabled) {
  if (weeklySpendCapAmount === undefined || weeklySpendCapAmount <= 0) {
   const minLabel = effectiveCurrency === 'INR' ? `₹${MIN_WEEKLY_CAP_INR}` : `$${MIN_WEEKLY_CAP_USD}`;
   throw new AppError(
    'INVALID_INPUT',
    `Weekly spending cap is required when enabled (minimum ${minLabel} in ${effectiveCurrency})`
   );
  }
  const minCap = effectiveCurrency === 'INR' ? MIN_WEEKLY_CAP_INR : MIN_WEEKLY_CAP_USD;
  if (weeklySpendCapAmount < minCap) {
   const minLabel = effectiveCurrency === 'INR' ? `₹${MIN_WEEKLY_CAP_INR}` : `$${MIN_WEEKLY_CAP_USD}`;
   throw new AppError(
    'INVALID_INPUT',
    `Weekly spending cap in ${effectiveCurrency} must be at least ${minLabel}`
   );
  }
 }

 const next: AiUsageBudget = {
  dailyRequestLimit,
  monthlyTokenLimit,
  ...(contextWindowOverride !== undefined ? { contextWindowOverride } : {}),
  ...(spendFieldsTouched || hadSpendFields
   ? {
      currency: effectiveCurrency,
      inrPerUsd: effectiveInrPerUsd,
      weeklySpendCapEnabled: effectiveCapEnabled,
      ...(weeklySpendCapAmount !== undefined ? { weeklySpendCapAmount } : {})
     }
   : {})
 };

 store.atomic(() => {
  const existing = store.get<AiUsageBudget>(AI_USAGE_BUDGET_KIND, AI_USAGE_BUDGET_ID);
  store.put<AiUsageBudget>(AI_USAGE_BUDGET_KIND, AI_USAGE_BUDGET_ID, next, existing?.version ?? null);
 });

 return next;
}

function updateBucket(
 store: RecordStore,
 kind: string,
 period: string,
 provider: string,
 model: string,
 tier: AiBillingTier,
 usage: { promptTokens: number; completionTokens: number; thoughtsTokens: number; totalTokens: number },
 status: 'ok' | '429' | '503' | 'error'
): void {
 const existing = store.get<UsageBucketRecord>(kind, period);
 const rawEntries =
  existing?.data && typeof existing.data === 'object' && existing.data.entries && typeof existing.data.entries === 'object'
   ? existing.data.entries
   : {};
 const entries: Record<string, UsageBucketEntry> = { ...rawEntries };

 let targetProvider = provider;
 let targetModel = model;
 let key = entryKey(targetProvider, targetModel, tier);
 if (!Object.prototype.hasOwnProperty.call(entries, key) && Object.keys(entries).length >= MAX_ENTRIES_PER_BUCKET) {
  targetProvider = 'other';
  targetModel = 'other';
  key = entryKey(targetProvider, targetModel, tier);
 }

 const prev = entries[key];
 const nextEntry: UsageBucketEntry = {
  provider: prev ? sanitizeLabel(prev.provider, targetProvider) : targetProvider,
  model: prev ? sanitizeLabel(prev.model, targetModel) : targetModel,
  tier,
  requests: safeNonNegInt(prev?.requests) + 1,
  promptTokens: safeNonNegInt(prev?.promptTokens) + usage.promptTokens,
  completionTokens: safeNonNegInt(prev?.completionTokens) + usage.completionTokens,
  thoughtsTokens: safeNonNegInt(prev?.thoughtsTokens) + usage.thoughtsTokens,
  totalTokens: safeNonNegInt(prev?.totalTokens) + usage.totalTokens,
  errors429: safeNonNegInt(prev?.errors429) + (status === '429' ? 1 : 0),
  errors503: safeNonNegInt(prev?.errors503) + (status === '503' ? 1 : 0)
 };
 entries[key] = nextEntry;

 store.put<UsageBucketRecord>(
  kind,
  period,
  { period, entries },
  existing?.version ?? null
 );
}

function pruneBuckets(store: RecordStore, kind: string, keepCount: number, currentId: string): void {
 const rows = store.list(kind);
 if (rows.length <= keepCount) return;
 rows.sort((a, b) => a.id.localeCompare(b.id));
 let excess = rows.length - keepCount;
 for (const row of rows) {
  if (excess <= 0) break;
  if (row.id === currentId) continue;
  store.remove(kind, row.id, row.version);
  excess--;
 }
}

function readStoredSpendAlerts(store: RecordStore): AiSpendAlert[] {
 const row = store.get<SpendAlertsMetaRecord>(AI_USAGE_META_KIND, AI_USAGE_SPEND_ALERTS_ID);
 if (!row?.data || !Array.isArray(row.data.alerts)) return [];
 return row.data.alerts.filter(
  (a): a is AiSpendAlert =>
   Boolean(a) &&
   typeof a === 'object' &&
   typeof a.id === 'string' &&
   typeof a.milestoneUsd === 'number' &&
   Number.isFinite(a.milestoneUsd) &&
   typeof a.weekKey === 'string'
 );
}

function readWeeklyBucket(store: RecordStore, weekKey: string): WeeklySpendBucketRecord | null {
 const row = store.get<WeeklySpendBucketRecord>(AI_USAGE_WEEKLY_KIND, weekKey);
 if (!row?.data || typeof row.data !== 'object') return null;
 return row.data;
}

function normalizeMilestonesList(list: unknown): number[] {
 if (!Array.isArray(list)) return [];
 const unique = new Set<number>();
 for (const item of list) {
  if (typeof item === 'number' && Number.isFinite(item) && item > 0) {
   unique.add(item);
  }
 }
 return Array.from(unique).sort((a, b) => a - b);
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

function collectActiveReservations(
 raw: unknown,
 nowMs: number
): { active: Record<string, SpendReservation>; totalReservedUsd: number } {
 const active: Record<string, SpendReservation> = {};
 let totalReservedUsd = 0;
 if (!raw || typeof raw !== 'object') {
  return { active, totalReservedUsd: 0 };
 }
 for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
  if (!entry || typeof entry !== 'object') continue;
  const r = entry as Partial<SpendReservation>;
  if (typeof r.expiresAt !== 'number' || !Number.isFinite(r.expiresAt) || r.expiresAt <= nowMs) {
   continue;
  }
  const amountUsd = roundUsd(safeNonNegFloat(r.amountUsd));
  if (amountUsd <= 0) continue;
  active[id] = {
   amountUsd,
   expiresAt: r.expiresAt,
   createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : nowMs,
   provider: sanitizeLabel(r.provider, 'unknown'),
   model: sanitizeLabel(r.model, 'unknown')
  };
  totalReservedUsd += amountUsd;
 }
 return { active, totalReservedUsd: roundUsd(totalReservedUsd) };
}

function generateReservationId(nowMs: number): string {
 if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
  return `res_${crypto.randomUUID()}`;
 }
 return `res_${nowMs}_${Math.random().toString(36).slice(2, 12)}`;
}

export function assertWithinWeeklySpendCap(
 store: RecordStore,
 clock: Clock,
 opts: {
  tier: AiBillingTier;
  timeZone?: string;
  provider: string;
 }
): void {
 const tier = normalizeTier(opts.tier);
 if (tier !== 'byok_payg') return;

 const budget = readStoredBudget(store, tier, sanitizeLabel(opts.provider, 'unknown'));
 const spendCfg = resolveSpendConfig(budget);
 if (!spendCfg.weeklyCapEnabled || spendCfg.weeklyCapUsd === null) return;

 const nowMs = clock.now();
 const weekInfo = getLocalWeekInfo(nowMs, opts.timeZone);
 const weeklyBucket = readWeeklyBucket(store, weekInfo.weekKey);
 const weeklySpendUsd = roundUsd(safeNonNegFloat(weeklyBucket?.spendUsd));
 const { totalReservedUsd } = collectActiveReservations(weeklyBucket?.activeReservations, nowMs);
 const committedUsd = roundUsd(weeklySpendUsd + totalReservedUsd);

 if (committedUsd + EPSILON >= spendCfg.weeklyCapUsd) {
  const spentLabel = formatMoneyAmount(committedUsd, spendCfg.currency, spendCfg.inrPerUsd);
  const capLabel =
   spendCfg.currency === 'INR'
    ? `₹${(spendCfg.weeklyCapAmount ?? 0).toFixed(2)}`
    : `$${(spendCfg.weeklyCapAmount ?? 0).toFixed(2)}`;
  throw new AppError(
   'AI_SPEND_CAP_REACHED',
   `Weekly paid API spending cap reached (${spentLabel} / ${capLabel}). ${weekInfo.weekResetLabel}, or raise/reset your cap in Settings → Usage & Caps.`
  );
 }
}

/**
 * Atomically checks the weekly paid API spending cap (including live in-flight
 * reservations) and reserves the worst-case estimated turn USD before calling
 * an upstream paid provider.
 */
export function reserveWeeklySpendCap(
 store: RecordStore,
 clock: Clock,
 opts: ReserveWeeklySpendCapOptions
): ReserveWeeklySpendCapResult {
 const tier = normalizeTier(opts.tier);
 const provider = sanitizeLabel(opts.provider, 'unknown');
 const model = sanitizeLabel(opts.model ?? 'unknown', 'unknown');
 const nowMs = clock.now();
 const weekInfo = getLocalWeekInfo(nowMs, opts.timeZone);
 const reservationId =
  typeof opts.reservationId === 'string' && SAFE_ID_RE.test(opts.reservationId.trim())
   ? opts.reservationId.trim()
   : generateReservationId(nowMs);

 if (tier !== 'byok_payg') {
  return {
   reservationId,
   reservedUsd: 0,
   weekKey: weekInfo.weekKey,
   activeReservedUsd: 0,
   weeklySpendUsd: 0,
   weeklyCapUsd: null
  };
 }

 const budget = readStoredBudget(store, tier, provider);
 const spendCfg = resolveSpendConfig(budget);
 if (!spendCfg.weeklyCapEnabled || spendCfg.weeklyCapUsd === null) {
  const weeklyBucket = readWeeklyBucket(store, weekInfo.weekKey);
  const weeklySpendUsd = roundUsd(safeNonNegFloat(weeklyBucket?.spendUsd));
  const { totalReservedUsd } = collectActiveReservations(weeklyBucket?.activeReservations, nowMs);
  return {
   reservationId,
   reservedUsd: 0,
   weekKey: weekInfo.weekKey,
   activeReservedUsd: totalReservedUsd,
   weeklySpendUsd,
   weeklyCapUsd: null
  };
 }

 const estimatedUsd =
  opts.estimatedUsd !== undefined
   ? roundUsd(safeNonNegFloat(opts.estimatedUsd))
   : estimateAiUsageCostUsd(provider, model, tier, {
      promptTokens: safeNonNegInt(opts.estimatedInputTokens ?? 8_000),
      completionTokens: safeNonNegInt(opts.estimatedOutputTokens ?? 2_000),
      totalTokens:
       safeNonNegInt(opts.estimatedInputTokens ?? 8_000) +
       safeNonNegInt(opts.estimatedOutputTokens ?? 2_000)
     });

 const ttlMs =
  typeof opts.ttlMs === 'number' && Number.isFinite(opts.ttlMs)
   ? Math.max(MIN_RESERVATION_TTL_MS, Math.min(MAX_RESERVATION_TTL_MS, Math.floor(opts.ttlMs)))
   : DEFAULT_RESERVATION_TTL_MS;

 let result: ReserveWeeklySpendCapResult = {
  reservationId,
  reservedUsd: estimatedUsd,
  weekKey: weekInfo.weekKey,
  activeReservedUsd: 0,
  weeklySpendUsd: 0,
  weeklyCapUsd: spendCfg.weeklyCapUsd
 };

 store.atomic(() => {
  const existingRow = store.get<WeeklySpendBucketRecord>(AI_USAGE_WEEKLY_KIND, weekInfo.weekKey);
  const prevWeekly = existingRow?.data;
  const weeklySpendUsd = roundUsd(safeNonNegFloat(prevWeekly?.spendUsd));
  const { active, totalReservedUsd } = collectActiveReservations(prevWeekly?.activeReservations, nowMs);

  const alreadyReserved = active[reservationId]?.amountUsd ?? 0;
  const committedWithoutSelf = roundUsd(weeklySpendUsd + totalReservedUsd - alreadyReserved);
  const wouldExceed =
   committedWithoutSelf + EPSILON >= spendCfg.weeklyCapUsd! ||
   (estimatedUsd > 0 && committedWithoutSelf + estimatedUsd > spendCfg.weeklyCapUsd! + EPSILON);

  if (wouldExceed) {
   const spentLabel = formatCurrencyAmount(committedWithoutSelf, spendCfg.currency, spendCfg.inrPerUsd);
   const capLabel =
    spendCfg.currency === 'INR'
     ? `₹${(spendCfg.weeklyCapAmount ?? 0).toFixed(2)}`
     : `$${(spendCfg.weeklyCapAmount ?? 0).toFixed(2)}`;
   throw new AppError(
    'AI_SPEND_CAP_REACHED',
    `Weekly paid API spending cap reached (${spentLabel} / ${capLabel}). ${weekInfo.weekResetLabel}, or raise/reset your cap in Settings → Usage & Caps.`
   );
  }

  if (estimatedUsd > 0) {
   const activeKeys = Object.keys(active);
   if (!Object.prototype.hasOwnProperty.call(active, reservationId) && activeKeys.length >= MAX_ACTIVE_RESERVATIONS) {
    activeKeys.sort((a, b) => (active[a]?.createdAt ?? 0) - (active[b]?.createdAt ?? 0));
    // Refuse new reservations only when live slots are saturated.
    throw new AppError('RATE_LIMITED', 'Too many concurrent paid AI turns in flight; retry shortly.');
   }
   active[reservationId] = {
    amountUsd: estimatedUsd,
    expiresAt: nowMs + ttlMs,
    createdAt: nowMs,
    provider,
    model
   };

   const nextWeekly: WeeklySpendBucketRecord = {
    weekKey: weekInfo.weekKey,
    weekStartIso: prevWeekly?.weekStartIso ?? weekInfo.weekStartIso,
    timeZone: prevWeekly?.timeZone ?? weekInfo.timeZone,
    spendUsd: weeklySpendUsd,
    paidRequests: safeNonNegInt(prevWeekly?.paidRequests),
    notifiedMilestonesUsd: normalizeMilestonesList(prevWeekly?.notifiedMilestonesUsd),
    ...(prevWeekly?.clearedAt ? { clearedAt: prevWeekly.clearedAt } : {}),
    activeReservations: active,
    entries: prevWeekly?.entries && typeof prevWeekly.entries === 'object' ? { ...prevWeekly.entries } : {}
   };

   store.put<WeeklySpendBucketRecord>(
    AI_USAGE_WEEKLY_KIND,
    weekInfo.weekKey,
    nextWeekly,
    existingRow?.version ?? null
   );
  }

  const nextActiveReservedUsd = roundUsd(
   Object.values(active).reduce((sum, entry) => sum + entry.amountUsd, 0)
  );

  result = {
   reservationId,
   reservedUsd: estimatedUsd,
   weekKey: weekInfo.weekKey,
   activeReservedUsd: nextActiveReservedUsd,
   weeklySpendUsd,
   weeklyCapUsd: spendCfg.weeklyCapUsd
  };
 });

 return result;
}

/**
 * Atomically releases an active spend reservation and records the actual billed
 * USD cost. Safe to retry after a VERSION_CONFLICT + store.reload(): releasing a
 * missing/already-released reservation is a no-op while actual billed spend is
 * never dropped.
 */
export function reconcileWeeklySpendCap(
 store: RecordStore,
 clock: Clock,
 opts: ReconcileWeeklySpendCapOptions
): ReconcileWeeklySpendCapResult {
 const nowMs = clock.now();
 const currentWeekInfo = getLocalWeekInfo(nowMs, opts.timeZone);
 const reservationWeekKey =
  typeof opts.weekKey === 'string' && SAFE_ID_RE.test(opts.weekKey.trim())
   ? opts.weekKey.trim()
   : currentWeekInfo.weekKey;
 const reservationId =
  typeof opts.reservationId === 'string' && opts.reservationId.trim()
   ? opts.reservationId.trim()
   : null;
 const provider = sanitizeLabel(opts.provider, 'unknown');
 const model = sanitizeLabel(opts.model, 'unknown');
 const tier = normalizeTier(opts.tier);
 const status =
  opts.status === '429' || opts.status === '503' || opts.status === 'error'
   ? opts.status
   : 'ok';

 const computedCostUsd =
  opts.actualCostUsd !== undefined
   ? tier === 'byok_payg'
     ? roundUsd(safeNonNegFloat(opts.actualCostUsd))
     : 0
   : estimateAiUsageCostUsd(provider, model, tier, opts.usage);

 let releasedReservationId: string | null = null;
 let releasedUsd = 0;
 let activeReservedUsd = 0;
 let weeklySpendUsd = 0;
 let crossedMilestonesUsd: number[] = [];
 let weeklyCapReached = false;

 store.atomic(() => {
  const budget = readStoredBudget(store, tier, provider);
  const spendCfg = resolveSpendConfig(budget);

  // Release from reservation week first if the reservation crossed a Monday rollover boundary.
  if (reservationId && reservationWeekKey !== currentWeekInfo.weekKey) {
   const resWeekRow = store.get<WeeklySpendBucketRecord>(AI_USAGE_WEEKLY_KIND, reservationWeekKey);
   if (resWeekRow?.data?.activeReservations && Object.prototype.hasOwnProperty.call(resWeekRow.data.activeReservations, reservationId)) {
    const { active } = collectActiveReservations(resWeekRow.data.activeReservations, 0);
    const removed = active[reservationId];
    if (removed) {
     releasedReservationId = reservationId;
     releasedUsd = roundUsd(safeNonNegFloat(removed.amountUsd));
     delete active[reservationId];
    }
    const { active: stillActive } = collectActiveReservations(active, nowMs);
    store.put<WeeklySpendBucketRecord>(
     AI_USAGE_WEEKLY_KIND,
     reservationWeekKey,
     {
      ...resWeekRow.data,
      activeReservations: Object.keys(stillActive).length > 0 ? stillActive : undefined
     },
     resWeekRow.version
    );
   }
  }

  const shouldRecordBuckets = !opts.releaseOnly;
  if (shouldRecordBuckets) {
   const { dateKey, monthKey } = utcPeriodKeys(clock);
   const normalizedUsage = normalizeUsage(opts.usage);
   updateBucket(store, AI_USAGE_DAILY_KIND, dateKey, provider, model, tier, normalizedUsage, status);
   updateBucket(store, AI_USAGE_MONTHLY_KIND, monthKey, provider, model, tier, normalizedUsage, status);
   pruneBuckets(store, AI_USAGE_DAILY_KIND, MAX_DAILY_BUCKETS, dateKey);
   pruneBuckets(store, AI_USAGE_MONTHLY_KIND, MAX_MONTHLY_BUCKETS, monthKey);

   if (opts.usage) {
    const existingMeta = store.get<LastTurnUsageRecord>(AI_USAGE_META_KIND, AI_USAGE_LAST_TURN_ID);
    store.put<LastTurnUsageRecord>(
     AI_USAGE_META_KIND,
     AI_USAGE_LAST_TURN_ID,
     {
      provider,
      model,
      tier,
      promptTokens: normalizedUsage.promptTokens,
      completionTokens: normalizedUsage.completionTokens,
      thoughtsTokens: normalizedUsage.thoughtsTokens,
      totalTokens: normalizedUsage.totalTokens,
      at: clock.iso()
     },
     existingMeta?.version ?? null
    );
   }
  }

  const existingRow = store.get<WeeklySpendBucketRecord>(AI_USAGE_WEEKLY_KIND, currentWeekInfo.weekKey);
  const prevWeekly = existingRow?.data;
  const prevSpendUsd = roundUsd(safeNonNegFloat(prevWeekly?.spendUsd));
  const { active } = collectActiveReservations(prevWeekly?.activeReservations, nowMs);
  let reservationMutated = false;

  if (reservationId && reservationWeekKey === currentWeekInfo.weekKey) {
   if (prevWeekly?.activeReservations && Object.prototype.hasOwnProperty.call(prevWeekly.activeReservations, reservationId)) {
    const rawEntry = prevWeekly.activeReservations[reservationId];
    if (rawEntry && typeof rawEntry.amountUsd === 'number' && Number.isFinite(rawEntry.amountUsd)) {
     releasedReservationId = reservationId;
     releasedUsd = roundUsd(safeNonNegFloat(rawEntry.amountUsd));
    }
    delete active[reservationId];
    reservationMutated = true;
   }
  }

  activeReservedUsd = roundUsd(
   Object.values(active).reduce((sum, entry) => sum + entry.amountUsd, 0)
  );

  const shouldRecordSpend =
   tier === 'byok_payg' && (!opts.releaseOnly || computedCostUsd > 0);

  if (shouldRecordSpend) {
   const prevNotified = normalizeMilestonesList(prevWeekly?.notifiedMilestonesUsd);
   const nextSpendUsd = roundUsd(prevSpendUsd + computedCostUsd);
   crossedMilestonesUsd = detectCrossedSpendMilestones(prevSpendUsd, nextSpendUsd, prevNotified);
   const nextNotified = normalizeMilestonesList([...prevNotified, ...crossedMilestonesUsd]);

   const rawEntries =
    prevWeekly?.entries && typeof prevWeekly.entries === 'object' ? prevWeekly.entries : {};
   const entries: Record<string, WeeklySpendEntry> = { ...rawEntries };
   let targetProvider = provider;
   let targetModel = model;
   let key = entryKey(targetProvider, targetModel, tier);
   if (
    !Object.prototype.hasOwnProperty.call(entries, key) &&
    Object.keys(entries).length >= MAX_ENTRIES_PER_BUCKET
   ) {
    targetProvider = 'other';
    targetModel = 'other';
    key = entryKey(targetProvider, targetModel, tier);
   }
   const prevEntry = entries[key];
   entries[key] = {
    provider: prevEntry ? sanitizeLabel(prevEntry.provider, targetProvider) : targetProvider,
    model: prevEntry ? sanitizeLabel(prevEntry.model, targetModel) : targetModel,
    requests: safeNonNegInt(prevEntry?.requests) + (opts.releaseOnly ? 0 : 1),
    spendUsd: roundUsd(safeNonNegFloat(prevEntry?.spendUsd) + computedCostUsd)
   };

   const nextWeekly: WeeklySpendBucketRecord = {
    weekKey: currentWeekInfo.weekKey,
    weekStartIso: prevWeekly?.weekStartIso ?? currentWeekInfo.weekStartIso,
    timeZone: prevWeekly?.timeZone ?? currentWeekInfo.timeZone,
    spendUsd: nextSpendUsd,
    paidRequests: safeNonNegInt(prevWeekly?.paidRequests) + (opts.releaseOnly ? 0 : 1),
    notifiedMilestonesUsd: nextNotified,
    ...(prevWeekly?.clearedAt ? { clearedAt: prevWeekly.clearedAt } : {}),
    ...(Object.keys(active).length > 0 ? { activeReservations: active } : {}),
    entries
   };

   store.put<WeeklySpendBucketRecord>(
    AI_USAGE_WEEKLY_KIND,
    currentWeekInfo.weekKey,
    nextWeekly,
    existingRow?.version ?? null
   );
   pruneBuckets(store, AI_USAGE_WEEKLY_KIND, MAX_WEEKLY_BUCKETS, currentWeekInfo.weekKey);

   if (crossedMilestonesUsd.length > 0) {
    const alertsRow = store.get<SpendAlertsMetaRecord>(AI_USAGE_META_KIND, AI_USAGE_SPEND_ALERTS_ID);
    const existingAlerts =
     alertsRow?.data && Array.isArray(alertsRow.data.alerts) ? alertsRow.data.alerts : [];
    const nowIso = clock.iso();
    const newAlerts: AiSpendAlert[] = crossedMilestonesUsd.map((milestoneUsd, idx) => ({
     id: `spend_${currentWeekInfo.weekKey}_${milestoneUsd}_${nowMs}_${idx}`,
     milestoneUsd,
     spendUsd: nextSpendUsd,
     currency: spendCfg.currency,
     inrPerUsd: spendCfg.inrPerUsd,
     weekKey: currentWeekInfo.weekKey,
     createdAt: nowIso,
     dismissed: false
    }));
    const boundedAlerts = [...existingAlerts, ...newAlerts].slice(-MAX_SPEND_ALERTS);
    store.put<SpendAlertsMetaRecord>(
     AI_USAGE_META_KIND,
     AI_USAGE_SPEND_ALERTS_ID,
     { alerts: boundedAlerts },
     alertsRow?.version ?? null
    );
   }

   weeklySpendUsd = nextSpendUsd;
   weeklyCapReached =
    spendCfg.weeklyCapEnabled &&
    spendCfg.weeklyCapUsd !== null &&
    nextSpendUsd + EPSILON >= spendCfg.weeklyCapUsd;
  } else {
   weeklySpendUsd = prevSpendUsd;
   if (reservationMutated && existingRow && prevWeekly) {
    const nextWeekly: WeeklySpendBucketRecord = {
     ...prevWeekly,
     activeReservations: Object.keys(active).length > 0 ? active : undefined
    };
    store.put<WeeklySpendBucketRecord>(
     AI_USAGE_WEEKLY_KIND,
     currentWeekInfo.weekKey,
     nextWeekly,
     existingRow.version
    );
   }
   weeklyCapReached =
    spendCfg.weeklyCapEnabled &&
    spendCfg.weeklyCapUsd !== null &&
    prevSpendUsd + EPSILON >= spendCfg.weeklyCapUsd;
  }
 });

 return {
  weekKey: currentWeekInfo.weekKey,
  estimatedCostUsd: computedCostUsd,
  weeklySpendUsd,
  crossedMilestonesUsd,
  weeklyCapReached,
  releasedReservationId,
  releasedUsd,
  activeReservedUsd
 };
}

export function resetWeeklySpend(
 store: RecordStore,
 clock: Clock,
 timeZone?: string
): ResetWeeklySpendResult {
 const weekInfo = getLocalWeekInfo(clock.now(), timeZone);
 const clearedAt = clock.iso();

 store.atomic(() => {
  const existing = store.get<WeeklySpendBucketRecord>(AI_USAGE_WEEKLY_KIND, weekInfo.weekKey);
  const clearedRecord: WeeklySpendBucketRecord = {
   weekKey: weekInfo.weekKey,
   weekStartIso: weekInfo.weekStartIso,
   timeZone: weekInfo.timeZone,
   spendUsd: 0,
   paidRequests: 0,
   notifiedMilestonesUsd: [],
   clearedAt,
   entries: {}
  };
  store.put<WeeklySpendBucketRecord>(
   AI_USAGE_WEEKLY_KIND,
   weekInfo.weekKey,
   clearedRecord,
   existing?.version ?? null
  );

  const alertsRow = store.get<SpendAlertsMetaRecord>(AI_USAGE_META_KIND, AI_USAGE_SPEND_ALERTS_ID);
  if (alertsRow?.data && Array.isArray(alertsRow.data.alerts)) {
   const remaining = alertsRow.data.alerts.filter(a => a && a.weekKey !== weekInfo.weekKey);
   store.put<SpendAlertsMetaRecord>(
    AI_USAGE_META_KIND,
    AI_USAGE_SPEND_ALERTS_ID,
    { alerts: remaining },
    alertsRow.version
   );
  }
 });

 return {
  weekKey: weekInfo.weekKey,
  clearedAt,
  weeklySpendUsd: 0
 };
}

export function dismissSpendAlerts(store: RecordStore, alertId?: string): number {
 const targetId = typeof alertId === 'string' && alertId.trim() ? alertId.trim() : undefined;
 let dismissedCount = 0;

 store.atomic(() => {
  const row = store.get<SpendAlertsMetaRecord>(AI_USAGE_META_KIND, AI_USAGE_SPEND_ALERTS_ID);
  if (!row?.data || !Array.isArray(row.data.alerts) || row.data.alerts.length === 0) return;

  const updated = row.data.alerts.map(alert => {
   if (!alert || alert.dismissed) return alert;
   if (!targetId || alert.id === targetId) {
    dismissedCount++;
    return { ...alert, dismissed: true };
   }
   return alert;
  });

  if (dismissedCount > 0) {
   store.put<SpendAlertsMetaRecord>(
    AI_USAGE_META_KIND,
    AI_USAGE_SPEND_ALERTS_ID,
    { alerts: updated },
    row.version
   );
  }
 });

 return dismissedCount;
}

export function recordAiUsageEvent(
 store: RecordStore,
 clock: Clock,
 event: {
  provider: string;
  model: string;
  tier: AiBillingTier;
  usage?: ExtendedAiUsage;
  status?: 'ok' | '429' | '503' | 'error';
  timeZone?: string;
 },
 timeZone?: string
): RecordAiUsageResult {
 const reconciled = reconcileWeeklySpendCap(store, clock, {
  provider: event.provider,
  model: event.model,
  tier: event.tier,
  usage: event.usage,
  status: event.status,
  timeZone: event.timeZone ?? timeZone
 });
 return {
  estimatedCostUsd: reconciled.estimatedCostUsd,
  weeklySpendUsd: reconciled.weeklySpendUsd,
  crossedMilestonesUsd: reconciled.crossedMilestonesUsd,
  weeklyCapReached: reconciled.weeklyCapReached
 };
}

export function buildAiUsageSummary(
 store: RecordStore,
 clock: Clock,
 opts: {
  provider: string;
  model: string;
  tier: AiBillingTier;
  lastTurnUsage?: AiUsage;
  timeZone?: string;
 }
): AiUsageSummary {
 const { dateKey, monthKey } = utcPeriodKeys(clock);
 const activeProvider = sanitizeLabel(opts.provider, 'unknown');
 const activeModel = sanitizeLabel(opts.model, 'unknown');
 const activeTier = normalizeTier(opts.tier);

 const budget = readStoredBudget(store, activeTier, activeProvider);
 const spendCfg = resolveSpendConfig(budget);
 const contextWindowLimit =
  budget.contextWindowOverride ?? getModelContextWindow(activeProvider, activeModel);

 const dailyRow = store.get<UsageBucketRecord>(AI_USAGE_DAILY_KIND, dateKey);
 const monthlyRow = store.get<UsageBucketRecord>(AI_USAGE_MONTHLY_KIND, monthKey);
 const dailyEntries =
  dailyRow?.data?.entries && typeof dailyRow.data.entries === 'object' ? dailyRow.data.entries : {};
 const monthlyEntries =
  monthlyRow?.data?.entries && typeof monthlyRow.data.entries === 'object' ? monthlyRow.data.entries : {};

 const merged = new Map<string, AiProviderUsageRow>();
 const ensureRow = (entry: UsageBucketEntry): AiProviderUsageRow => {
  const provider = sanitizeLabel(entry.provider, 'unknown');
  const model = sanitizeLabel(entry.model, 'unknown');
  const tier = normalizeTier(entry.tier);
  const key = entryKey(provider, model, tier);
  let row = merged.get(key);
  if (!row) {
   row = {
    provider,
    model,
    tier,
    requestsToday: 0,
    tokensToday: 0,
    requestsMonth: 0,
    tokensMonth: 0,
    promptTokensMonth: 0,
    completionTokensMonth: 0,
    thoughtsTokensMonth: 0,
    errors429Today: 0,
    errors503Today: 0
   };
   merged.set(key, row);
  }
  return row;
 };

 let requestsToday = 0;
 let tokensToday = 0;
 for (const entry of Object.values(dailyEntries)) {
  if (!entry || typeof entry !== 'object') continue;
  const row = ensureRow(entry);
  const reqs = safeNonNegInt(entry.requests);
  const toks = safeNonNegInt(entry.totalTokens);
  row.requestsToday += reqs;
  row.tokensToday += toks;
  row.errors429Today += safeNonNegInt(entry.errors429);
  row.errors503Today += safeNonNegInt(entry.errors503);
  requestsToday += reqs;
  tokensToday += toks;
 }

 let requestsMonth = 0;
 let tokensMonth = 0;
 for (const entry of Object.values(monthlyEntries)) {
  if (!entry || typeof entry !== 'object') continue;
  const row = ensureRow(entry);
  const reqs = safeNonNegInt(entry.requests);
  const toks = safeNonNegInt(entry.totalTokens);
  row.requestsMonth += reqs;
  row.tokensMonth += toks;
  row.promptTokensMonth += safeNonNegInt(entry.promptTokens);
  row.completionTokensMonth += safeNonNegInt(entry.completionTokens);
  row.thoughtsTokensMonth += safeNonNegInt(entry.thoughtsTokens);
  requestsMonth += reqs;
  tokensMonth += toks;
 }

 const providers = Array.from(merged.values()).sort(
  (a, b) =>
   b.requestsToday - a.requestsToday ||
   b.tokensMonth - a.tokensMonth ||
   a.provider.localeCompare(b.provider) ||
   a.model.localeCompare(b.model)
 );

 const lastMeta = opts.lastTurnUsage
  ? normalizeUsage(opts.lastTurnUsage)
  : normalizeUsage(store.get<LastTurnUsageRecord>(AI_USAGE_META_KIND, AI_USAGE_LAST_TURN_ID)?.data);

 const lastPromptTokens = lastMeta.promptTokens;
 const lastCompletionTokens = lastMeta.completionTokens;
 const lastTurnTokens = lastMeta.totalTokens;

 const weekInfo = getLocalWeekInfo(clock.now(), opts.timeZone);
 const weeklyBucket = readWeeklyBucket(store, weekInfo.weekKey);
 const weeklySpendUsd = roundUsd(safeNonNegFloat(weeklyBucket?.spendUsd));
 const notifiedMilestonesUsd = normalizeMilestonesList(weeklyBucket?.notifiedMilestonesUsd);
 const nextMilestoneUsd = getNextSpendMilestoneUsd(weeklySpendUsd, notifiedMilestonesUsd);

 const weeklyRemainingUsd =
  spendCfg.weeklyCapEnabled && spendCfg.weeklyCapUsd !== null
   ? roundUsd(Math.max(0, spendCfg.weeklyCapUsd - weeklySpendUsd))
   : null;
 const weeklySpendPct =
  spendCfg.weeklyCapEnabled && spendCfg.weeklyCapUsd !== null
   ? clampPct(weeklySpendUsd, spendCfg.weeklyCapUsd)
   : 0;
 const weeklyCapReached =
  spendCfg.weeklyCapEnabled &&
  spendCfg.weeklyCapUsd !== null &&
  weeklySpendUsd + EPSILON >= spendCfg.weeklyCapUsd;

 const activeSpendAlerts = readStoredSpendAlerts(store).filter(
  alert => alert.weekKey === weekInfo.weekKey && !alert.dismissed
 );

 return {
  dateKey,
  monthKey,
  activeProvider,
  activeModel,
  activeTier,
  contextWindowLimit,
  lastTurnTokens,
  lastPromptTokens,
  lastCompletionTokens,
  requestsToday,
  tokensToday,
  requestsMonth,
  tokensMonth,
  dailyRequestLimit: budget.dailyRequestLimit,
  monthlyTokenLimit: budget.monthlyTokenLimit,
  dailyRequestPct: clampPct(requestsToday, budget.dailyRequestLimit),
  monthlyTokenPct: clampPct(tokensMonth, budget.monthlyTokenLimit),
  contextPct: clampPct(lastTurnTokens, contextWindowLimit),
  budget,
  providers,
  note: AI_USAGE_NOTE,
  currency: spendCfg.currency,
  inrPerUsd: spendCfg.inrPerUsd,
  weekKey: weekInfo.weekKey,
  weekStartIso: weekInfo.weekStartIso,
  weekResetLabel: weekInfo.weekResetLabel,
  weeklySpendUsd,
  weeklyCapEnabled: spendCfg.weeklyCapEnabled,
  weeklyCapAmount: spendCfg.weeklyCapAmount,
  weeklyCapUsd: spendCfg.weeklyCapUsd,
  weeklyRemainingUsd,
  weeklySpendPct,
  weeklyCapReached,
  nextMilestoneUsd,
  notifiedMilestonesUsd,
  activeSpendAlerts
 };
}
