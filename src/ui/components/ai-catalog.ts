// Pure AI provider catalog, usage formatting helpers, and shared AI UI types.
// Zero DOM mutations, zero innerHTML/eval, zero circular imports back to main.ts.

import type {
  AgentPendingAction,
  AiCurrency,
  AiKeyPoolEntryMeta,
  AiUsageSummary,
  ChatMessage,
  Settings,
  UiState,
} from '../../shared/contracts.js';
import { formatCount } from './dom-helpers.js';

export type AiProviderId =
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'groq'
  | 'openrouter'
  | 'deepseek'
  | 'mistral'
  | 'xai'
  | 'together'
  | 'fireworks'
  | 'custom';

export type AiBillingTier = 'free' | 'byok_payg';

export type AiProviderInfoLike = {
  id: AiProviderId;
  label: string;
  defaultModel: string;
  models: string[];
  keyProperty: string;
  configured: boolean;
  supportsFreeTier: boolean;
  requiresBaseUrl?: boolean;
};

export type AiStatusLike = {
  provider: AiProviderId;
  model: string;
  tier: AiBillingTier;
  configured: boolean;
  freePlanConfirmed: boolean;
  paygConfirmed: boolean;
  availableModels: string[];
  configuredProviders: AiProviderId[];
  managedPaygAvailable: false;
  providers?: AiProviderInfoLike[];
  customBaseUrlConfigured?: boolean;
};

export type ToolTraceLike = {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  status: 'ok' | 'error' | 'needs_confirmation';
};

export type AiUsageSummaryLike = AiUsageSummary;

export type UiStateWithUsage = UiState & {
  aiUsage?: AiUsageSummaryLike;
};

export type AgentUsageMetaLike = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  thoughtsTokens?: number;
};

export type AgentMetaLike = {
  provider: string;
  model: string;
  mode: 'live' | 'demo';
  usage?: AgentUsageMetaLike;
};

export type SettingsWithAi = Omit<Settings, 'aiProvider'> & {
  aiProvider?: AiProviderId;
  aiModel?: string;
  aiBillingTier?: AiBillingTier;
  aiAutoExtract?: boolean;
  strictQuarantineReader?: boolean;
};

export type MessageWithAgent = ChatMessage & {
  toolTraces?: ToolTraceLike[];
  pendingActions?: AgentPendingAction[];
  agentMeta?: AgentMetaLike;
};

export type AccountWithProvider = UiState['accounts'][number] & {
  region?: string;
  zohoRegion?: string;
  draftOnly?: boolean;
};

export type AppWithAi = UiState['app'] & {
  ai?: AiStatusLike;
};

export interface UiProviderCatalogEntry {
  id: AiProviderId;
  label: string;
  shortLabel: string;
  keyProperty: string;
  prefix: string;
  defaultModel: string;
  models: string[];
  supportsFreeTier: boolean;
  requiresBaseUrl?: boolean;
  hint: string;
}

export const ZOHO_DATACENTERS: { value: string; label: string }[] = [
  { value: 'zoho.in', label: 'India (zoho.in)' },
  { value: 'zoho.com', label: 'US / Global (zoho.com)' },
  { value: 'zoho.eu', label: 'Europe (zoho.eu)' },
  { value: 'zoho.com.au', label: 'Australia (zoho.com.au)' },
  { value: 'zoho.jp', label: 'Japan (zoho.jp)' },
  { value: 'zoho.sa', label: 'Saudi Arabia (zoho.sa)' },
  { value: 'zohocloud.ca', label: 'Canada (zohocloud.ca)' },
];

