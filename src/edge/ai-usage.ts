import {
 AppError,
 type AiBillingTier,
 type AiProviderUsageRow,
 type AiUsage,
 type AiUsageBudget,
 type AiUsageSummary,
 type Clock,
 type RecordStore
} from '../shared/contracts.js';

export const AI_USAGE_DAILY_KIND = 'ai_usage_daily';
export const AI_USAGE_MONTHLY_KIND = 'ai_usage_monthly';
export const AI_USAGE_BUDGET_KIND = 'ai_usage_budget';
export const AI_USAGE_META_KIND = 'ai_usage_meta';
export const AI_USAGE_BUDGET_ID = 'owner';
export const AI_USAGE_LAST_TURN_ID = 'last_turn';

export const MAX_DAILY_BUCKETS = 45;
export const MAX_MONTHLY_BUCKETS = 24;
const MAX_ENTRIES_PER_BUCKET = 60;

export const MAX_DAILY_REQUEST_LIMIT = 1_000_000;
export const MAX_MONTHLY_TOKEN_LIMIT = 1_000_000_000;
export const MIN_CONTEXT_WINDOW_OVERRIDE = 1_000;
export const MAX_CONTEXT_WINDOW_OVERRIDE = 10_000_000;

export const AI_USAGE_NOTE =
 'Tracked from provider token responses; exact billing balance lives in your provider console.';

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

function sanitizeLabel(value: unknown, fallback = 'unknown'): string {
 if (typeof value !== 'string') return fallback;
 const trimmed = value.trim();
 if (!trimmed || /[\r\n\0|]/.test(trimmed)) return fallback;
 return SAFE_ID_RE.test(trimmed) ? trimmed : trimmed.replace(/[^-A-Za-z0-9_./:]/g, '_').slice(0, 100) || fallback;
}

function normalizeTier(tier: unknown): AiBillingTier {
 return tier === 'byok_payg' ? 'byok_payg' : 'free';
}

function safeNonNegInt(value: unknown): number {
 return typeof value === 'number' && Number.isFinite(value) && value > 0
  ? Math.floor(value)
  : 0;
}

function normalizeUsage(usage?: AiUsage): {
 promptTokens: number;
 completionTokens: number;
 thoughtsTokens: number;
 totalTokens: number;
} {
 if (!usage || typeof usage !== 'object') {
  return { promptTokens: 0, completionTokens: 0, thoughtsTokens: 0, totalTokens: 0 };
 }
 const promptTokens = safeNonNegInt(usage.promptTokens);
 const completionTokens = safeNonNegInt(usage.completionTokens);
 const thoughtsTokens = safeNonNegInt(usage.thoughtsTokens);
 const rawTotal = safeNonNegInt(usage.totalTokens);
 const totalTokens = rawTotal > 0 ? rawTotal : promptTokens + completionTokens + thoughtsTokens;
 return { promptTokens, completionTokens, thoughtsTokens, totalTokens };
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
 return {
  dailyRequestLimit,
  monthlyTokenLimit,
  ...(contextWindowOverride !== undefined ? { contextWindowOverride } : {})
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
 if (raw.contextWindowOverride === undefined || raw.contextWindowOverride === null || raw.contextWindowOverride === '') {
  contextWindowOverride = undefined;
 } else {
  contextWindowOverride = parseBoundedInt(
   raw.contextWindowOverride,
   'Context window override',
   MIN_CONTEXT_WINDOW_OVERRIDE,
   MAX_CONTEXT_WINDOW_OVERRIDE
  );
 }

 const next: AiUsageBudget = {
  dailyRequestLimit,
  monthlyTokenLimit,
  ...(contextWindowOverride !== undefined ? { contextWindowOverride } : {})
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
 const rows = store.list<UsageBucketRecord>(kind);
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

export function recordAiUsageEvent(
 store: RecordStore,
 clock: Clock,
 event: {
  provider: string;
  model: string;
  tier: AiBillingTier;
  usage?: AiUsage;
  status?: 'ok' | '429' | '503' | 'error';
 }
): void {
 const { dateKey, monthKey } = utcPeriodKeys(clock);
 const provider = sanitizeLabel(event.provider, 'unknown');
 const model = sanitizeLabel(event.model, 'unknown');
 const tier = normalizeTier(event.tier);
 const status =
  event.status === '429' || event.status === '503' || event.status === 'error'
   ? event.status
   : 'ok';
 const normalizedUsage = normalizeUsage(event.usage);

 // Stores only aggregate numeric counters and provider/model identifiers — never prompts, emails, or secrets.
 store.atomic(() => {
  updateBucket(store, AI_USAGE_DAILY_KIND, dateKey, provider, model, tier, normalizedUsage, status);
  updateBucket(store, AI_USAGE_MONTHLY_KIND, monthKey, provider, model, tier, normalizedUsage, status);
  pruneBuckets(store, AI_USAGE_DAILY_KIND, MAX_DAILY_BUCKETS, dateKey);
  pruneBuckets(store, AI_USAGE_MONTHLY_KIND, MAX_MONTHLY_BUCKETS, monthKey);

  if (event.usage) {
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
 });
}

export function buildAiUsageSummary(
 store: RecordStore,
 clock: Clock,
 opts: {
  provider: string;
  model: string;
  tier: AiBillingTier;
  lastTurnUsage?: AiUsage;
 }
): AiUsageSummary {
 const { dateKey, monthKey } = utcPeriodKeys(clock);
 const activeProvider = sanitizeLabel(opts.provider, 'unknown');
 const activeModel = sanitizeLabel(opts.model, 'unknown');
 const activeTier = normalizeTier(opts.tier);

 const budget = readStoredBudget(store, activeTier, activeProvider);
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
  note: AI_USAGE_NOTE
 };
}
