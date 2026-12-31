// AI usage ledger persistence, budget configuration, and summary builders.
// Re-exports pricing/currency helpers and weekly spend-cap controls for full backward compatibility.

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
  type RecordStore,
} from '../shared/contracts.js';
import {
  DEFAULT_AI_CURRENCY,
  DEFAULT_INR_PER_USD,
  MAX_INR_PER_USD,
  MAX_WEEKLY_CAP_AMOUNT,
  MIN_INR_PER_USD,
  MIN_WEEKLY_CAP_INR,
  MIN_WEEKLY_CAP_USD,
  estimateAiUsageCostUsd,
  formatCurrencyAmount,
  getModelContextWindow,
  getNextSpendMilestoneUsd,
  normalizeCurrency,
  normalizeTier,
  normalizeUsage,
  roundMoney,
  roundUsd,
  safeNonNegFloat,
  safeNonNegInt,
  type ExtendedAiUsage,
} from './ai-usage-pricing.js';
import {
  AI_USAGE_BUDGET_ID,
  AI_USAGE_BUDGET_KIND,
  AI_USAGE_DAILY_KIND,
  AI_USAGE_LAST_TURN_ID,
  AI_USAGE_META_KIND,
  AI_USAGE_MONTHLY_KIND,
  AI_USAGE_SPEND_ALERTS_ID,
  AI_USAGE_WEEKLY_KIND,
  EPSILON,
  MAX_DAILY_BUCKETS,
  MAX_MONTHLY_BUCKETS,
  MAX_WEEKLY_BUCKETS,
  collectActiveReservations,
  entryKey,
  getLocalWeekInfo,
  normalizeMilestonesList,
  readStoredBudget,
  readStoredSpendAlerts,
  readWeeklyBucket,
  reconcileWeeklySpendCap,
  resolveSpendConfig,
  safeTimeZone,
  sanitizeLabel,
  utcPeriodKeys,
  type LastTurnUsageRecord,
  type LocalWeekInfo,
  type RecordAiUsageResult,
  type UsageBucketEntry,
  type UsageBucketRecord,
} from './ai-usage-spend.js';

export {
  BASE_SPEND_MILESTONES_USD,
  DEFAULT_AI_CURRENCY,
  DEFAULT_INR_PER_USD,
  MAX_INR_PER_USD,
  MAX_WEEKLY_CAP_AMOUNT,
  MIN_INR_PER_USD,
  MIN_WEEKLY_CAP_INR,
  MIN_WEEKLY_CAP_USD,
  SPEND_MILESTONE_STEP_AFTER_100_USD,
  detectCrossedSpendMilestones,
  estimateAiUsageCostUsd,
  formatCurrencyAmount,
  getDefaultAiUsageBudget,
  getModelContextWindow,
  getModelPricingUsdPerMillion,
  getNextSpendMilestoneUsd,
  type ExtendedAiUsage,
  type ModelPricingUsdPerMillion,
} from './ai-usage-pricing.js';

export {
  AI_USAGE_BUDGET_ID,
  AI_USAGE_BUDGET_KIND,
  AI_USAGE_DAILY_KIND,
  AI_USAGE_LAST_TURN_ID,
  AI_USAGE_META_KIND,
  AI_USAGE_MONTHLY_KIND,
  AI_USAGE_SPEND_ALERTS_ID,
  AI_USAGE_WEEKLY_KIND,
  DEFAULT_RESERVATION_TTL_MS,
  MAX_DAILY_BUCKETS,
  MAX_MONTHLY_BUCKETS,
  MAX_SPEND_ALERTS,
  MAX_WEEKLY_BUCKETS,
  assertWithinWeeklySpendCap,
  dismissSpendAlerts,
  getLocalWeekInfo,
  getLocalWeekKey,
  reconcileWeeklySpendCap,
  reserveWeeklySpendCap,
  resetWeeklySpend,
  type LocalWeekInfo,
  type ReconcileWeeklySpendCapOptions,
  type ReconcileWeeklySpendCapResult,
  type RecordAiUsageResult,
  type ReserveWeeklySpendCapOptions,
  type ReserveWeeklySpendCapResult,
  type ResetWeeklySpendResult,
} from './ai-usage-spend.js';

export const MAX_DAILY_REQUEST_LIMIT = 1_000_000;
export const MAX_MONTHLY_TOKEN_LIMIT = 1_000_000_000;
export const MIN_CONTEXT_WINDOW_OVERRIDE = 1_000;
export const MAX_CONTEXT_WINDOW_OVERRIDE = 10_000_000;
export const AI_USAGE_NOTE =
  'Tracked from provider token responses; exact billing balance lives in your provider console.';

function clampPct(used: number, limit: number): number {
  if (!Number.isFinite(used) || used <= 0 || !Number.isFinite(limit) || limit <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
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