export const AI_PROVIDER_FALLBACK_CATALOG: UiProviderCatalogEntry[] = [
  {
    id: 'gemini',
    label: 'Google Gemini',
    shortLabel: 'Gemini',
    keyProperty: 'GEMINI_API_KEY',
    prefix: 'GEMINI',
    defaultModel: 'gemini-3.8-flash',
    models: ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
    supportsFreeTier: true,
    hint: 'Google AI Studio key (x-goog-api-key header only)',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    shortLabel: 'OpenAI',
    keyProperty: 'OPENAI_API_KEY',
    prefix: 'OPENAI',
    defaultModel: 'gpt-6.2-sol',
    models: ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.3-astra'],
    supportsFreeTier: false,
    hint: 'OpenAI Platform API key (Bearer header only)',
  },
  {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    shortLabel: 'Claude',
    keyProperty: 'ANTHROPIC_API_KEY',
    prefix: 'ANTHROPIC',
    defaultModel: 'claude-sonnet-5-5',
    models: ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-fable-5-2'],
    supportsFreeTier: false,
    hint: 'Anthropic Console key (x-api-key header only)',
  },
  {
    id: 'groq',
    label: 'Groq',
    shortLabel: 'Groq',
    keyProperty: 'GROQ_API_KEY',
    prefix: 'GROQ',
    defaultModel: 'openai/gpt-oss-120b',
    models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
    supportsFreeTier: true,
    hint: 'Groq Cloud API key (fast inference, free tier available)',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter (100+ models)',
    shortLabel: 'OpenRouter',
    keyProperty: 'OPENROUTER_API_KEY',
    prefix: 'OPENROUTER',
    defaultModel: 'google/gemini-3.8-flash',
    models: ['google/gemini-3.8-flash', 'anthropic/claude-sonnet-5-5', 'openai/gpt-6.2-sol', 'openai/gpt-oss-120b:free'],
    supportsFreeTier: true,
    hint: 'OpenRouter key (free & paid models via one API)',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    shortLabel: 'DeepSeek',
    keyProperty: 'DEEPSEEK_API_KEY',
    prefix: 'DEEPSEEK',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    supportsFreeTier: false,
    hint: 'DeepSeek Platform API key (Bearer header only)',
  },
  {
    id: 'mistral',
    label: 'Mistral',
    shortLabel: 'Mistral',
    keyProperty: 'MISTRAL_API_KEY',
    prefix: 'MISTRAL',
    defaultModel: 'mistral-small-latest',
    models: ['mistral-small-latest', 'mistral-large-latest'],
    supportsFreeTier: true,
    hint: 'Mistral La Plateforme API key (free tier available)',
  },
  {
    id: 'xai',
    label: 'xAI (Grok)',
    shortLabel: 'xAI',
    keyProperty: 'XAI_API_KEY',
    prefix: 'XAI',
    defaultModel: 'grok-3-mini',
    models: ['grok-3-mini', 'grok-3'],
    supportsFreeTier: false,
    hint: 'xAI API key (Bearer header only)',
  },
  {
    id: 'together',
    label: 'Together AI',
    shortLabel: 'Together',
    keyProperty: 'TOGETHER_API_KEY',
    prefix: 'TOGETHER',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    models: ['meta-llama/Llama-3.3-70B-Instruct-Turbo'],
    supportsFreeTier: false,
    hint: 'Together AI API key (Bearer header only)',
  },
  {
    id: 'fireworks',
    label: 'Fireworks AI',
    shortLabel: 'Fireworks',
    keyProperty: 'FIREWORKS_API_KEY',
    prefix: 'FIREWORKS',
    defaultModel: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
    models: ['accounts/fireworks/models/llama-v3p3-70b-instruct'],
    supportsFreeTier: false,
    hint: 'Fireworks AI API key (Bearer header only)',
  },
  {
    id: 'custom',
    label: 'Custom (OpenAI-compatible)',
    shortLabel: 'Custom',
    keyProperty: 'AI_API_KEY',
    prefix: 'AI',
    defaultModel: '',
    models: [],
    supportsFreeTier: true,
    requiresBaseUrl: true,
    hint: 'Any HTTPS OpenAI-compatible API endpoint (SSRF-guarded)',
  },
];

export const AGENT_STARTER_PROMPTS = [
  'Summarize my Classroom & Gmail',
  'Add upcoming deadlines to Calendar',
  'What needs my review?',
  'Draft a reply to the latest email',
];

export const MODEL_ID_PATTERN = /^[-A-Za-z0-9_/.:]{1,120}$/;

export const AI_USAGE_HONEST_NOTE =
  'Tracked from provider token responses; exact billing balance lives in your provider console.';

export function resolveProviderCatalog(ai?: AiStatusLike): UiProviderCatalogEntry[] {
  const byId = new Map<AiProviderId, AiProviderInfoLike>();
  (ai?.providers ?? []).forEach(p => byId.set(p.id, p));
  return AI_PROVIDER_FALLBACK_CATALOG.map(base => {
    const server = byId.get(base.id);
    if (!server) return base;
    return {
      ...base,
      label: server.label || base.label,
      keyProperty: server.keyProperty || base.keyProperty,
      defaultModel: server.defaultModel ?? base.defaultModel,
      models: Array.isArray(server.models) && server.models.length ? server.models : base.models,
      supportsFreeTier:
        typeof server.supportsFreeTier === 'boolean'
          ? server.supportsFreeTier
          : base.supportsFreeTier,
      requiresBaseUrl: server.requiresBaseUrl ?? base.requiresBaseUrl,
    };
  });
}

export function getCatalogEntry(id: string | undefined, ai?: AiStatusLike): UiProviderCatalogEntry {
  const list = resolveProviderCatalog(ai);
  return list.find(p => p.id === id) ?? list[0];
}

export function buildPropertySpecsFor(
  entry: UiProviderCatalogEntry,
  tier: AiBillingTier
): { name: string; display: string; description: string }[] {
  const specs: { name: string; display: string; description: string }[] = [
    {
      name: entry.keyProperty,
      display: entry.keyProperty,
      description: entry.hint,
    },
  ];
  if (entry.requiresBaseUrl || entry.id === 'custom') {
    specs.push({
      name: 'AI_BASE_URL',
      display: 'AI_BASE_URL',
      description: 'Required HTTPS base URL (e.g. https://api.example.com/v1; private/loopback IPs blocked)',
    });
  }
  const modelProp = entry.id === 'custom' ? 'AI_MODEL' : `${entry.prefix}_MODEL`;
  const tierProp = entry.id === 'custom' ? 'AI_BILLING_TIER' : `${entry.prefix}_BILLING_TIER`;
  const confirmProp =
    tier === 'byok_payg'
      ? entry.id === 'custom'
        ? 'AI_PAYG_CONFIRMED'
        : `${entry.prefix}_PAYG_CONFIRMED`
      : entry.id === 'custom'
        ? 'AI_FREE_PLAN_CONFIRMED'
        : `${entry.prefix}_FREE_PLAN_CONFIRMED`;
  specs.push(
    {
      name: modelProp,
      display: modelProp,
      description: entry.defaultModel
        ? `Optional default model, e.g. ${entry.defaultModel}`
        : 'Model ID supported by your endpoint',
    },
    {
      name: tierProp,
      display: tierProp,
      description: "Billing mode: 'free' or 'byok_payg' (zero silent paid fallback)",
    },
    {
      name: confirmProp,
      display: `${confirmProp}='true'`,
      description:
        tier === 'byok_payg'
          ? `Required explicit confirmation for personal BYOK pay-as-you-go on ${entry.shortLabel}`
          : `Required explicit confirmation for free-tier calls on ${entry.shortLabel}`,
    }
  );
  if (entry.keyProperty !== 'AI_API_KEY') {
    specs.push({
      name: 'AI_API_KEY',
      display: 'AI_API_KEY',
      description: 'Optional unified fallback API key used if the provider-specific key is unset',
    });
  }
  const poolProp = entry.id === 'custom' ? 'AI_API_KEYS' : `${entry.prefix}_API_KEYS`;
  specs.push(
    {
      name: poolProp,
      display: poolProp,
      description: 'Optional comma-separated backup keys for automatic 429/503 quota failover (same billing tier only)',
    },
    {
      name: 'AI_FALLBACK_PROVIDERS',
      display: 'AI_FALLBACK_PROVIDERS',
      description: 'Optional comma-separated failover provider IDs (e.g. openrouter,groq) matching your confirmed billing tier',
    }
  );
  return specs;
}

export function tierLabel(tier?: AiBillingTier): string {
  return tier === 'byok_payg' ? 'BYOK pay-as-you-go' : 'Free tier';
}

export function getAiStatus(s: UiState): AiStatusLike | undefined {
  return (s.app as AppWithAi).ai;
}

export function getAiSettings(s: UiState): SettingsWithAi {
  return s.settings as SettingsWithAi;
}

export function getAiKeyMetaList(s: UiState): AiKeyPoolEntryMeta[] {
  const ai = getAiStatus(s);
  const catalog = resolveProviderCatalog(ai);
  if (Array.isArray(s.aiKeyMeta) && s.aiKeyMeta.length) {
    const byId = new Map<AiProviderId, AiKeyPoolEntryMeta>();
    s.aiKeyMeta.forEach(entry => byId.set(entry.provider, entry));
    return catalog.map(c => {
      const found = byId.get(c.id);
      if (found) return found;
      return {
        provider: c.id,
        configured: false,
        keyCount: 0,
        tier: 'free',
        baseUrlConfigured: false,
        source: 'none',
        freePlanConfirmed: false,
        paygConfirmed: false,
      };
    });
  }
  const configuredSet = new Set<AiProviderId>(ai?.configuredProviders ?? []);
  (ai?.providers ?? []).forEach(pv => {
    if (pv.configured) configuredSet.add(pv.id);
  });
  if (configuredSet.size === 0 && s.app.aiConfigured && ai?.provider) {
    configuredSet.add(ai.provider);
  }
  return catalog.map(c => {
    const isConfigured = configuredSet.has(c.id);
    return {
      provider: c.id,
      configured: isConfigured,
      keyCount: isConfigured ? 1 : 0,
      tier: ai?.provider === c.id ? ai.tier : 'free',
      model: ai?.provider === c.id ? ai.model : undefined,
      baseUrlConfigured: c.id === 'custom' ? Boolean(ai?.customBaseUrlConfigured) : false,
      source: isConfigured ? 'server_env' : 'none',
      freePlanConfirmed: ai?.provider === c.id ? ai.freePlanConfirmed : false,
      paygConfirmed: ai?.provider === c.id ? ai.paygConfirmed : false,
    };
  });
}

export function splitApiKeysInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  raw
    .split(/[\r\n,]+/)
    .map(part => part.trim())
    .filter(Boolean)
    .forEach(part => {
      if (!seen.has(part)) {
        seen.add(part);
        out.push(part);
      }
    });
  return out;
}

export function isAiLiveConfigured(s: UiState): boolean {
  const ai = getAiStatus(s);
  return Boolean(ai ? ai.configured : s.app.aiConfigured);
}

export function agentStatusSummary(
  s: UiState
): { label: string; tone: 'teal' | 'purple' | 'amber'; dot: 'emerald' | 'violet' | 'amber' } {
  const ai = getAiStatus(s);
  const cfg = getAiSettings(s);
  const provider = ai?.provider || cfg.aiProvider || 'gemini';
  const entry = getCatalogEntry(provider, ai);
  const model = ai?.model || cfg.aiModel || entry.defaultModel || 'custom';
  const tier = ai?.tier || cfg.aiBillingTier || 'free';
  if (s.app.mode === 'demo') {
    return {
      label: ai?.configured
        ? `${entry.shortLabel} · ${model} · Demo simulation`
        : 'Demo simulation · Preview agent',
      tone: 'purple',
      dot: 'violet',
    };
  }
  if (isAiLiveConfigured(s)) {
    return {
      label: `${entry.shortLabel} · ${model} · ${tierLabel(tier)}`,
      tone: 'teal',
      dot: 'emerald',
    };
  }
  return { label: 'Setup required · BYOK key', tone: 'amber', dot: 'amber' };
}

export function availableModelsFor(provider: AiProviderId, ai?: AiStatusLike): string[] {
  if (ai && ai.provider === provider && ai.availableModels.length) {
    return ai.availableModels;
  }
  return [...getCatalogEntry(provider, ai).models];
}

export function getAiUsage(s: UiState): AiUsageSummaryLike | undefined {
  return (s as UiStateWithUsage).aiUsage;
}

export function getDemoPreviewUsage(): AiUsageSummaryLike {
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  return {
    dateKey: today,
    monthKey: month,
    weekKey: `${today.slice(0, 4)}-W01`,
    weekStartIso: `${today}T00:00:00.000Z`,
    weekResetLabel: 'Demo sample · resets weekly on live servers',
    activeProvider: 'gemini',
    activeModel: 'gemini-3.8-flash',
    activeTier: 'free',
    requestsToday: 6,
    requestsMonth: 18,
    tokensToday: 9420,
    tokensMonth: 42500,
    lastPromptTokens: 1240,
    lastCompletionTokens: 680,
    lastTurnTokens: 1920,
    dailyRequestLimit: 25,
    monthlyTokenLimit: 250000,
    contextWindowLimit: 128000,
    dailyRequestPct: 24,
    monthlyTokenPct: 17,
    contextPct: 1.5,
    currency: 'INR',
    inrPerUsd: 85,
    weeklySpendUsd: 0,
    weeklyCapEnabled: false,
    weeklyCapAmount: null,
    weeklyCapUsd: null,
    weeklyRemainingUsd: null,
    weeklySpendPct: 0,
    weeklyCapReached: false,
    nextMilestoneUsd: 1,
    notifiedMilestonesUsd: [],
    activeSpendAlerts: [],
    budget: {
      dailyRequestLimit: 25,
      monthlyTokenLimit: 250000,
      contextWindowOverride: undefined,
      currency: 'INR',
      inrPerUsd: 85,
      weeklySpendCapEnabled: false,
      weeklySpendCapAmount: undefined,
    },
    providers: [
      {
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        tier: 'free',
        requestsToday: 6,
        tokensToday: 9420,
        requestsMonth: 18,
        tokensMonth: 42500,
        promptTokensMonth: 28900,
        completionTokensMonth: 13600,
        thoughtsTokensMonth: 0,
        errors429Today: 0,
        errors503Today: 0,
      },
    ],
    note: AI_USAGE_HONEST_NOTE,
  };
}

export function clampedPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function formatPctLabel(value: number): string {
  const safe = clampedPct(value);
  if (safe > 0 && safe < 1) return '<1%';
  return `${Math.round(safe)}%`;
}

export function formatTokensCompact(value: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  if (safe < 1000) return formatCount(safe);
  if (safe < 1_000_000) {
    const k = safe / 1000;
    const digits = k >= 100 || safe % 1000 === 0 ? 0 : 1;
    return `${k.toFixed(digits)}k`;
  }
  const m = safe / 1_000_000;
  const digits = m >= 10 || safe % 1_000_000 === 0 ? 0 : 1;
  return `${m.toFixed(digits)}M`;
}

export function formatSpendAmount(amountUsd: number, currency: AiCurrency, inrPerUsd: number): string {
  const safeUsd = Number.isFinite(amountUsd) ? Math.max(0, amountUsd) : 0;
  const fx = Number.isFinite(inrPerUsd) && inrPerUsd > 0 ? inrPerUsd : 85;
  if (currency === 'INR') {
    const inr = safeUsd * fx;
    if (inr === 0) return '₹0';
    if (inr >= 10) return `₹${formatCount(Math.round(inr))}`;
    return `₹${inr.toFixed(2)}`;
  }
  return `$${safeUsd.toFixed(2)}`;
}

export function formatCapAmount(amount: number, currency: AiCurrency): string {
  const safe = Number.isFinite(amount) ? Math.max(0, amount) : 0;
  if (currency === 'INR') {
    return `₹${formatCount(Math.round(safe))}`;
  }
  return safe % 1 === 0 ? `$${formatCount(safe)}` : `$${safe.toFixed(2)}`;
}

export function formatMilestoneText(milestoneUsd: number, currency: AiCurrency, inrPerUsd: number): string {
  const safeUsd = Number.isFinite(milestoneUsd) ? Math.max(0, milestoneUsd) : 1;
  const fx = Number.isFinite(inrPerUsd) && inrPerUsd > 0 ? inrPerUsd : 85;
  if (currency === 'INR') {
    return `$${formatCount(safeUsd)} (≈ ₹${formatCount(Math.round(safeUsd * fx))})`;
  }
  return `$${formatCount(safeUsd)}`;
}

export function shortModelLabel(s: UiState): string {
  const ai = getAiStatus(s);
  const cfg = getAiSettings(s);
  if (s.app.mode === 'demo') return 'Demo';
  if (!isAiLiveConfigured(s)) return 'Setup AI';
  const provider = ai?.provider || cfg.aiProvider || 'gemini';
  const model = (ai?.model || cfg.aiModel || getCatalogEntry(provider, ai).defaultModel || '').trim();
  if (!model) return getCatalogEntry(provider, ai).shortLabel;
  const cleaned = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model;
  const compact = cleaned
    .replace(/^gemini-([0-9.]+)-.*$/i, 'Gemini $1')
    .replace(/^gpt-([0-9.]+).*$/i, 'GPT-$1')
    .replace(/^claude-[a-z]+-([0-9]+)-([0-9]+)$/i, 'Claude $1.$2')
    .replace(/:free$/i, '');
  return compact.length > 16 ? `${compact.slice(0, 15)}…` : compact;
}
