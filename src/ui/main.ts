import type {
  AgentPendingAction,
  AiCurrency,
  AiKeyPoolEntryMeta,
  AiSpendAlert,
  AiUsageBudget,
  AiUsageSummary,
  Capability,
  Category,
  ChatMessage,
  Conversation,
  Due,
  ReplyDraft,
  RoutineFrequency,
  RoutineRunHistoryEntry,
  ScheduledRoutine,
  Settings,
  Task,
  UiState,
} from '../shared/contracts';
import { renderConfirmAgentActionBody } from './components/action-cards.js';
import { openCommandPalette } from './components/command-palette.js';
import {
  closeActiveComposerOverlay,
  openAccountsPopover,
  openMobilePulseSheet,
  openPromptsPopover,
  renderAccountsPopoverTrigger,
} from './components/composer-popovers.js';
import { appendMarkdownContent, safeHttpsUrl } from './components/markdown.js';
import {
  buildUiCacheScopeKey,
  clearUiStateSnapshot,
  loadUiStateSnapshot,
  saveUiStateSnapshot,
} from './components/swr-cache.js';
import {
  VOICE_INACTIVITY_TIMEOUT_MS,
  appendFormattedTranscript,
  formatVoiceTranscript,
} from './components/voice-format.js';
import { googleMark, icon, momentumRing, orbitMark, type IconName } from './icons.js';
import { call, getNativeBridge, safeUuid, streamAgent } from './rpc-client.js';
import { renderActivityView, renderRoutingView } from './views/activity-routing.js';
import { renderSetupChecklistCard } from './views/setup-checklist.js';

type AiProviderId =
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
type AiBillingTier = 'free' | 'byok_payg';
type AiProviderInfoLike = {
  id: AiProviderId;
  label: string;
  defaultModel: string;
  models: string[];
  keyProperty: string;
  configured: boolean;
  supportsFreeTier: boolean;
  requiresBaseUrl?: boolean;
};
type AiStatusLike = {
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
type ToolTraceLike = {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  status: 'ok' | 'error' | 'needs_confirmation';
};
type AiUsageSummaryLike = AiUsageSummary;
type UiStateWithUsage = UiState & {
  aiUsage?: AiUsageSummaryLike;
};
type AgentUsageMetaLike = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  thoughtsTokens?: number;
};
type AgentMetaLike = {
  provider: string;
  model: string;
  mode: 'live' | 'demo';
  usage?: AgentUsageMetaLike;
};
type SettingsWithAi = Omit<Settings, 'aiProvider'> & {
  aiProvider?: AiProviderId;
  aiModel?: string;
  aiBillingTier?: AiBillingTier;
  aiAutoExtract?: boolean;
  strictQuarantineReader?: boolean;
};
type MessageWithAgent = ChatMessage & {
  toolTraces?: ToolTraceLike[];
  pendingActions?: AgentPendingAction[];
  agentMeta?: AgentMetaLike;
};
type AccountWithProvider = UiState['accounts'][number] & {
  region?: string;
  zohoRegion?: string;
  draftOnly?: boolean;
};

const ZOHO_DATACENTERS: { value: string; label: string }[] = [
  { value: 'zoho.in', label: 'India (zoho.in)' },
  { value: 'zoho.com', label: 'US / Global (zoho.com)' },
  { value: 'zoho.eu', label: 'Europe (zoho.eu)' },
  { value: 'zoho.com.au', label: 'Australia (zoho.com.au)' },
  { value: 'zoho.jp', label: 'Japan (zoho.jp)' },
  { value: 'zoho.sa', label: 'Saudi Arabia (zoho.sa)' },
  { value: 'zohocloud.ca', label: 'Canada (zohocloud.ca)' },
];
type AppWithAi = UiState['app'] & {
  ai?: AiStatusLike;
};

interface UiProviderCatalogEntry {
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

const AI_PROVIDER_FALLBACK_CATALOG: UiProviderCatalogEntry[] = [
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

const AGENT_STARTER_PROMPTS = [
  'Summarize my Classroom & Gmail',
  'Add upcoming deadlines to Calendar',
  'What needs my review?',
  'Draft a reply to the latest email',
];
const MODEL_ID_PATTERN = /^[-A-Za-z0-9_/.:]{1,120}$/;

function resolveProviderCatalog(ai?: AiStatusLike): UiProviderCatalogEntry[] {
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
      supportsFreeTier: typeof server.supportsFreeTier === 'boolean' ? server.supportsFreeTier : base.supportsFreeTier,
      requiresBaseUrl: server.requiresBaseUrl ?? base.requiresBaseUrl,
    };
  });
}

function getCatalogEntry(id: string | undefined, ai?: AiStatusLike): UiProviderCatalogEntry {
  const list = resolveProviderCatalog(ai);
  return list.find(p => p.id === id) ?? list[0];
}

function buildPropertySpecsFor(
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
      description: entry.defaultModel ? `Optional default model, e.g. ${entry.defaultModel}` : 'Model ID supported by your endpoint',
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

const categoryLabels: Record<Category, string> = {
  assignment: 'Assignment',
  book_return: 'Book return',
  exam: 'Exam',
  interview: 'Interview',
  meeting: 'Meeting',
  other: 'Needs category',
};

const reminderScheduleText: Partial<Record<Category, string>> = {
  exam: '14 exam reminders (8:00 AM & 8:00 PM IST, 7 days prior)',
  assignment: '4 assignment reminders (9:00 AM & 9:00 PM IST, day before & due day)',
  book_return: '4 book return reminders (8:00 AM & 6:00 PM IST, day before & due day)',
  interview: '2 interview reminders (8:00 PM IST evening before & 8:00 AM IST day of)',
  meeting: '2 meeting reminders (8:00 PM IST evening before & 8:00 AM IST day of)',
};

type View = 'Dashboard' | 'Tasks' | 'Chat' | 'Replies' | 'Routines' | 'Accounts' | 'Routing' | 'Activity' | 'Settings';
const views: View[] = ['Dashboard', 'Tasks', 'Chat', 'Replies', 'Routines', 'Accounts', 'Routing', 'Activity', 'Settings'];
const viewIcons: Record<View, IconName> = {
  Dashboard: 'dashboard',
  Tasks: 'tasks',
  Chat: 'spark',
  Replies: 'replies',
  Routines: 'clock',
  Accounts: 'accounts',
  Routing: 'routing',
  Activity: 'activity',
  Settings: 'settings',
};
const viewEyebrows: Record<View, string> = {
  Dashboard: 'Your daily briefing',
  Tasks: 'Official deadlines · separate personal plans',
  Chat: 'AI assistant · saved privately across devices',
  Replies: 'Your words · explicit exact-version send',
  Routines: 'Background schedule · drafts only · optional Calendar',
  Accounts: 'Explicit grants · safe defaults',
  Routing: 'Overrides → priority rules → account defaults',
  Activity: 'Workspace log · no credentials shown',
  Settings: 'AI keys · spending caps · workspace · session',
};
const viewHeadings: Record<View, string> = {
  Dashboard: 'Today',
  Tasks: 'Task Triage',
  Chat: 'Ask AI',
  Replies: 'Drafts',
  Routines: 'Schedule',
  Accounts: 'Accounts',
  Routing: 'Routing Rules',
  Activity: 'Activity Log',
  Settings: 'Settings',
};

function parseHashView(rawHash: string): View {
  const clean = rawHash.replace(/^#/, '');
  if (clean === 'ScheduledTasks') return 'Routines';
  return views.includes(clean as View) ? (clean as View) : 'Chat';
}

type SettingsTab = 'ai' | 'usage' | 'workspace' | 'session';
interface SettingsAiDraft {
  provider: AiProviderId;
  model: string;
  customModel: string;
  tier: AiBillingTier;
  enabled: boolean;
  consent: boolean;
  autoExtract: boolean;
}

let state: UiState | undefined;
let view: View = parseHashView(location.hash);
let settingsTab: SettingsTab = 'ai';
let settingsAiDraft: SettingsAiDraft | null = null;
let notice = '';
let noticeAction: { label: string; run: () => void } | null = null;
let problem = '';
let problemCode = '';
const LAST_ACTOR_STORAGE_KEY = 'orbitdesk_last_actor';
let swrSyncing = false;
let stateEpoch = 0;
let sessionExpired = false;
let busy = false;
let taskFilter = 'open';
let selectedTask = '';
let selectedDay = '';
let selectedChat = '';
let preferNewChat = true;
let signInLoginHint = '';
const PENDING_NEW_CHAT_KEY = '__new_chat__';
let selectedDraft = '';
let mobileDraftOpen = false;
let createDraftFormOpen = false;
let showAllProviderPills = false;
let selectedRule = '';
let importPreview = '';
let drawerOpen = false;
let drawerSearchQuery = '';
let starterPromptsOpen = false;
let chatAccountOverrides: Record<string, string[]> = {};
const composerDrafts = new Map<string, string>();
const toastedCalendarEvents = new Set<string>();
let agentPendingText = '';
let agentRunning = false;
let agentStreamActive = false;
let agentStreamText = '';
let agentStreamTraces: ToolTraceLike[] = [];
let agentStreamActions: AgentPendingAction[] = [];
let agentStreamUsage: AgentUsageMetaLike | null = null;
let agentStreamAbortController: AbortController | null = null;
let lastRenderedChatId = '';
let pendingScrollToBottom = false;
let activeApprovalObserver: IntersectionObserver | null = null;
let selectedZohoRegion = 'zoho.in';

const CHAT_META_STORAGE_KEY_PREFIX = 'orbitdesk_chat_meta_v1:';
let localChatTitleOverrides: Record<string, string> = {};
let hiddenChatIds = new Set<string>();
let loadedChatMetaOwner = '';

function loadLocalChatMeta(owner: string): void {
  const key = owner.trim().toLowerCase();
  if (!key || loadedChatMetaOwner === key) return;
  loadedChatMetaOwner = key;
  localChatTitleOverrides = {};
  hiddenChatIds = new Set<string>();
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(`${CHAT_META_STORAGE_KEY_PREFIX}${key}`);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { titles?: Record<string, string>; hidden?: string[] };
    if (parsed.titles && typeof parsed.titles === 'object') {
      localChatTitleOverrides = { ...parsed.titles };
    }
    if (Array.isArray(parsed.hidden)) {
      hiddenChatIds = new Set(parsed.hidden.filter((x): x is string => typeof x === 'string'));
    }
  } catch {
    // ignore storage errors
  }
}

function saveLocalChatMeta(owner?: string): void {
  const key = (owner || state?.app.owner || '').trim().toLowerCase();
  if (!key) return;
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(
      `${CHAT_META_STORAGE_KEY_PREFIX}${key}`,
      JSON.stringify({
        titles: localChatTitleOverrides,
        hidden: Array.from(hiddenChatIds),
      })
    );
  } catch {
    // ignore storage errors
  }
}

function clearLocalChatMeta(): void {
  const key = (loadedChatMetaOwner || state?.app.owner || '').trim().toLowerCase();
  loadedChatMetaOwner = '';
  localChatTitleOverrides = {};
  hiddenChatIds = new Set<string>();
  try {
    if (typeof localStorage === 'undefined') return;
    if (key) localStorage.removeItem(`${CHAT_META_STORAGE_KEY_PREFIX}${key}`);
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(CHAT_META_STORAGE_KEY_PREFIX)) {
        localStorage.removeItem(k);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function getChatDisplayTitle(conv: Conversation): string {
  return localChatTitleOverrides[conv.id]?.trim() || conv.title || 'Untitled chat';
}

function visibleConversations(s: UiState): Conversation[] {
  loadLocalChatMeta(s.app.owner);
  return sortConversationsNewestFirst(s.conversations).filter(c => !hiddenChatIds.has(c.id));
}

function timeOfDayGreeting(hour = new Date().getHours()): string {
  if (hour >= 5 && hour < 12) return 'Good morning.';
  if (hour >= 12 && hour < 17) return 'Good afternoon.';
  if (hour >= 17) return 'Good evening.';
  return 'Working late.';
}
const confirmedAgentActions = new Map<
  string,
  { status: 'pending' | 'approved' | 'dismissed' | 'failed'; allowCalendarWrite?: boolean; note?: string; error?: string }
>();
const pendingCalendarWriteOptIn = new Map<string, boolean>();
let focusAiSettings = false;
let focusAiUsage = false;

// Wave 3: Offline banner, Web Push toggle, Delete My Data, and Voice Dictation state
const PUSH_ENABLED_STORAGE_KEY = 'orbitdesk_push_enabled';
let isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
let reconnectedBanner = false;
let reconnectTimer: number | null = null;
let pushEnabled = (() => {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(PUSH_ENABLED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
})();
let pushBusy = false;
let deleteBusy = false;
let pushStatusSyncedForMode = '';
let cachedVapidPublicKey = '';

interface SpeechRecognitionResultAlternativeLike {
  transcript?: string;
}
interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  length: number;
  [index: number]: SpeechRecognitionResultAlternativeLike | undefined;
}
interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results?: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionErrorEventLike {
  error?: string;
}
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

let activeRecognition: SpeechRecognitionLike | null = null;
let voiceListening = false;
let voiceUserWantsListening = false;
let voiceInactivityTimer: number | null = null;
let voiceRestartTimer: number | null = null;
let voiceSessionChatId = '';
let voiceSessionTextarea: HTMLTextAreaElement | null = null;

function clearVoiceTimers() {
  if (voiceInactivityTimer !== null) {
    window.clearTimeout(voiceInactivityTimer);
    voiceInactivityTimer = null;
  }
  if (voiceRestartTimer !== null) {
    window.clearTimeout(voiceRestartTimer);
    voiceRestartTimer = null;
  }
}

function resetVoiceInactivityTimer() {
  if (voiceInactivityTimer !== null) {
    window.clearTimeout(voiceInactivityTimer);
    voiceInactivityTimer = null;
  }
  if (!voiceUserWantsListening) return;
  voiceInactivityTimer = window.setTimeout(() => {
    stopVoiceDictation('Voice input turned off after 10s of silence.');
  }, VOICE_INACTIVITY_TIMEOUT_MS);
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === 'function' ? ctor : null;
}

function micIconSvg(size = 16): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const specs = [
    'M10 3.2A2.6 2.6 0 0 0 7.4 5.8V10A2.6 2.6 0 0 0 12.6 10V5.8A2.6 2.6 0 0 0 10 3.2Z',
    'M5.2 9.6A4.8 4.8 0 0 0 14.8 9.6M10 14.4V17.1M7.4 17.1H12.6',
  ];
  for (const d of specs) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '1.6');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(p);
  }
  return svg;
}

function syncVoiceMicButtonVisual() {
  const btn = document.querySelector<HTMLButtonElement>('.voice-mic-btn');
  if (btn) {
    btn.classList.toggle('is-listening', voiceListening);
    btn.setAttribute('aria-pressed', String(voiceListening));
    btn.setAttribute(
      'aria-label',
      voiceListening ? 'Stop voice dictation' : 'Dictate message with voice'
    );
    btn.title = voiceListening
      ? 'Listening · tap to stop (auto-off after 10s silence)'
      : 'Dictate message with voice (tap to start/stop)';
  }
  const pill = document.querySelector<HTMLElement>('.voice-listening-pill');
  if (pill) {
    pill.hidden = !voiceListening;
  }
}

function stopVoiceDictation(noticeMessage?: string) {
  voiceUserWantsListening = false;
  clearVoiceTimers();
  const rec = activeRecognition;
  activeRecognition = null;
  voiceListening = false;
  voiceSessionTextarea = null;
  syncVoiceMicButtonVisual();
  if (rec) {
    rec.onend = null;
    rec.onerror = null;
    rec.onresult = null;
    try {
      rec.stop();
    } catch {
      // ignore if already stopped
    }
  }
  if (noticeMessage) showToast(noticeMessage);
}

function launchVoiceRecognitionInstance(SpeechRec: SpeechRecognitionCtor) {
  if (!voiceUserWantsListening) return;
  try {
    const rec = new SpeechRec();
    rec.lang = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US';
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (event: SpeechRecognitionEventLike) => {
      const results = event.results;
      if (!results) return;
      const chunks: string[] = [];
      let sawActivity = false;
      const startIdx =
        typeof event.resultIndex === 'number' && event.resultIndex >= 0 ? event.resultIndex : 0;
      for (let i = startIdx; i < results.length; i += 1) {
        const res = results[i];
        if (!res) continue;
        const alt = res[0];
        const chunk = typeof alt?.transcript === 'string' ? alt.transcript.trim() : '';
        if (!chunk) continue;
        sawActivity = true;
        if (res.isFinal !== false) {
          chunks.push(chunk);
        }
      }
      if (sawActivity) {
        resetVoiceInactivityTimer();
      }
      if (!chunks.length) return;
      const liveTa =
        voiceSessionTextarea && voiceSessionTextarea.isConnected
          ? voiceSessionTextarea
          : document.querySelector<HTMLTextAreaElement>('[data-focus-key="chat-composer-textarea"]');
      if (!liveTa) return;
      const rawAdded = chunks.join(' ');
      const formatted = formatVoiceTranscript(rawAdded, liveTa.value);
      if (!formatted) return;
      liveTa.value = appendFormattedTranscript(liveTa.value, formatted);
      composerDrafts.set(voiceSessionChatId, liveTa.value);
      autoGrowComposer(liveTa);
      syncComposerSendButtonInDom();
    };
    rec.onerror = (event: SpeechRecognitionErrorEventLike) => {
      const code = event?.error || '';
      // Keep listening across Android's brief native "no-speech" pauses; our 10s timer handles true inactivity.
      if (code === 'no-speech' && voiceUserWantsListening) {
        return;
      }
      if (code === 'aborted' && !voiceUserWantsListening) {
        return;
      }
      stopVoiceDictation(
        code && code !== 'aborted'
          ? code === 'not-allowed' || code === 'service-not-allowed'
            ? 'Microphone permission was denied.'
            : `Voice dictation stopped (${code}).`
          : undefined
      );
    };
    rec.onend = () => {
      if (activeRecognition === rec) {
        activeRecognition = null;
      }
      if (!voiceUserWantsListening) {
        voiceListening = false;
        syncVoiceMicButtonVisual();
        return;
      }
      // Native Android WebView SpeechRecognizer may end after ~2-3s of silence even with continuous=true;
      // restart seamlessly until the user taps Stop or our 10s inactivity timer expires.
      if (voiceRestartTimer !== null) {
        window.clearTimeout(voiceRestartTimer);
      }
      voiceRestartTimer = window.setTimeout(() => {
        voiceRestartTimer = null;
        if (voiceUserWantsListening) {
          launchVoiceRecognitionInstance(SpeechRec);
        }
      }, 150);
    };
    activeRecognition = rec;
    voiceListening = true;
    syncVoiceMicButtonVisual();
    rec.start();
  } catch {
    stopVoiceDictation('Voice dictation could not start on this device.');
  }
}

function isBrowserOnline(): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  return !isOffline;
}

function buildOfflineBannerElement(): HTMLElement | null {
  if (!isOffline && !reconnectedBanner) return null;
  const bar = el(
    'div',
    isOffline ? 'offline-banner' : 'offline-banner is-reconnected'
  );
  bar.dataset.testid = 'offline-banner';
  bar.setAttribute('role', 'status');
  bar.setAttribute('aria-live', 'polite');
  const dot = el('span', 'offline-banner-dot');
  dot.setAttribute('aria-hidden', 'true');
  const copy = el(
    'span',
    '',
    isOffline
      ? 'Offline — showing cached view.'
      : 'Back online — connection restored.'
  );
  add(bar, dot, copy);
  return bar;
}

function syncComposerSendButtonInDom() {
  const sendBtn = document.querySelector<HTMLButtonElement>('.compose-send-btn');
  const offlinePill = document.querySelector<HTMLElement>('.compose-offline-pill');
  const online = isBrowserOnline();
  if (offlinePill) {
    offlinePill.hidden = online;
  }
  const topbarSub = document.querySelector<HTMLElement>('.app-topbar-subtitle');
  if (topbarSub && topbarSub.dataset.offlineSub === 'true') {
    topbarSub.hidden = online;
  }
  if (!sendBtn) return;
  if (sendBtn.classList.contains('is-stop')) {
    sendBtn.disabled = false;
    return;
  }
  const ta = document.querySelector<HTMLTextAreaElement>('[data-focus-key="chat-composer-textarea"]');
  const hasText = Boolean(ta?.value.trim());
  const unavailable = sendBtn.dataset.agentUnavailable === 'true';
  sendBtn.disabled = !hasText || unavailable || !online;
  sendBtn.classList.toggle('is-empty', !hasText);
  sendBtn.classList.toggle('is-offline', !online);
  sendBtn.title = !online
    ? 'Offline — reconnect to ask AI'
    : unavailable
      ? 'Configure or enable your AI provider first'
      : !hasText
        ? 'Type a message to send'
        : 'Send message (Ctrl/⌘+Enter)';
}

function updateOfflineBannerSlot() {
  const slot = document.getElementById('offline-banner-slot');
  if (slot) {
    const banner = buildOfflineBannerElement();
    if (banner) {
      slot.replaceChildren(banner);
      slot.hidden = false;
    } else {
      slot.replaceChildren();
      slot.hidden = true;
    }
  }
  syncComposerSendButtonInDom();
}

function isPushSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
}

function persistPushEnabled(enabled: boolean) {
  pushEnabled = enabled;
  try {
    localStorage.setItem(PUSH_ENABLED_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // storage may be unavailable
  }
}

function buildEdgeAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  try {
    const token = getNativeBridge()?.getSessionToken?.() || '';
    if (token) headers['authorization'] = `Bearer ${token}`;
  } catch {
    // ignore native bridge errors
  }
  return headers;
}

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.padEnd(base64Url.length + ((4 - (base64Url.length % 4)) % 4), '=');
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const buffer = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

async function fetchPushStatusFromEdge(): Promise<{
  vapidPublicKey: string;
  serverEnabled: boolean | null;
} | null> {
  const res = await fetch('/api/push/status', {
    method: 'GET',
    credentials: 'same-origin',
    headers: buildEdgeAuthHeaders(),
  });
  if (!res.ok) return null;
  type PushStatusFields = {
    hasPushSubscription?: boolean;
    pushSubscriptionCount?: number;
    vapidPublicKey?: string;
  };
  const data = (await res.json().catch(() => null)) as
    | (PushStatusFields & { ok?: boolean; value?: PushStatusFields })
    | null;
  if (!data) return null;
  const payload: PushStatusFields =
    data.value && typeof data.value === 'object' ? data.value : data;
  if (typeof payload.vapidPublicKey === 'string' && payload.vapidPublicKey.trim()) {
    cachedVapidPublicKey = payload.vapidPublicKey.trim();
  }
  const serverEnabled =
    typeof payload.hasPushSubscription === 'boolean'
      ? payload.hasPushSubscription
      : typeof payload.pushSubscriptionCount === 'number'
        ? payload.pushSubscriptionCount > 0
        : null;
  return { vapidPublicKey: cachedVapidPublicKey, serverEnabled };
}

async function syncPushStatusFromEdge(s: UiState) {
  if (!isEdgeMode() || s.app.mode !== 'live' || !isBrowserOnline()) return;
  const syncKey = `${s.app.mode}:${s.app.owner}`;
  if (pushStatusSyncedForMode === syncKey) return;
  pushStatusSyncedForMode = syncKey;
  try {
    const status = await fetchPushStatusFromEdge();
    if (!status) return;
    if (status.serverEnabled !== null && status.serverEnabled !== pushEnabled) {
      persistPushEnabled(status.serverEnabled);
      if (view === 'Settings' && settingsTab === 'workspace') render();
    }
  } catch {
    // stay quiet if endpoint unavailable or offline
  }
}

async function handleTogglePush(enable: boolean) {
  const s = state;
  if (!s || s.app.mode === 'demo') {
    persistPushEnabled(false);
    showToast('Web Push notifications require a live OrbitDesk server.');
    render();
    return;
  }
  if (!isEdgeMode()) {
    persistPushEnabled(false);
    showToast('Web Push notifications are only available on the hosted web server.', 'error');
    render();
    return;
  }

  pushBusy = true;
  render();
  try {
    if (!enable) {
      let endpoint = '';
      if ('serviceWorker' in navigator) {
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          const sub = reg?.pushManager ? await reg.pushManager.getSubscription() : null;
          if (sub) {
            endpoint = sub.endpoint;
            await sub.unsubscribe().catch(() => false);
          }
        } catch {
          // ignore local unsubscribe failures
        }
      }
      const res = await fetch('/api/push/subscribe', {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: buildEdgeAuthHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify(endpoint ? { endpoint } : {}),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        showToast(data?.error?.message || `Could not turn off push alerts (HTTP ${res.status}).`);
      } else {
        persistPushEnabled(false);
        showToast('Push notifications turned off.');
      }
      return;
    }

    if (!isPushSupported()) {
      persistPushEnabled(false);
      showToast('Web Push is not supported in this browser.');
      return;
    }

    let perm: NotificationPermission = Notification.permission;
    if (perm === 'default') {
      perm = await Notification.requestPermission();
    }
    if (perm !== 'granted') {
      persistPushEnabled(false);
      showToast('Browser notification permission was not granted.');
      return;
    }

    let reg = await navigator.serviceWorker.getRegistration();
    if (!reg) {
      try {
        reg = await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
      } catch {
        // fall through to user-friendly error below
      }
    }
    if (!reg || !reg.pushManager) {
      persistPushEnabled(false);
      showToast('Push notification support is not active yet. Reload over HTTPS once configured.', 'error');
      return;
    }

    if (!cachedVapidPublicKey) {
      await fetchPushStatusFromEdge().catch(() => null);
    }

    let sub = await reg.pushManager.getSubscription();
    if (!sub && cachedVapidPublicKey) {
      try {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToUint8Array(cachedVapidPublicKey),
        });
      } catch (err) {
        persistPushEnabled(false);
        showToast(
          err instanceof Error && err.message
            ? `Could not create push subscription: ${err.message}`
            : 'Could not create browser push subscription.'
        );
        return;
      }
    }

    if (!sub) {
      persistPushEnabled(false);
      showToast('Browser notifications are allowed, but push alerts are not configured on this server yet.', 'error');
      return;
    }

    const json = sub.toJSON();
    const res = await fetch('/api/push/subscribe', {
      method: 'POST',
      credentials: 'same-origin',
      headers: buildEdgeAuthHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        endpoint: json.endpoint,
        expirationTime: json.expirationTime ?? null,
        keys: json.keys,
        userAgent: typeof navigator.userAgent === 'string' ? navigator.userAgent.slice(0, 200) : undefined,
      }),
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
    if (!res.ok || (data && data.ok === false)) {
      persistPushEnabled(false);
      showToast(data?.error?.message || `Could not save push subscription (HTTP ${res.status}).`);
      return;
    }
    persistPushEnabled(true);
    showToast('Push notifications enabled on this device (free).');
  } catch (err) {
    persistPushEnabled(false);
    showToast(
      err instanceof Error && err.message
        ? err.message
        : 'Push notification setup failed. Please try again.'
    );
  } finally {
    pushBusy = false;
    render();
  }
}

async function handleSendTestPush(): Promise<void> {
  const s = state;
  if (!s || s.app.mode === 'demo') {
    showToast('Test push alerts are available on live OrbitDesk deployments.');
    return;
  }
  pushBusy = true;
  render();
  try {
    const res = await fetch('/api/push/test', {
      method: 'POST',
      credentials: 'same-origin',
      headers: buildEdgeAuthHeaders({ 'content-type': 'application/json' }),
    });
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      value?: { delivered?: number; attempted?: number; removedGone?: number };
      error?: { message?: string };
    } | null;
    if (!res.ok || !data?.ok) {
      showToast(data?.error?.message || `Test push failed (HTTP ${res.status}).`);
      return;
    }
    const delivered = data.value?.delivered ?? 0;
    const attempted = data.value?.attempted ?? 0;
    if (delivered > 0) {
      showToast(`Test notification sent to ${delivered} device${delivered === 1 ? '' : 's'}.`);
    } else if (attempted === 0) {
      showToast('No subscribed push devices found. Toggle Push Notifications off and back on.');
    } else {
      showToast('Push service rejected the test notification. Try re-enabling Push Notifications.');
    }
  } catch (err) {
    showToast(err instanceof Error && err.message ? err.message : 'Could not send test notification.');
  } finally {
    pushBusy = false;
    render();
  }
}

async function handleDeleteAllData(): Promise<void> {
  const s = state;
  if (!s || s.app.mode === 'demo') {
    throw new Error('Delete My Data is disabled in Demo mode. Connect a live OrbitDesk server to manage stored data.');
  }
  deleteBusy = true;
  try {
    const res = await fetch('/api/account', {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: buildEdgeAuthHeaders({
        'content-type': 'application/json',
        'X-OrbitDesk-Confirm': 'DELETE',
      }),
      body: JSON.stringify({ confirm: 'DELETE' }),
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
    if (!res.ok || (data && data.ok === false)) {
      throw new Error(data?.error?.message || `Could not delete account data (HTTP ${res.status}).`);
    }
    persistPushEnabled(false);
    pushStatusSyncedForMode = '';
    cachedVapidPublicKey = '';
    stopVoiceDictation();
    stateEpoch += 1;
    swrSyncing = false;
    clearSwrBootCache();
    clearLocalChatMeta();
    const nativeBridge = getNativeBridge();
    if (nativeBridge?.clearSession) {
      try {
        nativeBridge.clearSession();
      } catch {
        // ignore native bridge errors
      }
    }
    state = undefined;
    sessionExpired = false;
    preferNewChat = true;
    selectedChat = '';
    signInLoginHint = '';
    problem = '';
    problemCode = 'UNAUTHENTICATED';
    settingsAiDraft = null;
    composerDrafts.clear();
    drawerOpen = false;
    document.body.classList.toggle('drawer-open', false);
    closeOpenDialogs();
    render();
    showToast('All OrbitDesk data has been permanently deleted from this server.');
  } finally {
    deleteBusy = false;
    if (state) render();
  }
}

function isEdgeMode(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as { __orbitdeskEdge?: boolean; google?: { script?: { run?: unknown } } };
  if (w.__orbitdeskEdge) return true;
  return !w.google?.script?.run && state?.app.mode === 'live';
}

function isZohoAccount(account: UiState['accounts'][number]): boolean {
  const a = account as AccountWithProvider;
  if (typeof a.provider === 'string' && a.provider.toLowerCase() === 'zoho') return true;
  const idLower = a.id.toLowerCase();
  if (idLower.startsWith('zoho:') || idLower.startsWith('zoho-')) return true;
  if (typeof a.label === 'string' && /\bzoho\b/i.test(a.label)) return true;
  const email = a.email.toLowerCase();
  if (/@zoho(?:mail)?\.(?:in|com|eu|com\.au|jp|sa)$/.test(email) || /@zohocloud\.ca$/.test(email)) return true;
  return false;
}

function getZohoAccountRegion(account: UiState['accounts'][number]): string {
  const a = account as AccountWithProvider;
  const raw = typeof a.zohoRegion === 'string' ? a.zohoRegion : typeof a.region === 'string' ? a.region : '';
  const match = ZOHO_DATACENTERS.find(dc => dc.value === raw || dc.value.split('.')[1] === raw);
  return match ? match.value : 'zoho.in';
}

async function computeDraftBodyHash(exact: { to: string[]; subject: string; body: string }): Promise<string> {
  const canonical = `${exact.to.map(a => a.trim().toLowerCase()).sort().join(',')}\0${exact.subject.trim()}\0${exact.body.replace(/\r\n?/g, '\n').trim()}`;
  const bytes = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function formatAgentToolTitle(tool: string): string {
  if (tool === 'schedule_task_create') return 'Create scheduled routine';
  if (tool === 'calendar_upsert_event_live') return 'Save Calendar event';
  return tool
    .split(/[_-]+/)
    .filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1))
    .join(' ') || 'Confirm action';
}

function normalizeStreamTrace(raw: Record<string, unknown>, idx: number): ToolTraceLike {
  const statusRaw = raw.status;
  const status: ToolTraceLike['status'] =
    statusRaw === 'error' || statusRaw === 'needs_confirmation' ? statusRaw : 'ok';
  const args =
    raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args)
      ? (raw.args as Record<string, unknown>)
      : {};
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `stream-trace-${idx}`,
    tool: typeof raw.tool === 'string' && raw.tool ? raw.tool : 'tool',
    args,
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    status,
  };
}

function buildStreamTraceChip(trace: ToolTraceLike): HTMLSpanElement {
  const tone = trace.status === 'error' ? 'red' : trace.status === 'needs_confirmation' ? 'amber' : 'teal';
  const label = trace.summary ? `${trace.tool} · ${trace.summary}` : trace.tool;
  const chip = badge(label, `${tone} stream-trace-badge`);
  chip.title = label;
  return chip;
}

const COMMON_TIMEZONES = [
  'Asia/Kolkata',
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Asia/Dubai',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
];

function getDeviceTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) return tz;
  } catch {
    // ignore
  }
  return 'UTC';
}

function ensureTimezoneDatalist(): string {
  const id = 'orbitdesk-tz-list';
  if (document.getElementById(id)) return id;
  const list = document.createElement('datalist');
  list.id = id;
  let zones = COMMON_TIMEZONES;
  try {
    const intlAny = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    if (typeof intlAny.supportedValuesOf === 'function') {
      const supported = intlAny.supportedValuesOf('timeZone');
      if (Array.isArray(supported) && supported.length) {
        const seen = new Set<string>(COMMON_TIMEZONES);
        zones = [...COMMON_TIMEZONES, ...supported.filter(z => !seen.has(z))];
      }
    }
  } catch {
    // fallback to common list
  }
  zones.forEach(z => {
    const opt = document.createElement('option');
    opt.value = z;
    list.append(opt);
  });
  document.body.append(list);
  return id;
}

const AI_USAGE_HONEST_NOTE = 'Tracked from provider token responses; exact billing balance lives in your provider console.';

type ThemeMode = 'light' | 'dark';
function getTheme(): ThemeMode {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}
function applyTheme(mode: ThemeMode) {
  document.documentElement.dataset.theme = mode;
  try {
    localStorage.setItem('orbitdesk_theme', mode);
  } catch {
    // storage may be unavailable in sandboxed iframes
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', mode === 'dark' ? '#111110' : '#FAF9F7');
  try {
    getNativeBridge()?.setThemeMode?.(mode);
  } catch {
    // ignore native bridge errors
  }
}
function themeToggleBtn(cls = 'icon-button theme-toggle'): HTMLButtonElement {
  const isDark = getTheme() === 'dark';
  const label = isDark ? 'Switch to light theme' : 'Switch to dark theme';
  const btn = iconBtn(
    isDark ? 'sun' : 'moon',
    () => {
      applyTheme(getTheme() === 'dark' ? 'light' : 'dark');
      render();
    },
    label,
    cls,
    16,
    true
  );
  btn.dataset.testid = 'theme-toggle';
  return btn;
}

const root = document.getElementById('app')!;

function isViewportMin(widthPx: number): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(min-width: ${widthPx}px)`).matches;
  }
  return window.innerWidth >= widthPx;
}

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const onBreakpointChange = () => {
    if (state) render();
  };
  window.matchMedia('(min-width: 641px)').addEventListener?.('change', onBreakpointChange);
  window.matchMedia('(max-width: 860px)').addEventListener?.('change', onBreakpointChange);
  window.matchMedia('(min-width: 1024px)').addEventListener?.('change', onBreakpointChange);
  window.matchMedia('(min-width: 1280px)').addEventListener?.('change', onBreakpointChange);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function add<T extends HTMLElement>(parent: T, ...children: (Node | undefined | null | false)[]): T {
  children.forEach(c => {
    if (c) parent.append(c);
  });
  return parent;
}

function button(text: string, action: () => unknown, cls = 'button', aria?: string, allowWhileBusy = false): HTMLButtonElement {
  const n = el('button', cls, text);
  n.type = 'button';
  if (aria) n.setAttribute('aria-label', aria);
  n.addEventListener('click', () => {
    if (allowWhileBusy || !busy) action();
  });
  return n;
}

function iconBtn(name: IconName, action: () => unknown, aria: string, cls = 'icon-button', size = 16, allowWhileBusy = false): HTMLButtonElement {
  const n = el('button', cls);
  n.type = 'button';
  n.setAttribute('aria-label', aria);
  n.title = aria;
  n.append(icon(name, size));
  n.addEventListener('click', () => {
    if (allowWhileBusy || !busy) action();
  });
  return n;
}

function badge(text: string, kind = ''): HTMLSpanElement {
  return el('span', kind ? `badge ${kind}` : 'badge', text);
}

function panel(title?: string, subtitle?: string): HTMLElement {
  const p = el('section', 'panel');
  if (title) p.append(el('h2', '', title));
  if (subtitle) p.append(el('p', 'muted', subtitle));
  return p;
}

function empty(title: string, text: string, glyph: IconName = 'spark'): HTMLDivElement {
  const n = el('div', 'empty');
  const sym = el('div', 'empty-symbol');
  sym.append(icon(glyph, 20));
  add(n, sym, el('h3', '', title), el('p', 'muted', text));
  return n;
}

function field(label: string, type = 'text', value = '', required = false, placeholder = '') {
  const wrap = el('label', 'field');
  const input = el('input');
  input.type = type;
  input.value = value;
  input.required = required;
  if (placeholder) input.placeholder = placeholder;
  add(wrap, el('span', 'field-label', label), input);
  return { wrap, input };
}

function area(label: string, value = '', rows = 4, placeholder = '') {
  const wrap = el('label', 'field');
  const input = el('textarea');
  input.value = value;
  input.rows = rows;
  if (placeholder) input.placeholder = placeholder;
  add(wrap, el('span', 'field-label', label), input);
  return { wrap, input };
}

function select(label: string, options: { value: string; text: string }[], value = '') {
  const wrap = el('label', 'field');
  const input = el('select');
  options.forEach(o => {
    const opt = el('option', '', o.text);
    opt.value = o.value;
    input.append(opt);
  });
  if (value !== '' && options.some(o => o.value === value)) {
    input.value = value;
  } else if (options.some(o => o.value === '')) {
    input.value = '';
  } else if (options.length > 0) {
    input.selectedIndex = 0;
  }
  add(wrap, el('span', 'field-label', label), input);
  return { wrap, input };
}

function check(label: string, checked = false) {
  const wrap = el('label', 'check');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  add(wrap, input, el('span', '', label));
  return { wrap, input };
}

function toggleCard(label: string, description: string, checked = false) {
  const wrap = el('label', 'toggle-card');
  const copy = el('span', 'toggle-card-copy');
  const sub = el('span', 'toggle-card-sub', description);
  const subId = `desc-${safeUuid().slice(0, 8)}`;
  sub.id = subId;
  add(copy, el('span', 'toggle-card-title', label), sub);
  const input = el('input', 'toggle-input');
  input.type = 'checkbox';
  input.checked = checked;
  input.setAttribute('aria-label', label);
  input.setAttribute('aria-describedby', subId);
  add(wrap, copy, input);
  return { wrap, input };
}

function formSubmit(form: HTMLFormElement, text: string, action: () => unknown, cls = 'button primary'): HTMLButtonElement {
  const submit = el('button', cls, text);
  submit.type = 'submit';
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (!busy) action();
  });
  return submit;
}

function accountName(id: string): string {
  return state?.accounts.find(a => a.id === id)?.email || 'Unavailable account';
}

function calendarName(connectionId: string, id: string): string {
  return state?.calendars.find(c => c.connectionId === connectionId && c.id === id)?.summary || id;
}

function dateLabel(iso: string): string {
  const dt = new Date(iso);
  return Number.isNaN(dt.getTime())
    ? iso
    : new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: state?.settings.timeZone || 'UTC',
      }).format(dt);
}

function dueLabel(due?: Due): string {
  if (!due || due.kind === 'unknown') return 'Time unknown';
  if (due.kind === 'date') return `${due.date} · 8 PM IST default · source time unspecified`;
  return `${dateLabel(due.at)} · ${due.zone}`;
}

function taskDateKey(t: Task): string | null {
  const d = t.plannedDue || t.officialDue;
  if (d.kind === 'date') return d.date;
  if (d.kind === 'instant') return d.at.slice(0, 10);
  return null;
}

function taskVisual(t: Task): { glyph: IconName; tone: string; dotColor: string; badgeKind: string } {
  if (t.status === 'complete') return { glyph: 'book', tone: 'done', dotColor: 'var(--outline)', badgeKind: '' };
  if (t.category === 'exam') return { glyph: 'cap', tone: 'exam', dotColor: 'var(--tertiary)', badgeKind: 'coral' };
  if (t.category === 'interview') return { glyph: 'spark', tone: 'interview', dotColor: 'var(--secondary)', badgeKind: 'teal' };
  if (t.category === 'assignment' || t.kind === 'classroom') return { glyph: 'tasks', tone: 'assignment', dotColor: 'var(--primary)', badgeKind: 'purple' };
  if (t.category === 'book_return') return { glyph: 'book', tone: 'book_return', dotColor: 'var(--info)', badgeKind: 'blue' };
  if (t.category === 'meeting') return { glyph: 'calendar', tone: 'meeting', dotColor: 'var(--tertiary)', badgeKind: 'purple' };
  if (isReviewTask(t)) return { glyph: 'bell', tone: 'review', dotColor: 'var(--warning)', badgeKind: 'amber' };
  return { glyph: 'spark', tone: 'manual', dotColor: 'var(--primary)', badgeKind: 'teal' };
}

function categoryTile(t: Task, size: '' | 'sm' | 'lg' = ''): HTMLDivElement {
  const v = taskVisual(t);
  const box = el('div', `cat-tile ${v.tone} ${size}`.trim());
  box.append(icon(v.glyph, size === 'lg' ? 21 : size === 'sm' ? 15 : 18));
  return box;
}

function isReviewTask(t: Task): boolean {
  return t.status === 'open' && (t.confidence === 'review' || t.officialDue.kind === 'unknown' || !t.category || t.category === 'other');
}

function latestSyncSummary(s: UiState): { text: string; warn: boolean } {
  if (swrSyncing) return { text: 'Syncing…', warn: false };
  if (s.app.mode === 'demo') return { text: 'Sample orbit', warn: false };
  const timestamps = s.accounts.map(a => a.lastSync).filter((x): x is string => Boolean(x)).sort();
  const hasWarn = s.accounts.some(a => a.status === 'reconnect' || a.status === 'blocked');
  if (timestamps.length) return { text: `Orbit synced · ${dateLabel(timestamps[timestamps.length - 1])}`, warn: hasWarn };
  return { text: hasWarn ? 'Account needs reconnect' : 'Private orbit', warn: hasWarn };
}

function buildWeekDays(tasksList: Task[]): { key: string; dayName: string; dayNum: string; dots: string[] }[] {
  const dated = tasksList
    .filter(t => t.status === 'open')
    .map(taskDateKey)
    .filter((k): k is string => Boolean(k))
    .sort();
  const baseStr = dated[0] || new Date().toISOString().slice(0, 10);
  const [y, m, d] = baseStr.split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  const start = new Date(base.getTime() - 1 * 86400_000);
  const dayNames = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  const out: { key: string; dayName: string; dayNum: string; dots: string[] }[] = [];
  for (let i = 0; i < 7; i++) {
    const dt = new Date(start.getTime() + i * 86400_000);
    const key = dt.toISOString().slice(0, 10);
    const dots = tasksList
      .filter(t => t.status === 'open' && taskDateKey(t) === key)
      .slice(0, 3)
      .map(t => taskVisual(t).dotColor);
    out.push({ key, dayName: dayNames[dt.getUTCDay()], dayNum: String(dt.getUTCDate()), dots });
  }
  return out;
}

function makeDue(label: string, due?: Due) {
  const wrap = el('div', 'due-editor');
  const kind = select(
    label,
    [
      { value: 'unknown', text: 'Unknown / no date' },
      { value: 'date', text: 'Date only' },
      { value: 'instant', text: 'Exact date & time' },
    ],
    due?.kind || 'unknown'
  );
  const date = field('Date', 'date', due?.kind === 'date' ? due.date : due?.kind === 'instant' ? due.at.slice(0, 10) : '');
  const time = field('Time (24-hour, UTC)', 'time', due?.kind === 'instant' ? due.at.slice(11, 16) : '');
  const hint = el('p', 'xs subtle', 'Exact times entered here use UTC. Your display time zone is set in Settings.');
  const update = () => {
    date.wrap.hidden = kind.input.value === 'unknown';
    time.wrap.hidden = kind.input.value !== 'instant';
    hint.hidden = kind.input.value !== 'instant';
    date.input.required = kind.input.value !== 'unknown';
    time.input.required = kind.input.value === 'instant';
  };
  kind.input.addEventListener('change', update);
  update();
  add(wrap, kind.wrap, date.wrap, time.wrap, hint);
  return {
    wrap,
    read: (): Due =>
      kind.input.value === 'unknown'
        ? { kind: 'unknown' }
        : kind.input.value === 'date'
          ? { kind: 'date', date: date.input.value }
          : { kind: 'instant', at: `${date.input.value}T${time.input.value}:00.000Z`, zone: 'UTC' },
  };
}

function safeLink(url?: string): HTMLAnchorElement | undefined {
  const href = safeHttpsUrl(url);
  if (!href) return;
  const a = el('a', 'text-link', 'Open original ↗');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

function externalActionLink(label: string, url?: string, cls = 'button secondary action-link'): HTMLAnchorElement | undefined {
  const href = safeHttpsUrl(url);
  if (!href) return undefined;
  const a = el('a', cls);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  add(a, el('span', '', label), icon('external', 13));
  return a;
}

function formatDateOnlyUtc(dateStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return dateStr;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(dt);
}

function formatEventWindow(start: string, end: string, timeZone: string): string {
  const dateOnlyRe = /^\d{4}-\d{2}-\d{2}$/;
  const cleanStart = (start || '').trim();
  const cleanEnd = (end || '').trim();
  if (dateOnlyRe.test(cleanStart) && (!cleanEnd || dateOnlyRe.test(cleanEnd))) {
    const startMs = Date.parse(`${cleanStart}T00:00:00Z`);
    const endMs = cleanEnd ? Date.parse(`${cleanEnd}T00:00:00Z`) : Number.NaN;
    if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs > startMs + 86_400_000) {
      const inclusiveEnd = new Date(endMs - 86_400_000).toISOString().slice(0, 10);
      return `${formatDateOnlyUtc(cleanStart)} – ${formatDateOnlyUtc(inclusiveEnd)} (All day)`;
    }
    return `${formatDateOnlyUtc(cleanStart)} (All day)`;
  }

  const tz = timeZone || state?.settings.timeZone || 'UTC';
  const fmt = (iso: string): string => {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return iso;
    try {
      return new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: tz,
      }).format(dt);
    } catch {
      return new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'UTC',
      }).format(dt);
    }
  };
  return cleanEnd ? `${fmt(cleanStart)} – ${fmt(cleanEnd)} (${tz})` : `${fmt(cleanStart)} (${tz})`;
}

function inferToastTone(message: string): 'success' | 'error' | 'info' {
  if (
    /\b(fail|failed|failure|error|blocked|expired|denied|reject|rejected|could not|unable|unavailable|invalid|missing|conflict|disabled in demo)\b/i.test(
      message
    )
  ) {
    return 'error';
  }
  if (
    /\b(saved|sent|enabled|connected|copied|done|approved|deleted|created|updated|completed|restored|dismissed|reset|cleared|renamed|removed)\b/i.test(
      message
    )
  ) {
    return 'success';
  }
  return 'info';
}

function showToast(message: string, tone?: 'success' | 'error' | 'info', glyph?: IconName) {
  let region = document.getElementById('toast-region');
  if (!region) {
    region = el('div', 'toast-region');
    region.id = 'toast-region';
    document.body.append(region);
  }
  while (region.children.length >= 3) {
    region.firstElementChild?.remove();
  }
  const resolvedTone = tone ?? inferToastTone(message);
  const resolvedGlyph: IconName =
    glyph ?? (resolvedTone === 'error' ? 'alert' : resolvedTone === 'success' ? 'check' : 'spark');
  const toast = el('div', `toast is-${resolvedTone}`);
  if (resolvedTone === 'error') {
    toast.setAttribute('role', 'alert');
    toast.setAttribute('aria-live', 'assertive');
  } else {
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
  }
  const copy = el('span', 'toast-text', message);
  const dismiss = iconBtn('close', () => toast.remove(), 'Dismiss notification', 'toast-close', 13, true);
  add(toast, icon(resolvedGlyph, 14), copy, dismiss);
  region.append(toast);
  window.setTimeout(() => {
    if (toast.isConnected) toast.remove();
  }, 6000);
}

function copyTextSafe(text: string, onSuccess: () => void, fallbackMsg: string) {
  const nativeBridge = getNativeBridge();
  if (nativeBridge?.copyText) {
    try {
      if (nativeBridge.copyText(text)) {
        onSuccess();
        return;
      }
    } catch {
      // fall through to browser APIs
    }
  }
  const legacyCopy = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) {
        onSuccess();
        return;
      }
    } catch {
      // fall through
    }
    showError(fallbackMsg);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(onSuccess, legacyCopy);
  } else {
    legacyCopy();
  }
}

function openExternalAuthUrl(url: string) {
  const nativeBridge = getNativeBridge();
  if (nativeBridge?.openAuth) {
    nativeBridge.openAuth(url);
    return;
  }
  location.href = url;
}

function closeOpenDialogs() {
  closeActiveComposerOverlay();
  document.querySelectorAll('dialog[open]').forEach(dlg => {
    try {
      (dlg as HTMLDialogElement).close();
    } catch {
      dlg.remove();
    }
  });
}

function applyIncomingState(incoming: UiState | undefined): void {
  if (!incoming || typeof incoming !== 'object') return;
  if (
    state &&
    (!incoming.app ||
      !incoming.settings ||
      !Array.isArray(incoming.accounts) ||
      !Array.isArray(incoming.tasks) ||
      !Array.isArray(incoming.conversations) ||
      !Array.isArray(incoming.messages) ||
      !Array.isArray(incoming.drafts))
  ) {
    state = { ...state, ...incoming };
    return;
  }
  state = incoming;
}

function getConnectedServerHost(): string {
  const nativeBridge = getNativeBridge();
  const raw = nativeBridge?.getServerUrl?.() || location.origin;
  try {
    const parsed = new URL(raw);
    return parsed.host || raw;
  } catch {
    return raw;
  }
}

function getLastActorHint(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(LAST_ACTOR_STORAGE_KEY);
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim().toLowerCase();
    return trimmed && trimmed !== 'demo' && trimmed !== 'anonymous' ? trimmed : null;
  } catch {
    return null;
  }
}

function saveLastActorHint(owner?: string): void {
  try {
    if (typeof localStorage === 'undefined' || typeof owner !== 'string') return;
    const trimmed = owner.trim().toLowerCase();
    if (!trimmed || trimmed === 'demo' || trimmed === 'anonymous') return;
    localStorage.setItem(LAST_ACTOR_STORAGE_KEY, trimmed);
  } catch {
    // storage may be unavailable
  }
}

function clearSwrBootCache(): void {
  clearUiStateSnapshot();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(LAST_ACTOR_STORAGE_KEY);
    }
  } catch {
    // storage may be unavailable
  }
}

function persistLiveStateSnapshot(nextState: UiState | undefined): void {
  if (!nextState || nextState.app.mode !== 'live') return;
  saveLastActorHint(nextState.app.owner);
  const scopeKey = buildUiCacheScopeKey(location.origin, nextState.app.owner);
  saveUiStateSnapshot(scopeKey, nextState);
}

function openSwitchServerDialog(): void {
  stateEpoch += 1;
  swrSyncing = false;
  clearSwrBootCache();
  getNativeBridge()?.openServerDialog?.();
}

async function refreshStateInBackground(bootEpoch: number): Promise<void> {
  try {
    const response = await call('state.get', {});
    if (stateEpoch !== bootEpoch) {
      swrSyncing = false;
      render();
      return;
    }
    swrSyncing = false;
    if (!response.ok) {
      const errCode = response.error.code || '';
      const errMsg = response.error.message;
      if (errCode === 'UNAUTHENTICATED') {
        handleUnauthenticated(errMsg);
        render();
        return;
      }
      if (!state) {
        problem = errMsg;
        problemCode = errCode;
      }
      render();
      return;
    }
    if (response.state) {
      applyIncomingState(response.state);
      sessionExpired = false;
      persistLiveStateSnapshot(state);
    }
    render();
  } catch {
    if (stateEpoch === bootEpoch) {
      swrSyncing = false;
      render();
    }
  }
}

function bootWorkspace(): void {
  const lastActor = getLastActorHint();
  const cached =
    loadUiStateSnapshot(buildUiCacheScopeKey(location.origin, lastActor)) ??
    (lastActor ? loadUiStateSnapshot(buildUiCacheScopeKey(location.origin, null)) : null);
  if (cached && cached.state.app.mode === 'live') {
    state = cached.state;
    swrSyncing = true;
    const bootEpoch = stateEpoch;
    render();
    void refreshStateInBackground(bootEpoch);
    return;
  }
  void perform('state.get');
}

async function signOutWorkspace() {
  stopVoiceDictation();
  stateEpoch += 1;
  swrSyncing = false;
  clearSwrBootCache();
  clearLocalChatMeta();
  const nativeBridge = getNativeBridge();
  drawerOpen = false;
  document.body.classList.toggle('drawer-open', false);
  closeOpenDialogs();
  let rpcOk = false;
  try {
    const res = await call('auth.logout', {});
    rpcOk = Boolean(res?.ok);
  } catch {
    rpcOk = false;
  }
  if (nativeBridge?.signOut) {
    try {
      nativeBridge.signOut();
      return;
    } catch {
      // fall through
    }
  } else if (!rpcOk) {
    try {
      await fetch('/oauth/logout', { method: 'POST', credentials: 'same-origin' });
    } catch {
      // ignore offline/demo errors
    }
  }
  state = undefined;
  sessionExpired = false;
  preferNewChat = true;
  selectedChat = '';
  signInLoginHint = '';
  problem = '';
  problemCode = 'UNAUTHENTICATED';
  settingsAiDraft = null;
  composerDrafts.clear();
  render();
}

function handleUnauthenticated(message: string) {
  stateEpoch += 1;
  swrSyncing = false;
  clearSwrBootCache();
  const nativeBridge = getNativeBridge();
  let hadNativeToken = false;
  try {
    hadNativeToken = Boolean(nativeBridge?.getSessionToken?.());
  } catch {
    hadNativeToken = false;
  }
  const hadSession = Boolean(state) || hadNativeToken;
  if (hadNativeToken) {
    try {
      nativeBridge?.clearSession?.();
    } catch {
      // ignore native bridge errors
    }
  }
  sessionExpired = hadSession;
  closeOpenDialogs();
  state = undefined;
  problem = message;
  problemCode = 'UNAUTHENTICATED';
}

function createModalErrorSlot() {
  const box = el('p', 'modal-error');
  box.setAttribute('role', 'alert');
  box.hidden = true;
  return {
    box,
    clear() {
      box.textContent = '';
      box.hidden = true;
    },
    show(message: string) {
      box.textContent = message;
      box.hidden = false;
    },
  };
}

async function perform(
  type: string,
  payload: Record<string, unknown> = {},
  success?: (value: unknown) => void,
  message = '',
  rerender = true,
  onError?: (errorMessage: string, code: string) => void
) {
  if (busy) return;
  busy = true;
  stateEpoch += 1;
  swrSyncing = false;
  problem = '';
  problemCode = '';
  notice = '';
  noticeAction = null;
  document.body.classList.add('working');
  try {
    const response = await call(type, payload);
    if (response.state) applyIncomingState(response.state);
    if (!response.ok) {
      const errCode = response.error.code || '';
      const errMsg = response.error.message;
      if (errCode === 'UNAUTHENTICATED') {
        handleUnauthenticated(errMsg);
        return;
      }
      if (onError) {
        onError(errMsg, errCode);
      } else {
        problem = errMsg;
        problemCode = errCode;
      }
      return;
    }
    sessionExpired = false;
    if (response.state) persistLiveStateSnapshot(state);
    notice = message;
    success?.(response.value);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : 'The workspace could not be reached. Try again.';
    if (onError) {
      onError(errMsg, '');
    } else {
      problem = errMsg;
      problemCode = '';
    }
  } finally {
    busy = false;
    document.body.classList.remove('working');
    if (rerender) render();
    else renderAlerts();
  }
}

function showError(message: string) {
  problem = message;
  notice = '';
  noticeAction = null;
  renderAlerts();
}

function openDrawer() {
  closeActiveComposerOverlay();
  drawerOpen = true;
  document.body.classList.toggle('drawer-open', true);
  render();
  queueMicrotask(() => {
    document.querySelector<HTMLElement>('#chat-drawer [aria-label="Close menu"]')?.focus();
  });
}

function closeDrawer(restoreFocus = false) {
  drawerOpen = false;
  drawerSearchQuery = '';
  document.body.classList.toggle('drawer-open', false);
  render();
  if (restoreFocus) {
    queueMicrotask(() => {
      document.querySelector<HTMLElement>('[aria-label="Open menu"]')?.focus();
    });
  }
}

function navigate(next: View, resetTask = true) {
  closeOpenDialogs();
  view = next;
  location.hash = next === 'Chat' ? '' : next;
  problem = '';
  notice = '';
  drawerOpen = false;
  drawerSearchQuery = '';
  document.body.classList.toggle('drawer-open', false);
  if (next !== 'Replies') {
    mobileDraftOpen = false;
    createDraftFormOpen = false;
  }
  if (resetTask) selectedTask = '';
  render();
  window.scrollTo({ top: 0 });
}

function renameChatDialog(conv: Conversation) {
  const currentTitle = getChatDisplayTitle(conv);
  const d = modal('Rename chat');
  const form = el('form', 'form-stack');
  const titleField = field('Chat title', 'text', currentTitle, true, 'e.g. Midterm study plan');
  titleField.input.maxLength = 120;
  const actions = el('div', 'modal-actions');
  add(
    actions,
    button('Cancel', () => d.close(), 'button secondary', undefined, true),
    formSubmit(form, 'Save title', () => {
      const nextTitle = titleField.input.value.trim();
      if (!nextTitle) {
        showToast('Enter a chat title.', 'error');
        return;
      }
      localChatTitleOverrides[conv.id] = nextTitle;
      saveLocalChatMeta();
      d.close();
      void call('conversation.rename', { id: conv.id, title: nextTitle })
        .then(res => {
          if (res.ok && res.state) {
            applyIncomingState(res.state);
            persistLiveStateSnapshot(state);
          }
        })
        .catch(() => {});
      showToast('Chat renamed.', 'success');
      render();
    })
  );
  add(form, titleField.wrap, actions);
  d.append(form);
  titleField.input.focus();
  titleField.input.select();
}

function deleteChatDialog(conv: Conversation) {
  const displayTitle = getChatDisplayTitle(conv);
  const d = modal('Delete this chat?');
  const acts = el('div', 'modal-actions');
  add(
    acts,
    button('Cancel', () => d.close(), 'button secondary', undefined, true),
    button(
      'Delete chat',
      () => {
        hiddenChatIds.add(conv.id);
        delete localChatTitleOverrides[conv.id];
        composerDrafts.delete(conv.id);
        delete chatAccountOverrides[conv.id];
        saveLocalChatMeta();
        if (selectedChat === conv.id) {
          selectedChat = '';
          preferNewChat = true;
        }
        d.close();
        void call('conversation.delete', { id: conv.id })
          .then(res => {
            if (res.ok && res.state) {
              applyIncomingState(res.state);
              persistLiveStateSnapshot(state);
              render();
            }
          })
          .catch(() => {});
        showToast('Chat deleted.', 'success');
        render();
      },
      'button danger',
      undefined,
      true
    )
  );
  add(
    d,
    el('p', '', displayTitle),
    el('p', 'muted', 'This thread will be removed from your recent chats list.'),
    acts
  );
}

function sortConversationsNewestFirst(list: Conversation[]): Conversation[] {
  return [...list].sort((a, b) => (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || ''));
}

function deriveChatTitle(prompt: string): string {
  const firstLine = prompt.split('\n').map(l => l.trim()).find(Boolean) || '';
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'New chat';
  return collapsed.length > 48 ? `${collapsed.slice(0, 45).trimEnd()}…` : collapsed;
}

function createQuickConversation() {
  drawerOpen = false;
  closeOpenDialogs();
  selectedChat = '';
  preferNewChat = true;
  starterPromptsOpen = false;
  navigate('Chat');
}

function triggerSync() {
  perform('sync.now', {}, undefined, state?.app.mode === 'demo' ? 'Demo sync complete. Sample data only.' : 'Sync requested.');
}

function providerLabel(id?: string): string {
  return getCatalogEntry(id, state ? getAiStatus(state) : undefined).shortLabel;
}

function tierLabel(tier?: AiBillingTier): string {
  return tier === 'byok_payg' ? 'BYOK pay-as-you-go' : 'Free tier';
}

function getAiStatus(s: UiState): AiStatusLike | undefined {
  return (s.app as AppWithAi).ai;
}

function getAiSettings(s: UiState): SettingsWithAi {
  return s.settings as SettingsWithAi;
}

function getAiKeyMetaList(s: UiState): AiKeyPoolEntryMeta[] {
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

function getRoutinesList(s: UiState): ScheduledRoutine[] {
  return Array.isArray(s.routines) ? s.routines : [];
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAY_FULL_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

interface RoutineStarterTemplate {
  id: string;
  label: string;
  desc: string;
  title: string;
  prompt: string;
  frequency: RoutineFrequency;
  timeOfDay: string;
  dayOfWeek?: number;
  allowCalendarWrite: boolean;
}

const ROUTINE_TEMPLATES: RoutineStarterTemplate[] = [
  {
    id: 'morning-brief',
    label: 'Morning Email & Classroom Brief',
    desc: 'Daily · 08:00 · Drafts & read-only',
    title: 'Morning Email & Classroom Brief',
    prompt: 'Summarize unread priority emails and upcoming Classroom assignments due in the next 48 hours. Draft replies only — never send.',
    frequency: 'daily',
    timeOfDay: '08:00',
    allowCalendarWrite: false,
  },
  {
    id: 'deadline-sync',
    label: 'Deadline Calendar Sync',
    desc: 'Weekdays · 09:00 · Calendar opt-in',
    title: 'Deadline Calendar Sync',
    prompt: 'Check recent Gmail messages and Classroom posts for exams, assignments, or meetings with confirmed dates and add them to my writable calendar.',
    frequency: 'weekdays',
    timeOfDay: '09:00',
    allowCalendarWrite: true,
  },
  {
    id: 'weekly-digest',
    label: 'Weekly Digest',
    desc: 'Weekly · Sun 18:00 · Read-only digest',
    title: 'Weekly Digest',
    prompt: 'Compile a concise weekly digest of completed items, next week’s upcoming deadlines, and any pending reply drafts waiting for my review.',
    frequency: 'weekly',
    timeOfDay: '18:00',
    dayOfWeek: 0,
    allowCalendarWrite: false,
  },
];

function ordinalDay(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${day}th`;
  switch (day % 10) {
    case 1:
      return `${day}st`;
    case 2:
      return `${day}nd`;
    case 3:
      return `${day}rd`;
    default:
      return `${day}th`;
  }
}

function formatRoutineSchedule(r: ScheduledRoutine): string {
  const tz = r.timeZone || state?.settings.timeZone || 'UTC';
  if (r.frequency === 'once') {
    return `One-time · ${r.runDate || 'TBD'} · ${r.timeOfDay} · ${tz}`;
  }
  if (r.frequency === 'hourly') {
    const hrs = r.intervalHours && r.intervalHours >= 1 ? r.intervalHours : 1;
    return `Every ${hrs} ${hrs === 1 ? 'hour' : 'hours'} · ${tz}`;
  }
  if (r.frequency === 'weekdays') return `Weekdays · ${r.timeOfDay} · ${tz}`;
  if (r.frequency === 'weekly') return `Weekly · ${WEEKDAY_NAMES[r.dayOfWeek ?? 1] ?? 'Mon'} · ${r.timeOfDay} · ${tz}`;
  if (r.frequency === 'monthly') {
    const dom = r.dayOfMonth && r.dayOfMonth >= 1 ? r.dayOfMonth : 1;
    return `Monthly · ${ordinalDay(dom)} · ${r.timeOfDay} · ${tz}`;
  }
  return `Daily · ${r.timeOfDay} · ${tz}`;
}

function formatNextRunCountdown(r: ScheduledRoutine): string {
  if (!r.enabled) return 'Paused';
  if (!r.nextRunAt) return r.frequency === 'once' && r.lastRunStatus === 'success' ? 'Completed' : 'Schedule pending';
  const targetMs = Date.parse(r.nextRunAt);
  if (Number.isNaN(targetMs)) return '';
  const diffMs = targetMs - Date.now();
  if (diffMs <= 60_000) return 'Next run in <1m';
  const totalMins = Math.round(diffMs / 60_000);
  if (totalMins < 60) return `Next run in ${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) return remMins > 0 ? `Next run in ${totalHours}h ${remMins}m` : `Next run in ${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `Next run in ${days}d ${remHours}h` : `Next run in ${days}d`;
}

function formatSpendAmount(amountUsd: number, currency: AiCurrency, inrPerUsd: number): string {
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

function formatCapAmount(amount: number, currency: AiCurrency): string {
  const safe = Number.isFinite(amount) ? Math.max(0, amount) : 0;
  if (currency === 'INR') {
    return `₹${formatCount(Math.round(safe))}`;
  }
  return safe % 1 === 0 ? `$${formatCount(safe)}` : `$${safe.toFixed(2)}`;
}

function formatMilestoneText(milestoneUsd: number, currency: AiCurrency, inrPerUsd: number): string {
  const safeUsd = Number.isFinite(milestoneUsd) ? Math.max(0, milestoneUsd) : 1;
  const fx = Number.isFinite(inrPerUsd) && inrPerUsd > 0 ? inrPerUsd : 85;
  if (currency === 'INR') {
    return `$${formatCount(safeUsd)} (≈ ₹${formatCount(Math.round(safeUsd * fx))})`;
  }
  return `$${formatCount(safeUsd)}`;
}

function splitApiKeysInput(raw: string): string[] {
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

function isAiLiveConfigured(s: UiState): boolean {
  const ai = getAiStatus(s);
  return Boolean(ai ? ai.configured : s.app.aiConfigured);
}

function agentStatusSummary(s: UiState): { label: string; tone: 'teal' | 'purple' | 'amber'; dot: 'emerald' | 'violet' | 'amber' } {
  const ai = getAiStatus(s);
  const cfg = getAiSettings(s);
  const provider = ai?.provider || cfg.aiProvider || 'gemini';
  const entry = getCatalogEntry(provider, ai);
  const model = ai?.model || cfg.aiModel || entry.defaultModel || 'custom';
  const tier = ai?.tier || cfg.aiBillingTier || 'free';
  if (s.app.mode === 'demo') {
    return {
      label: ai?.configured ? `${entry.shortLabel} · ${model} · Demo simulation` : 'Demo simulation · Preview agent',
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

function availableModelsFor(provider: AiProviderId, ai?: AiStatusLike): string[] {
  if (ai && ai.provider === provider && ai.availableModels.length) {
    return ai.availableModels;
  }
  return [...getCatalogEntry(provider, ai).models];
}

function jumpToAiSettings() {
  settingsTab = 'ai';
  focusAiSettings = true;
  navigate('Settings');
}

function jumpToUsageSettings() {
  settingsTab = 'usage';
  focusAiUsage = true;
  navigate('Settings');
}

function getAiUsage(s: UiState): AiUsageSummaryLike | undefined {
  return (s as UiStateWithUsage).aiUsage;
}

function getDemoPreviewUsage(): AiUsageSummaryLike {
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

function isTaskOverdue(t: Task, timeZone: string): boolean {
  if (t.status !== 'open') return false;
  const due = t.plannedDue || t.officialDue;
  if (!due || due.kind === 'unknown') return false;
  if (due.kind === 'instant') {
    const ms = Date.parse(due.at);
    return Number.isFinite(ms) && ms < Date.now();
  }
  const todayKey = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: timeZone || 'UTC',
  }).format(new Date());
  return due.date < todayKey;
}

function autoGrowComposer(ta: HTMLTextAreaElement) {
  ta.style.height = 'auto';
  const minH = isViewportMin(641) ? 44 : 38;
  const maxH = 180;
  const next = Math.min(maxH, Math.max(minH, ta.scrollHeight));
  ta.style.height = `${next}px`;
  ta.style.overflowY = ta.scrollHeight > maxH ? 'auto' : 'hidden';
}

function clampedPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function formatPctLabel(value: number): string {
  const safe = clampedPct(value);
  if (safe > 0 && safe < 1) return '<1%';
  return `${Math.round(safe)}%`;
}

function formatTokensCompact(value: number): string {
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

function shortModelLabel(s: UiState): string {
  const ai = getAiStatus(s);
  const cfg = getAiSettings(s);
  if (s.app.mode === 'demo') return 'Demo';
  if (!isAiLiveConfigured(s)) return 'Setup AI';
  const provider = ai?.provider || cfg.aiProvider || 'gemini';
  const model = (ai?.model || cfg.aiModel || getCatalogEntry(provider, ai).defaultModel || '').trim();
  if (!model) return providerLabel(provider);
  const cleaned = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model;
  const compact = cleaned
    .replace(/^gemini-([0-9.]+)-.*$/i, 'Gemini $1')
    .replace(/^gpt-([0-9.]+).*$/i, 'GPT-$1')
    .replace(/^claude-[a-z]+-([0-9]+)-([0-9]+)$/i, 'Claude $1.$2')
    .replace(/:free$/i, '');
  return compact.length > 16 ? `${compact.slice(0, 15)}…` : compact;
}

function createUsageRingSvg(pct: number, size: number, strokeWidth: number, warn: boolean): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const clamped = clampedPct(pct);
  const visualPct = clamped === 0 ? 0 : clamped < 5 ? 5 : clamped;
  const r = (size - strokeWidth) / 2;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - visualPct / 100);
  const center = size / 2;

  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', warn ? 'usage-ring-svg is-warn' : 'usage-ring-svg');

  const track = document.createElementNS(ns, 'circle');
  track.setAttribute('cx', String(center));
  track.setAttribute('cy', String(center));
  track.setAttribute('r', String(r));
  track.setAttribute('stroke', 'var(--border-strong)');
  track.setAttribute('stroke-width', String(strokeWidth));
  svg.append(track);

  const arc = document.createElementNS(ns, 'circle');
  arc.setAttribute('cx', String(center));
  arc.setAttribute('cy', String(center));
  arc.setAttribute('r', String(r));
  arc.setAttribute('stroke', warn ? 'var(--tertiary)' : 'var(--primary)');
  arc.setAttribute('stroke-width', String(strokeWidth));
  arc.setAttribute('stroke-linecap', 'round');
  arc.setAttribute('stroke-dasharray', c.toFixed(3));
  arc.setAttribute('stroke-dashoffset', offset.toFixed(3));
  if (clamped === 0) {
    arc.setAttribute('stroke-opacity', '0');
  }
  arc.setAttribute('transform', `rotate(-90 ${center} ${center})`);
  arc.setAttribute('class', 'usage-ring-arc');
  svg.append(arc);

  return svg;
}

function buildChatUsagePill(usage: AiUsageSummaryLike): HTMLButtonElement {
  const dailyPct = clampedPct(usage.dailyRequestPct);
  const ctxPct = clampedPct(usage.contextPct);
  const weeklyPct = usage.weeklyCapEnabled ? clampedPct(usage.weeklySpendPct ?? 0) : 0;
  const ringPct = Math.max(dailyPct, ctxPct, weeklyPct);
  const isWarn = ringPct >= 85 || Boolean(usage.weeklyCapReached);
  const isPayg = usage.activeTier === 'byok_payg';
  const cur: AiCurrency = usage.currency === 'USD' ? 'USD' : 'INR';
  const fx = Number.isFinite(usage.inrPerUsd) && usage.inrPerUsd > 0 ? usage.inrPerUsd : 85;
  const spentLabel = formatSpendAmount(usage.weeklySpendUsd ?? 0, cur, fx);
  const labelText = isPayg
    ? usage.weeklyCapEnabled && usage.weeklyCapAmount !== null && usage.weeklyCapAmount !== undefined
      ? `${spentLabel} / ${formatCapAmount(usage.weeklyCapAmount, cur)} wk`
      : `${spentLabel} wk · ${formatCount(usage.requestsToday)} req`
    : `${formatCount(usage.requestsToday)} / ${formatCount(usage.dailyRequestLimit)} req · Ctx ${formatPctLabel(ctxPct)}`;
  const pill = button(
    '',
    jumpToUsageSettings,
    isWarn ? 'chat-usage-pill is-warn' : 'chat-usage-pill',
    `AI usage: ${labelText}. Open usage and spending cap settings.`,
    true
  );
  pill.dataset.testid = 'chat-usage-pill';
  pill.dataset.warn = isWarn ? 'true' : 'false';
  const ringWrap = el('span', 'chat-usage-ring');
  ringWrap.append(createUsageRingSvg(ringPct, 20, 2.2, isWarn));
  add(pill, ringWrap, el('span', 'chat-usage-label', labelText));
  return pill;
}

function renderAlerts() {
  const host = document.getElementById('alerts');
  if (!host) return;
  host.replaceChildren();
  if (problem) {
    const alert = el('div', 'alert error', problem);
    alert.setAttribute('role', 'alert');
    host.append(alert);
  } else if (notice) {
    const status = el('div', noticeAction ? 'alert success alert-with-action' : 'alert success');
    status.setAttribute('role', 'status');
    if (noticeAction) {
      const act = noticeAction;
      add(
        status,
        el('span', '', notice),
        button(
          act.label,
          () => {
            notice = '';
            noticeAction = null;
            act.run();
          },
          'button secondary compact'
        )
      );
    } else {
      status.textContent = notice;
    }
    host.append(status);
  }
}

function buildHavenSigninArt(): HTMLDivElement {
  const ns = 'http://www.w3.org/2000/svg';
  const wrap = el('div', 'haven-signin-art');
  wrap.setAttribute('aria-hidden', 'true');

  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 320 148');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('class', 'haven-signin-orbit-svg');

  const addSvg = (tag: string, attrs: Record<string, string>) => {
    const node = document.createElementNS(ns, tag);
    Object.keys(attrs).forEach(k => node.setAttribute(k, attrs[k]));
    svg.appendChild(node);
    return node;
  };

  // Concentric soft teal orbital rings (zero gradients)
  addSvg('circle', {
    cx: '160',
    cy: '74',
    r: '64',
    stroke: 'var(--primary-line)',
    'stroke-width': '1.25',
    'stroke-dasharray': '4 5',
  });
  addSvg('circle', {
    cx: '160',
    cy: '74',
    r: '46',
    stroke: 'var(--primary-line)',
    'stroke-width': '1.25',
  });

  // 3 subtle pastel orbiting dots: Sky Gmail, Apricot Calendar, Sage Classroom
  addSvg('circle', { cx: '104', cy: '44', r: '10', fill: 'var(--info-bg)', stroke: 'var(--info-line)', 'stroke-width': '1.25' });
  addSvg('circle', { cx: '104', cy: '44', r: '4.5', fill: 'var(--info)' });

  addSvg('circle', { cx: '218', cy: '56', r: '10', fill: 'var(--warn-bg)', stroke: 'var(--warn-line)', 'stroke-width': '1.25' });
  addSvg('circle', { cx: '218', cy: '56', r: '4.5', fill: 'var(--warning)' });

  addSvg('circle', { cx: '176', cy: '117', r: '10', fill: 'var(--success-bg)', stroke: 'var(--success-line)', 'stroke-width': '1.25' });
  addSvg('circle', { cx: '176', cy: '117', r: '4.5', fill: 'var(--success)' });

  // Center rounded teal badge using Haven orbital mark
  const centerBadge = el('div', 'haven-signin-center');
  centerBadge.append(orbitMark(24));

  add(wrap, svg, centerBadge);
  return wrap;
}

function agendaToneForTask(t: Task): { cls: string; tag: string } {
  if (t.kind === 'classroom' || t.sourceRefs.some(r => r.type === 'classroom')) {
    return { cls: 'is-classroom', tag: 'Classroom RO' };
  }
  if (t.sourceRefs.some(r => r.type === 'gmail')) {
    return { cls: 'is-gmail', tag: 'Gmail' };
  }
  if (t.category === 'meeting' || t.category === 'interview' || t.category === 'exam' || t.linkedEvent) {
    return { cls: 'is-calendar', tag: categoryLabels[t.category || 'meeting'] };
  }
  return { cls: 'is-ai', tag: t.category ? categoryLabels[t.category] : 'Task' };
}

function shortDueLabel(due?: Due): string {
  if (!due || due.kind === 'unknown') return 'No date';
  if (due.kind === 'date') {
    const dt = new Date(`${due.date}T12:00:00Z`);
    if (Number.isNaN(dt.getTime())) return due.date;
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(dt);
  }
  return dateLabel(due.at);
}

function triggerCommandPalette(): void {
  if (!state) return;
  const s = state;
  closeActiveComposerOverlay();
  openCommandPalette({
    state: {
      ...s,
      conversations: visibleConversations(s).map(c => ({ ...c, title: getChatDisplayTitle(c) })),
    },
    activeView: view === 'Settings' && settingsTab === 'usage' ? 'Settings:usage' : view,
    isDark: getTheme() === 'dark',
    onNavigate: target => navigate(target as View),
    onSelectChat: id => {
      selectedChat = id;
      preferNewChat = false;
      starterPromptsOpen = false;
      pendingScrollToBottom = true;
      navigate('Chat');
    },
    onNewChat: createQuickConversation,
    onToggleTheme: () => {
      applyTheme(getTheme() === 'dark' ? 'light' : 'dark');
      render();
    },
    onOpenDraft: draftId => {
      selectedDraft = draftId;
      mobileDraftOpen = true;
      navigate('Replies');
    },
    onRunRoutine: routineId => {
      const r = getRoutinesList(s).find(item => item.id === routineId);
      if (!r) {
        navigate('Routines');
        return;
      }
      navigate('Routines');
      perform(
        'routine.runNow',
        { id: r.id },
        value => {
          const val = value as { routine?: ScheduledRoutine; message?: ChatMessage } | undefined;
          const convId = val?.routine?.conversationId || val?.message?.conversationId;
          if (convId) {
            selectedChat = convId;
            preferNewChat = false;
            noticeAction = {
              label: 'Open in Ask AI',
              run: () => {
                selectedChat = convId;
                preferNewChat = false;
                navigate('Chat');
              },
            };
          }
        },
        `Ran "${r.title}". Review results in Ask AI.`
      );
    },
    onOpenSettingsTab: tab => {
      settingsTab = (tab as SettingsTab) || 'usage';
      if (settingsTab === 'usage') focusAiUsage = true;
      navigate('Settings');
    },
  });
}

function openMobilePulseForState(s: UiState): void {
  openMobilePulseSheet({
    state: s,
    onOpenDraft: draftId => {
      selectedDraft = draftId;
      mobileDraftOpen = true;
      navigate('Replies');
    },
    onApproveDraft: draft => {
      const latest = state?.drafts.find(d => d.id === draft.id);
      if (!latest) return;
      if (latest.importedUnreviewed) {
        showToast('Review this imported draft in Drafts before sending.', 'error');
        return;
      }
      if (!latest.userContent.trim() || !latest.body.trim()) {
        showToast('Add reply content in Drafts before sending.', 'error');
        return;
      }
      confirmReply(latest);
    },
    onOpenTask: taskId => {
      selectedTask = taskId;
      navigate('Tasks');
    },
    onNavigate: target => navigate(target as View),
    onDismissSpendAlert: alertId => {
      void perform(
        'ai.usage.alerts.dismiss',
        alertId ? { alertId } : {},
        undefined,
        'Spend alert dismissed.'
      );
    },
  });
}

function buildHavenLeftRail(
  s: UiState,
  reviewCount: number,
  draftCount: number,
  enabledRoutineCount: number
): HTMLElement {
  const nativeBridge = getNativeBridge();
  const initial = s.app.owner[0]?.toUpperCase() || 'O';
  const rail = el('aside', 'haven-rail');
  rail.setAttribute('aria-label', 'Workspace sidebar');

  // Brand lockup (non-button so topbar OrbitDesk button stays unique for strict locators)
  const brandLockup = el('div', 'haven-rail-brand');
  const brandBadge = el('span', 'brand-orb');
  brandBadge.append(orbitMark(22));
  const brandCopy = el('div', 'haven-rail-brand-copy');
  add(
    brandCopy,
    el('span', 'brand-name', 'OrbitDesk'),
    el('span', 'haven-rail-brand-sub', 'Personal Workspace')
  );
  add(brandLockup, brandBadge, brandCopy);

  // Unified primary navigation (matches Mobile Bottom Dock labels & icons 1:1)
  const primarySection = el('div', 'haven-rail-section');
  const nav = el('nav', 'haven-rail-nav');
  nav.setAttribute('aria-label', 'Primary navigation');

  const mkItem = (
    label: string,
    glyph: IconName,
    active: boolean,
    onClick: () => void,
    count = 0,
    tone = 'teal',
    subtle = false,
    ariaLabel?: string
  ) => {
    const cls = `haven-rail-item${subtle ? ' is-subtle' : ''}${active ? ' active' : ''}`;
    const b = button('', onClick, cls, ariaLabel || label, true);
    b.append(icon(glyph, subtle ? 15 : 16), el('span', 'haven-rail-item-label', label));
    if (count > 0) {
      const c = badge(String(count), tone);
      c.setAttribute('aria-hidden', 'true');
      b.append(c);
    }
    if (active) b.setAttribute('aria-current', 'page');
    return b;
  };

  add(
    nav,
    mkItem('Today', 'dashboard', view === 'Dashboard', () => navigate('Dashboard')),
    mkItem('Ask AI', 'spark', view === 'Chat', () => navigate('Chat')),
    mkItem('Drafts', 'replies', view === 'Replies', () => navigate('Replies'), draftCount, 'coral'),
    mkItem('Schedule', 'clock', view === 'Routines', () => navigate('Routines'), enabledRoutineCount, 'teal'),
    mkItem('Accounts', 'accounts', view === 'Accounts', () => navigate('Accounts'))
  );
  primarySection.append(nav);

  // Secondary workspace views (matches Mobile Drawer secondary views 1:1)
  const secondarySection = el('div', 'haven-rail-section');
  const secondaryNav = el('nav', 'haven-rail-nav');
  secondaryNav.setAttribute('aria-label', 'Workspace tools');
  add(
    secondaryNav,
    mkItem('Task Triage', 'tasks', view === 'Tasks', () => navigate('Tasks'), reviewCount, 'amber', true),
    mkItem('Routing Rules', 'routing', view === 'Routing', () => navigate('Routing'), 0, 'teal', true),
    mkItem('Activity Log', 'activity', view === 'Activity', () => navigate('Activity'), 0, 'teal', true),
    mkItem('Usage & Caps', 'shield', view === 'Settings' && settingsTab === 'usage', jumpToUsageSettings, 0, 'teal', true)
  );
  add(secondarySection, el('p', 'eyebrow', 'More'), secondaryNav);

  // Compact Recent chats section (top 8 newest-first, with inline hover Rename/Delete)
  const recentChats = visibleConversations(s).slice(0, 8);
  const chatsSection = el('div', 'haven-rail-section');
  const chatsList = el('div', 'haven-rail-chats');
  if (recentChats.length) {
    recentChats.forEach(c => {
      const displayTitle = getChatDisplayTitle(c);
      const isCurrent = view === 'Chat' && c.id === selectedChat;
      const row = el('div', `chat-thread-row ${isCurrent ? 'active' : ''}`.trim());
      const selectBtn = button(
        displayTitle,
        () => {
          selectedChat = c.id;
          preferNewChat = false;
          starterPromptsOpen = false;
          pendingScrollToBottom = true;
          navigate('Chat');
        },
        `haven-rail-chat-item ${isCurrent ? 'active' : ''}`,
        undefined,
        true
      );
      const rowActions = el('div', 'chat-row-actions');
      const renameBtn = iconBtn(
        'edit',
        () => renameChatDialog(c),
        `Rename ${displayTitle}`,
        'chat-row-action-btn',
        13,
        true
      );
      const deleteBtn = iconBtn(
        'trash',
        () => deleteChatDialog(c),
        `Delete ${displayTitle}`,
        'chat-row-action-btn is-danger',
        13,
        true
      );
      add(rowActions, renameBtn, deleteBtn);
      add(row, selectBtn, rowActions);
      chatsList.append(row);
    });
  } else {
    chatsList.append(el('p', 'xs subtle', 'No chats yet.'));
  }
  add(chatsSection, el('p', 'eyebrow', 'Recent chats'), chatsList);

  // Compact Connected Accounts list with colored dots
  const acctsSection = el('div', 'haven-rail-section');
  const acctsBox = el('div', 'haven-rail-accounts');
  if (s.accounts.length) {
    s.accounts.slice(0, 4).forEach((a, idx) => {
      const row = el('div', 'haven-rail-account-row');
      const dot = el('span', 'acct-dot');
      dot.dataset.acctIdx = String(idx % 6);
      if (a.paused || a.status !== 'active') dot.style.opacity = '0.45';
      dot.setAttribute('aria-hidden', 'true');
      const hasWrite = a.capabilities.some(c => c.endsWith('.write') || c === 'mail.send');
      const stateTag = a.status === 'reconnect' || a.status === 'blocked'
        ? 'Fix'
        : a.paused
          ? 'Paused'
          : !hasWrite
            ? 'RO'
            : '';
      add(row, dot, el('span', 'haven-rail-account-email', a.label || a.email));
      if (stateTag) {
        row.append(el('span', 'xs subtle', stateTag));
      }
      acctsBox.append(row);
    });
  } else {
    const emptyRow = el('div', 'haven-rail-account-row');
    emptyRow.append(el('span', 'xs subtle', 'No accounts connected yet'));
    acctsBox.append(emptyRow);
  }
  add(acctsSection, el('p', 'eyebrow', 'Connected Accounts'), acctsBox);

  // Weekly Spend / Usage Anchor Card with circular SVG ring (uses synced demo preview when unpopulated)
  const aiUsage = getAiUsage(s) || (s.app.mode === 'demo' ? getDemoPreviewUsage() : undefined);
  let ringPct = 0;
  let isWarn = false;
  let anchorTitle = 'Usage & Caps';
  let anchorVal = 'Preview';
  let anchorSub = s.app.mode === 'demo' ? 'Demo sample' : 'Open usage caps';
  if (aiUsage) {
    const dailyPct = clampedPct(aiUsage.dailyRequestPct);
    const weeklyPct = aiUsage.weeklyCapEnabled ? clampedPct(aiUsage.weeklySpendPct ?? 0) : 0;
    const isPayg = aiUsage.activeTier === 'byok_payg';
    ringPct = isPayg ? (aiUsage.weeklyCapEnabled ? weeklyPct : Math.min(100, dailyPct)) : dailyPct;
    isWarn = ringPct >= 85 || Boolean(aiUsage.weeklyCapReached);
    const cur: AiCurrency = aiUsage.currency === 'USD' ? 'USD' : 'INR';
    const fx = Number.isFinite(aiUsage.inrPerUsd) && aiUsage.inrPerUsd > 0 ? aiUsage.inrPerUsd : 85;
    if (isPayg) {
      const spent = formatSpendAmount(aiUsage.weeklySpendUsd ?? 0, cur, fx);
      anchorTitle = 'Weekly spend';
      anchorVal =
        aiUsage.weeklyCapEnabled && aiUsage.weeklyCapAmount !== null && aiUsage.weeklyCapAmount !== undefined
          ? `${spent} / ${formatCapAmount(aiUsage.weeklyCapAmount, cur)} wk`
          : `${spent} wk`;
      anchorSub = aiUsage.weeklyCapReached ? 'Cap reached · Tap to review' : 'API budget';
    } else {
      anchorTitle = s.app.mode === 'demo' && !getAiUsage(s) ? 'Daily usage (Demo)' : 'Daily usage';
      anchorVal = `${formatCount(aiUsage.requestsToday)} / ${formatCount(aiUsage.dailyRequestLimit)} req`;
      anchorSub = s.app.mode === 'demo' && !getAiUsage(s) ? 'Sample preview telemetry' : 'Free tier request count';
    }
  }
  const spendAnchor = button(
    '',
    jumpToUsageSettings,
    isWarn ? 'haven-spend-anchor is-warn' : 'haven-spend-anchor',
    `AI usage: ${anchorVal}. Open Usage and Caps.`,
    true
  );
  const ringWrap = el('span', 'haven-spend-ring');
  add(ringWrap, createUsageRingSvg(ringPct, 44, 3.4, isWarn), el('span', 'haven-spend-ring-val', formatPctLabel(ringPct)));
  const spendCopy = el('span', 'haven-spend-copy');
  add(
    spendCopy,
    el('span', 'haven-spend-title', anchorTitle),
    el('span', 'haven-spend-val', anchorVal),
    el('span', 'haven-spend-sub', anchorSub)
  );
  add(spendAnchor, ringWrap, spendCopy);

  // Slim 56px horizontal rail footer (prevents clipping Usage & Caps and Accounts at 1440x900)
  const footer = el('div', 'haven-rail-footer');
  const ownerRow = el('div', 'haven-rail-owner');
  const ownerEmail = el('span', 'haven-rail-owner-email', s.app.owner);
  ownerEmail.title = s.app.owner;
  add(ownerRow, el('div', 'owner-avatar', initial), ownerEmail);

  const footActions = el('div', 'haven-rail-footer-actions');
  const railThemeBtn = themeToggleBtn('haven-rail-icon-btn theme-toggle');
  const railSettingsBtn = iconBtn('settings', () => navigate('Settings'), 'Settings', 'haven-rail-icon-btn', 16, true);
  footActions.append(railThemeBtn, railSettingsBtn);

  if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
    const railSwitchBtn = iconBtn('server', () => openSwitchServerDialog(), 'Switch server', 'haven-rail-icon-btn', 16, true);
    footActions.append(railSwitchBtn);
  }

  const railSignOutBtn = iconBtn(
    'logout',
    () => {
      void signOutWorkspace();
    },
    'Sign out',
    'haven-rail-icon-btn is-danger',
    16,
    true
  );
  footActions.append(railSignOutBtn);

  add(footer, ownerRow, footActions);
  const railScroll = el('div', 'haven-rail-scroll');
  add(
    railScroll,
    primarySection,
    el('div', 'haven-rail-divider'),
    secondarySection,
    el('div', 'haven-rail-divider'),
    chatsSection,
    el('div', 'haven-rail-divider'),
    acctsSection,
    spendAnchor
  );
  add(rail, brandLockup, railScroll, footer);
  return rail;
}

function buildHavenPulseRail(s: UiState): HTMLElement {
  const rail = el('aside', 'haven-pulse-rail');
  rail.setAttribute('aria-label', 'Today pulse');

  // Today date header + Live/Demo pill
  const head = el('div', 'haven-pulse-head');
  const todayFormatted = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: s.settings.timeZone || 'UTC',
  }).format(new Date());
  add(
    head,
    el('span', 'haven-pulse-title', `Today · ${todayFormatted}`),
    badge(s.app.mode === 'demo' ? 'Demo' : 'Live', s.app.mode === 'demo' ? 'amber' : 'teal')
  );
  rail.append(head);

  // Upcoming Schedule card (up to 3 open tasks as Amie-style pastel strips)
  const scheduleCard = el('section', 'haven-pulse-card');
  const schedHead = el('div', 'haven-pulse-card-head');
  add(
    schedHead,
    el('p', 'eyebrow', 'Upcoming Schedule'),
    button('All', () => navigate('Tasks'), 'text-button', 'View all tasks', true)
  );
  scheduleCard.append(schedHead);

  const upcomingTasks = s.tasks
    .filter(t => t.status === 'open')
    .slice()
    .sort((a, b) => (taskDateKey(a) || '9999-99-99').localeCompare(taskDateKey(b) || '9999-99-99'))
    .slice(0, 3);

  if (upcomingTasks.length) {
    const list = el('div', 'haven-pulse-list');
    upcomingTasks.forEach(t => {
      const { cls, tag } = agendaToneForTask(t);
      const overdue = isTaskOverdue(t, s.settings.timeZone);
      const item = button(
        '',
        () => {
          selectedTask = t.id;
          navigate('Tasks');
        },
        `haven-agenda-block ${cls}${overdue ? ' is-overdue' : ''}`,
        `Open task ${t.title}`,
        true
      );
      const metaRow = el('div', 'haven-agenda-meta-row');
      add(metaRow, el('span', 'haven-agenda-meta', `${tag} · ${shortDueLabel(t.plannedDue || t.officialDue)}`));
      if (overdue) {
        const overdueBadge = badge('Overdue', 'coral');
        overdueBadge.classList.add('haven-overdue-pill');
        metaRow.append(overdueBadge);
      }
      add(item, metaRow, el('span', 'haven-agenda-title', t.title));
      list.append(item);
    });
    scheduleCard.append(list);
  } else {
    scheduleCard.append(el('p', 'xs muted', 'All clear — no upcoming deadlines right now.'));
  }
  rail.append(scheduleCard);

  // Pending Approval card if any unsent draft exists
  const unsentDrafts = s.drafts.filter(d => d.status === 'draft');
  const featuredDraft =
    unsentDrafts.find(d => !d.importedUnreviewed && d.userContent.trim() && d.body.trim()) ||
    unsentDrafts[0];
  if (featuredDraft) {
    // Deduplicate simultaneous Approve & Send buttons when the active chat already shows this draft card
    const activeThreadDraftIds = new Set<string>();
    if (view === 'Chat') {
      if (selectedChat) {
        (s.messages as MessageWithAgent[])
          .filter(m => m.conversationId === selectedChat)
          .forEach(m => {
            (m.pendingActions ?? []).forEach(act => {
              if (act.kind === 'confirm_send_draft') activeThreadDraftIds.add(act.draftId);
            });
          });
      }
      agentStreamActions.forEach(act => {
        if (act.kind === 'confirm_send_draft') activeThreadDraftIds.add(act.draftId);
      });
    }
    const isReviewingInChat = activeThreadDraftIds.has(featuredDraft.id);
    const canApprove = !featuredDraft.importedUnreviewed && Boolean(featuredDraft.userContent.trim()) && Boolean(featuredDraft.body.trim());
    const approvalCard = el('section', 'haven-pulse-card is-approval');
    const aHead = el('div', 'haven-pulse-card-head');
    add(
      aHead,
      badge(isReviewingInChat ? 'Reviewing in chat' : 'Approval needed', isReviewingInChat ? 'teal' : 'coral'),
      el('span', 'xs subtle', `v${featuredDraft.version}`)
    );
    const snippet = (featuredDraft.body || featuredDraft.userContent || 'Empty draft — review before sending.').trim();
    const preview = snippet.length > 120 ? `${snippet.slice(0, 117)}…` : snippet;
    const acts = el('div', 'haven-pulse-actions');
    if (!isReviewingInChat) {
      const approveBtn = button(
        'Approve & Send',
        () => {
          const latest = state?.drafts.find(d => d.id === featuredDraft.id);
          if (!latest) return;
          if (latest.importedUnreviewed) {
            showError('Review this imported draft in Drafts before sending.');
            return;
          }
          if (!latest.userContent.trim() || !latest.body.trim()) {
            showError('Add reply content in Drafts before sending.');
            return;
          }
          confirmReply(latest);
        },
        'button accent-send compact',
        'Approve & Send'
      );
      approveBtn.disabled = !canApprove;
      acts.append(approveBtn);
    }
    const editBtn = button(
      isReviewingInChat ? 'Edit in Drafts' : 'Edit',
      () => {
        selectedDraft = featuredDraft.id;
        mobileDraftOpen = true;
        navigate('Replies');
      },
      'button secondary compact',
      'Edit draft in Drafts',
      true
    );
    acts.append(editBtn);
    add(
      approvalCard,
      aHead,
      el('h4', '', featuredDraft.subject || '(No subject)'),
      el('p', 'xs muted break', `To: ${featuredDraft.to.join(', ') || 'No recipients'}`),
      el('p', 'xs prewrap', preview),
      acts
    );
    rail.append(approvalCard);
  }

  // Active Spend Milestone card
  const aiUsage = getAiUsage(s);
  const activeAlerts = Array.isArray(aiUsage?.activeSpendAlerts)
    ? aiUsage.activeSpendAlerts.filter(a => !a.dismissed)
    : [];
  if (activeAlerts.length > 0) {
    const latestAlert: AiSpendAlert = activeAlerts[activeAlerts.length - 1];
    const alertCur: AiCurrency = latestAlert.currency === 'USD' ? 'USD' : 'INR';
    const alertFx = Number.isFinite(latestAlert.inrPerUsd) && latestAlert.inrPerUsd > 0 ? latestAlert.inrPerUsd : 85;
    const milestoneCard = el('section', aiUsage?.weeklyCapReached ? 'haven-pulse-card is-alert is-cap' : 'haven-pulse-card is-alert');
    const mHead = el('div', 'haven-pulse-card-head');
    add(mHead, badge('Spend milestone', aiUsage?.weeklyCapReached ? 'coral' : 'purple'), el('span', 'xs subtle', latestAlert.weekKey));
    const msg = `Paid API spend crossed ${formatMilestoneText(latestAlert.milestoneUsd, alertCur, alertFx)} · Weekly total ${formatSpendAmount(latestAlert.spendUsd, alertCur, alertFx)}.`;
    const mActs = el('div', 'haven-pulse-actions');
    add(
      mActs,
      button('View caps', jumpToUsageSettings, 'button secondary compact', 'Open usage and caps', true),
      button(
        'Dismiss',
        () =>
          perform(
            'ai.usage.alerts.dismiss',
            activeAlerts.length === 1 ? { alertId: latestAlert.id } : {},
            undefined,
            'Spend alert dismissed.'
          ),
        'button secondary compact',
        'Dismiss milestone alert'
      )
    );
    add(milestoneCard, mHead, el('p', 'xs', msg), mActs);
    rail.append(milestoneCard);
  }

  return rail;
}

function buildHavenMobileNav(draftCount: number): HTMLElement {
  const nav = el('nav', 'haven-mobile-nav');
  nav.setAttribute('aria-label', 'Quick navigation');
  const tabs: { target: View; label: string; glyph: IconName; badgeCount?: number }[] = [
    { target: 'Dashboard', label: 'Today', glyph: 'dashboard' },
    { target: 'Chat', label: 'Ask AI', glyph: 'spark' },
    { target: 'Replies', label: 'Drafts', glyph: 'replies', badgeCount: draftCount },
    { target: 'Routines', label: 'Schedule', glyph: 'clock' },
    { target: 'Accounts', label: 'Accounts', glyph: 'accounts' },
  ];
  tabs.forEach(tab => {
    const active = view === tab.target;
    const count = tab.badgeCount || 0;
    const b = button(
      '',
      () => navigate(tab.target),
      `haven-mobile-nav-item ${active ? 'active' : ''}`,
      count > 0 ? `${tab.label} (${count} pending)` : tab.label,
      true
    );
    const iconWrap = el('span', 'haven-mobile-nav-icon-wrap');
    iconWrap.append(icon(tab.glyph, 17));
    if (count > 0) {
      const countBadge = el('span', 'haven-mobile-nav-badge', count > 9 ? '9+' : String(count));
      countBadge.setAttribute('aria-hidden', 'true');
      iconWrap.append(countBadge);
    }
    b.append(iconWrap, el('span', 'haven-mobile-nav-label', tab.label));
    if (active) b.setAttribute('aria-current', 'page');
    nav.append(b);
  });
  return nav;
}

function buildBootSkeleton(): HTMLElement {
  const wrap = el('div', 'main');
  wrap.setAttribute('aria-busy', 'true');
  wrap.setAttribute('aria-label', 'Loading OrbitDesk workspace');
  const stack = el('div', 'skeleton-stack');
  stack.dataset.testid = 'boot-skeleton';
  for (let i = 0; i < 3; i += 1) {
    const card = el('div', 'skeleton-card');
    if (i === 0) {
      add(
        card,
        el('div', 'skeleton-line is-title'),
        el('div', 'skeleton-line is-med'),
        el('div', 'skeleton-line is-pill')
      );
    } else {
      add(
        card,
        el('div', 'skeleton-line is-short'),
        el('div', 'skeleton-line is-long'),
        el('div', 'skeleton-line is-med')
      );
    }
    stack.append(card);
  }
  wrap.append(stack);
  return wrap;
}

function render() {
  if (activeApprovalObserver) {
    activeApprovalObserver.disconnect();
    activeApprovalObserver = null;
  }
  document.body.classList.toggle('drawer-open', Boolean(state && drawerOpen));

  if (!state) {
    if (problemCode === 'UNAUTHENTICATED') {
      const nativeBridge = getNativeBridge();
      const loginUrl = `${location.origin}/oauth/login`;
      const serverHost = getConnectedServerHost();
      const screen = el('div', 'auth-screen');
      const card = el('section', 'panel auth-card');
      const cardHead = el('div', 'auth-card-head');
      const brandRow = el('div', 'auth-brand-row');
      const orb = el('div', 'brand-orb auth-orb');
      orb.append(orbitMark(24));
      add(brandRow, orb, el('span', 'auth-brand-wordmark', 'OrbitDesk'));
      add(cardHead, brandRow, themeToggleBtn('topbar-icon-btn theme-toggle auth-theme-btn'));

      const serverRow = el('div', 'auth-server-row');
      const hostPill = el('span', 'auth-server-pill');
      hostPill.dataset.testid = 'auth-server-pill';
      add(hostPill, icon('server', 13), el('span', '', serverHost));
      serverRow.append(hostPill);
      if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
        const switchBtn = button(
          'Switch server',
          () => openSwitchServerDialog(),
          'text-button auth-switch-server',
          'Switch server',
          true
        );
        serverRow.append(switchBtn);
      }

      const hintWrap = el('label', 'field auth-hint-field');
      const hintInput = el('input', 'auth-hint-input');
      hintInput.type = 'email';
      hintInput.autocomplete = 'email';
      hintInput.dataset.focusKey = 'auth-hint-input';
      hintInput.placeholder = 'name@example.com';
      hintInput.value = signInLoginHint;
      hintInput.addEventListener('input', () => {
        signInLoginHint = hintInput.value;
      });
      add(hintWrap, el('span', 'field-label', 'Specific Google account (optional)'), hintInput);

      const actions = el('div', 'auth-actions');
      const signInBtn = button(
        '',
        () => {
          const trimmedHint = signInLoginHint.trim();
          const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedHint);
          const targetUrl = validEmail ? `${loginUrl}?login_hint=${encodeURIComponent(trimmedHint)}` : loginUrl;
          openExternalAuthUrl(targetUrl);
        },
        'button google-signin-btn full auth-signin-btn',
        'Continue with Google',
        true
      );
      add(signInBtn, googleMark(18), el('span', '', 'Continue with Google'));
      actions.append(hintWrap, signInBtn);
      if (nativeBridge?.isNative?.()) {
        actions.append(
          el(
            'p',
            'xs muted auth-device-tip',
            "Already on your phone? Pick it from Chrome's account list instead of 'Use another account'."
          )
        );
      }

      const trustList = el('ul', 'auth-trust-list');
      [
        'Google Classroom stays strictly read-only.',
        'Email replies always wait for your explicit approval.',
        'API keys stay encrypted server-side — never in your browser.',
      ].forEach(line => {
        const li = el('li', 'auth-trust-item');
        add(li, icon('check', 13), el('span', '', line));
        trustList.append(li);
      });

      add(
        card,
        cardHead,
        buildHavenSigninArt(),
        el('p', 'eyebrow', 'Private AI Workspace'),
        el('h1', '', 'Sign in with Google'),
        el(
          'p',
          'muted auth-subtitle',
          'Connect your Gmail, Calendar, Classroom, and Workspace apps with a private, bring-your-own-key AI agent.'
        ),
        serverRow
      );
      if (sessionExpired) {
        const expiredNotice = el('div', 'alert warn', 'Your session expired — please sign in again.');
        expiredNotice.setAttribute('role', 'status');
        card.append(expiredNotice);
      }
      const authOfflineSlot = el('div');
      authOfflineSlot.id = 'offline-banner-slot';
      authOfflineSlot.hidden = true;
      const legalRow = el('div', 'setup-legal-links auth-legal-links');
      const privacyLink = el('a', 'setup-legal-link', 'Privacy Policy');
      privacyLink.href = '/privacy';
      privacyLink.target = '_blank';
      privacyLink.rel = 'noopener noreferrer';
      const termsLink = el('a', 'setup-legal-link', 'Terms of Service');
      termsLink.href = '/terms';
      termsLink.target = '_blank';
      termsLink.rel = 'noopener noreferrer';
      add(legalRow, privacyLink, el('span', 'setup-legal-sep', '·'), termsLink);
      add(card, actions, trustList, legalRow);
      add(screen, card);
      root.replaceChildren(authOfflineSlot, screen);
      updateOfflineBannerSlot();
      return;
    }

    if (problem) {
      root.replaceChildren(empty('Workspace unavailable', problem, 'alert'));
      const wrap = el('div', 'empty');
      wrap.style.paddingTop = '0';
      const tryActs = el('div', 'form-actions');
      tryActs.style.justifyContent = 'center';
      tryActs.append(button('Try again', () => perform('state.get'), 'button primary', undefined, true));
      const nativeBridge = getNativeBridge();
      if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
        tryActs.append(button('Switch server', () => openSwitchServerDialog(), 'button secondary', undefined, true));
      }
      wrap.append(tryActs);
      root.append(wrap);
      return;
    }

    root.replaceChildren(buildBootSkeleton());
    return;
  }

  const s = state;
  loadLocalChatMeta(s.app.owner);
  const nativeBridge = getNativeBridge();
  const reviewCount = s.tasks.filter(isReviewTask).length;
  const draftCount = s.drafts.filter(d => d.status === 'draft').length;
  const enabledRoutineCount = getRoutinesList(s).filter(r => r.enabled).length;
  const syncInfo = latestSyncSummary(s);
  const initial = s.app.owner[0]?.toUpperCase() || 'O';
  const isChatView = view === 'Chat';
  const isDesktop = isViewportMin(1024);
  const showPulseRail = isViewportMin(1280) && (view === 'Chat' || view === 'Dashboard');

  // Preserve active scroll offsets & focused element + caret selection across render()
  const savedAccountScrollLeft = root.querySelector<HTMLElement>('.account-access-scroll')?.scrollLeft ?? 0;
  const savedStarterScrollLeft = root.querySelector<HTMLElement>('.starter-chips')?.scrollLeft ?? 0;
  const savedRailScrollTop = root.querySelector<HTMLElement>('.haven-rail-scroll')?.scrollTop ?? 0;
  const savedPulseScrollTop = root.querySelector<HTMLElement>('.haven-pulse-rail')?.scrollTop ?? 0;
  const prevChatScroller = root.querySelector<HTMLElement>('.chat-messages');
  const savedChatScrollTop = prevChatScroller?.scrollTop ?? 0;
  const prevChatWasNearBottom = prevChatScroller
    ? prevChatScroller.scrollHeight - prevChatScroller.scrollTop - prevChatScroller.clientHeight < 64
    : true;
  const sameChatAsLast = isChatView && lastRenderedChatId === selectedChat;

  const prevActive = document.activeElement as HTMLElement | null;
  let savedFocusKey = '';
  let savedSelStart: number | null = null;
  let savedSelEnd: number | null = null;
  if (prevActive && root.contains(prevActive)) {
    savedFocusKey = prevActive.dataset.focusKey || (prevActive.id ? `#${prevActive.id}` : '');
    if (prevActive instanceof HTMLTextAreaElement || prevActive instanceof HTMLInputElement) {
      try {
        savedSelStart = prevActive.selectionStart;
        savedSelEnd = prevActive.selectionEnd;
      } catch {
        // ignore input types that do not support selection
      }
    }
  }

  root.replaceChildren();
  const shell = el('div', isChatView ? 'shell is-chat' : 'shell');
  const layout = el('div', showPulseRail ? 'haven-layout has-pulse-rail' : 'haven-layout');
  const center = el('div', 'haven-main-col');

  // Slim unified topbar: mobile controls; desktop contextual 56px bar with ⌘K + single primary CTA
  const topbar = el('header', 'app-topbar');
  const topLeft = el('div', 'app-topbar-left');
  const menuBtn = iconBtn('menu', openDrawer, 'Open menu', 'topbar-icon-btn topbar-menu-btn', 18, true);
  menuBtn.setAttribute('aria-expanded', String(drawerOpen));
  menuBtn.setAttribute('aria-controls', 'chat-drawer');
  const brandBtn = button('', () => navigate('Chat'), 'topbar-brand', 'OrbitDesk', true);
  const orb = el('span', 'topbar-orb');
  orb.append(orbitMark(18));
  add(brandBtn, orb, el('span', 'topbar-brand-name', 'OrbitDesk'));
  const activeHeading = view === 'Settings' && settingsTab === 'usage' ? 'Usage & Caps' : viewHeadings[view];
  const desktopContextLabel = el(
    isDesktop ? 'h1' : 'span',
    'app-topbar-desktop-label app-topbar-title',
    activeHeading
  );
  const offlineSub = el('span', 'app-topbar-subtitle', 'Cached');
  offlineSub.dataset.offlineSub = 'true';
  offlineSub.hidden = isBrowserOnline();
  add(topLeft, menuBtn, brandBtn, desktopContextLabel, isDesktop ? offlineSub : false);

  const topRight = el('div', 'app-topbar-right');
  if (swrSyncing) {
    const syncingBadge = el('span', 'badge swr-sync-badge');
    syncingBadge.dataset.testid = 'swr-syncing-indicator';
    syncingBadge.setAttribute('role', 'status');
    syncingBadge.setAttribute('aria-live', 'polite');
    syncingBadge.setAttribute('aria-label', 'Syncing workspace');
    add(syncingBadge, el('span', 'swr-sync-dot'), el('span', 'swr-sync-label', 'Syncing…'));
    topRight.append(syncingBadge);
  }
  if (!isDesktop) {
    const newChatBtn = button('', createQuickConversation, 'topbar-new-btn', 'New chat');
    add(newChatBtn, icon('plus', 14), el('span', 'topbar-new-label', 'New'));
    const topbarThemeBtn = themeToggleBtn('topbar-icon-btn theme-toggle topbar-theme-btn');
    const settingsBtn = iconBtn('settings', () => navigate('Settings'), 'Settings', 'topbar-icon-btn topbar-settings-btn', 16, true);
    add(topRight, newChatBtn, topbarThemeBtn, settingsBtn);
  } else {
    if (view !== 'Chat' && view !== 'Settings') {
      topRight.append(iconBtn('sync', triggerSync, 'Sync now', 'topbar-icon-btn', 15));
    }
    const cmdkBtn = button(
      '',
      triggerCommandPalette,
      'cmdk-trigger',
      'Open command palette (⌘K)',
      true
    );
    cmdkBtn.dataset.testid = 'cmdk-trigger';
    add(cmdkBtn, icon('search', 14), el('span', '', 'Search…'), el('kbd', 'cmdk-trigger-kbd', '⌘K'));
    topRight.append(cmdkBtn);

    // Single view-appropriate primary CTA on desktop
    if (view === 'Chat') {
      const cta = button('', createQuickConversation, 'button primary app-topbar-cta', 'New chat');
      add(cta, icon('plus', 14), el('span', '', 'New chat'));
      topRight.append(cta);
    } else if (view === 'Dashboard' || view === 'Tasks') {
      const cta = button('', () => taskDialog(), 'button primary app-topbar-cta', 'Quick task');
      add(cta, icon('plus', 14), el('span', '', 'Quick task'));
      topRight.append(cta);
    } else if (view === 'Routines') {
      const cta = button('', () => routineDialog(), 'button primary app-topbar-cta', 'New routine');
      add(cta, icon('plus', 14), el('span', '', 'New routine'));
      topRight.append(cta);
    } else if (view === 'Accounts') {
      const cta = button('', () => connectDialog(), 'button primary app-topbar-cta', 'Connect account');
      add(cta, icon('plus', 14), el('span', '', 'Connect account'));
      topRight.append(cta);
    } else if (view === 'Replies') {
      const hasGmailSources = s.sources.some(x => x.type === 'gmail');
      const cta = button(
        '',
        () => {
          if (hasGmailSources) {
            createDraftFormOpen = !createDraftFormOpen;
            mobileDraftOpen = false;
            render();
          } else {
            composerDrafts.set(PENDING_NEW_CHAT_KEY, 'Draft a reply to my latest email');
            createQuickConversation();
          }
        },
        'button primary app-topbar-cta',
        hasGmailSources ? 'New draft' : 'Draft with Ask AI'
      );
      add(cta, icon(hasGmailSources ? 'plus' : 'spark', 14), el('span', '', hasGmailSources ? 'New draft' : 'Draft with Ask AI'));
      topRight.append(cta);
    }
  }
  add(topbar, topLeft, topRight);

  // Main workspace area
  const main = el('main', isChatView ? 'main main-chat' : 'main');

  if (!isChatView && !(view === 'Replies' && mobileDraftOpen)) {
    const viewHead = el('header', 'view-header is-topbar-deduped');
    const viewHeadTitle = el('div', 'view-header-title');
    add(viewHeadTitle, el('p', 'eyebrow', viewEyebrows[view]), el('h1', '', activeHeading));
    const actions = el('div', 'top-actions');
    if (view !== 'Settings') {
      const pill = el('span', 'sync-pill');
      add(pill, el('span', `sync-dot ${syncInfo.warn ? 'amber' : ''}`), el('span', '', syncInfo.text));
      add(actions, pill, button('Sync now', triggerSync, 'button secondary'));
      if (view === 'Dashboard') {
        const quickAdd = button('', () => taskDialog(), 'button primary', 'Quick task');
        quickAdd.append(icon('plus', 15), el('span', '', 'Quick task'));
        actions.append(quickAdd);
      }
    }
    add(viewHead, viewHeadTitle, actions);
    main.append(viewHead);
  }

  const hasNativeDemoBar = Boolean(nativeBridge?.isNative?.() && s.app.mode === 'demo');
  if (s.app.mode === 'demo' && !hasNativeDemoBar) {
    const demo = el('div', isChatView ? 'demo-banner compact' : 'demo-banner');
    add(demo, badge('DEMO', 'amber'), el('span', '', 'Demo workspace · Sample data only. No connected Google accounts or live sends.'));
    main.append(demo);
  } else if (s.app.mode !== 'demo' && (!s.app.storageReady || s.app.setupRequired.length)) {
    const setup = el('div', isChatView ? 'demo-banner compact' : 'demo-banner');
    add(
      setup,
      badge('SETUP', 'amber'),
      el('span', '', s.app.setupRequired.length ? s.app.setupRequired.join(' · ') : 'Application storage is not configured yet')
    );
    main.append(setup);
  }

  const alerts = el('div');
  alerts.id = 'alerts';
  main.append(alerts);

  const content = el('div', isChatView ? 'view-content chat-view-content' : 'view-content');
  main.append(content);

  switch (view) {
    case 'Dashboard':
      dashboard(content, syncInfo);
      break;
    case 'Tasks':
      tasks(content);
      break;
    case 'Chat':
      chat(content);
      break;
    case 'Replies':
      replies(content);
      break;
    case 'Routines':
      routinesView(content);
      break;
    case 'Accounts':
      accounts(content);
      break;
    case 'Routing':
      renderRoutingView(content, {
        state: s,
        selectedRule,
        onSelectRule: ruleId => {
          selectedRule = ruleId;
          render();
        },
        isBusy: () => busy,
        perform,
        showError,
      });
      break;
    case 'Activity':
      renderActivityView(content, {
        state: s,
        formatDate: dateLabel,
      });
      break;
    case 'Settings':
      settings(content);
      break;
  }

  add(center, topbar, main);
  add(
    layout,
    isDesktop ? buildHavenLeftRail(s, reviewCount, draftCount, enabledRoutineCount) : false,
    center,
    showPulseRail ? buildHavenPulseRail(s) : false
  );
  const offlineSlot = el('div');
  offlineSlot.id = 'offline-banner-slot';
  offlineSlot.hidden = true;
  const mobileNavSkirt = !isDesktop ? el('div', 'haven-mobile-nav-skirt') : false;
  if (mobileNavSkirt) mobileNavSkirt.setAttribute('aria-hidden', 'true');
  add(shell, offlineSlot, layout, mobileNavSkirt, !isDesktop ? buildHavenMobileNav(draftCount) : false);

  // Slide-out navigation drawer (mobile & secondary tools; no bottom-dock duplication)
  if (drawerOpen) {
    const backdrop = el('div', 'drawer-backdrop');
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) closeDrawer(true);
    });
    const drawer = el('aside', 'chat-drawer');
    drawer.id = 'chat-drawer';
    drawer.dataset.testid = 'chat-drawer';
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'true');
    drawer.setAttribute('aria-label', 'Workspace menu');

    const dHead = el('div', 'drawer-head');
    const dBrand = el('div', 'drawer-brand');
    const dOrb = el('div', 'brand-orb drawer-orb');
    dOrb.append(orbitMark(18));
    add(dBrand, dOrb, el('span', 'brand-name', 'OrbitDesk'));
    add(dHead, dBrand, iconBtn('close', () => closeDrawer(true), 'Close menu', 'icon-button', 16, true));

    const newChatDrawerBtn = button(
      '+ New chat',
      () => {
        closeDrawer(false);
        createQuickConversation();
      },
      'button primary full drawer-new-btn'
    );

    // Live Recent Chats search
    const searchWrap = el('div', 'drawer-search-wrap');
    const searchGlyph = el('span', 'drawer-search-icon');
    searchGlyph.setAttribute('aria-hidden', 'true');
    searchGlyph.append(icon('search', 14));
    const searchInput = el('input', 'drawer-search-input');
    searchInput.type = 'search';
    searchInput.autocomplete = 'off';
    searchInput.placeholder = 'Search recent chats…';
    searchInput.value = drawerSearchQuery;
    searchInput.dataset.testid = 'drawer-search-input';
    searchInput.setAttribute('aria-label', 'Search recent chats');
    const searchClear = iconBtn(
      'close',
      () => {
        drawerSearchQuery = '';
        searchInput.value = '';
        searchClear.hidden = true;
        populateDrawerChats('');
        searchInput.focus();
      },
      'Clear chat search',
      'drawer-search-clear',
      12,
      true
    );
    searchClear.hidden = !drawerSearchQuery;
    add(searchWrap, searchGlyph, searchInput, searchClear);

    const drawerBody = el('div', 'drawer-body');

    const convSection = el('div', 'drawer-section');
    convSection.append(el('p', 'eyebrow drawer-eyebrow', 'Recent chats'));
    const convList = el('div', 'drawer-conv-list');
    const allVisibleChats = visibleConversations(s);

    const populateDrawerChats = (query: string) => {
      convList.replaceChildren();
      const q = query.trim().toLowerCase();
      const filtered = q
        ? allVisibleChats.filter(c => getChatDisplayTitle(c).toLowerCase().includes(q))
        : allVisibleChats;
      filtered.forEach(c => {
        const displayTitle = getChatDisplayTitle(c);
        const isCurrent = isChatView && c.id === selectedChat;
        const row = el('div', 'drawer-conv-row');
        const itemBtn = button(
          displayTitle,
          () => {
            selectedChat = c.id;
            preferNewChat = false;
            starterPromptsOpen = false;
            pendingScrollToBottom = true;
            navigate('Chat');
          },
          `drawer-conv-item ${isCurrent ? 'active' : ''}`,
          undefined,
          true
        );
        const actions = el('div', 'chat-row-actions');
        add(
          actions,
          iconBtn('edit', () => renameChatDialog(c), `Rename ${displayTitle}`, 'chat-row-action-btn', 13, true),
          iconBtn('trash', () => deleteChatDialog(c), `Delete ${displayTitle}`, 'chat-row-action-btn is-danger', 13, true)
        );
        add(row, itemBtn, actions);
        convList.append(row);
      });
      if (!filtered.length) {
        convList.append(el('p', 'xs subtle', q ? 'No matching chats.' : 'No chats yet.'));
      }
    };

    populateDrawerChats(drawerSearchQuery);
    searchInput.addEventListener('input', () => {
      drawerSearchQuery = searchInput.value;
      searchClear.hidden = !drawerSearchQuery;
      populateDrawerChats(drawerSearchQuery);
    });
    convSection.append(convList);

    // Secondary Views (no duplication of the 5 bottom-dock tabs)
    const secondaryNav = el('nav', 'drawer-nav');
    secondaryNav.setAttribute('aria-label', 'Secondary views');
    secondaryNav.append(el('p', 'eyebrow drawer-eyebrow', 'More views'));
    const mkDrawerNavBtn = (label: string, glyph: IconName, active: boolean, onClick: () => void, count = 0, tone = 'amber') => {
      const b = button('', onClick, `nav-item ${active ? 'active' : ''}`, label, true);
      b.append(icon(glyph, 17), el('span', 'nav-label', label));
      if (count > 0) {
        const c = badge(String(count), tone);
        c.setAttribute('aria-hidden', 'true');
        b.append(c);
      }
      if (active) b.setAttribute('aria-current', 'page');
      return b;
    };
    add(
      secondaryNav,
      mkDrawerNavBtn('Task Triage', 'tasks', view === 'Tasks', () => navigate('Tasks'), reviewCount, 'amber'),
      mkDrawerNavBtn('Routing Rules', 'routing', view === 'Routing', () => navigate('Routing')),
      mkDrawerNavBtn('Activity Log', 'activity', view === 'Activity', () => navigate('Activity')),
      mkDrawerNavBtn('Usage & Caps', 'shield', view === 'Settings' && settingsTab === 'usage', () => {
        closeDrawer(false);
        jumpToUsageSettings();
      })
    );
    if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
      secondaryNav.append(
        mkDrawerNavBtn('Switch server', 'server', false, () => {
          closeDrawer(false);
          openSwitchServerDialog();
        })
      );
    }

    add(drawerBody, convSection, secondaryNav);

    // Pinned slim 56px horizontal drawer footer
    const drawerFoot = el('div', 'drawer-foot');
    const footOwner = el('div', 'drawer-foot-owner');
    const footEmail = el('span', 'drawer-foot-email', s.app.owner);
    footEmail.title = s.app.owner;
    add(footOwner, el('div', 'owner-avatar', initial), footEmail);

    const footActions = el('div', 'drawer-foot-actions');
    const drawerThemeBtn = themeToggleBtn('drawer-foot-btn theme-toggle');
    const drawerSettingsBtn = iconBtn('settings', () => navigate('Settings'), 'Settings', 'drawer-foot-btn', 16, true);
    const drawerSignOutBtn = iconBtn(
      'logout',
      () => {
        void signOutWorkspace();
      },
      'Sign out',
      'drawer-foot-btn drawer-signout-btn',
      16,
      true
    );
    add(footActions, drawerThemeBtn, drawerSettingsBtn, drawerSignOutBtn);
    add(drawerFoot, footOwner, footActions);

    add(drawer, dHead, newChatDrawerBtn, searchWrap, drawerBody, drawerFoot);
    backdrop.append(drawer);
    shell.append(backdrop);
  }

  root.append(shell);

  // Restore scroll offsets cleanly across re-renders
  const nextAccountScroll = root.querySelector<HTMLElement>('.account-access-scroll');
  if (nextAccountScroll && savedAccountScrollLeft > 0) {
    nextAccountScroll.scrollLeft = savedAccountScrollLeft;
  }
  const nextStarterScroll = root.querySelector<HTMLElement>('.starter-chips');
  if (nextStarterScroll && savedStarterScrollLeft > 0) {
    nextStarterScroll.scrollLeft = savedStarterScrollLeft;
  }
  const nextRailScroll = root.querySelector<HTMLElement>('.haven-rail-scroll');
  if (nextRailScroll && savedRailScrollTop > 0) {
    nextRailScroll.scrollTop = savedRailScrollTop;
  }
  const nextPulseScroll = root.querySelector<HTMLElement>('.haven-pulse-rail');
  if (nextPulseScroll && savedPulseScrollTop > 0) {
    nextPulseScroll.scrollTop = savedPulseScrollTop;
  }
  if (isChatView) {
    const nextChatScroller = root.querySelector<HTMLElement>('.chat-messages');
    const shouldScrollBottom = pendingScrollToBottom || !sameChatAsLast || prevChatWasNearBottom;
    pendingScrollToBottom = false;
    lastRenderedChatId = selectedChat;
    if (nextChatScroller) {
      queueMicrotask(() => {
        nextChatScroller.scrollTop = shouldScrollBottom ? nextChatScroller.scrollHeight : savedChatScrollTop;
      });
    }
  } else {
    lastRenderedChatId = '';
  }

  updateOfflineBannerSlot();
  renderAlerts();
  void syncPushStatusFromEdge(s);

  // Restore focused element identity + caret selection when not superseded by drawer open
  if (savedFocusKey && !drawerOpen) {
    const target = savedFocusKey.startsWith('#')
      ? document.getElementById(savedFocusKey.slice(1))
      : root.querySelector<HTMLElement>(`[data-focus-key="${savedFocusKey}"]`);
    if (target) {
      target.focus({ preventScroll: true });
      if (
        (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) &&
        savedSelStart !== null &&
        savedSelEnd !== null
      ) {
        try {
          target.setSelectionRange(savedSelStart, savedSelEnd);
        } catch {
          // ignore
        }
      }
    }
  }
}

function dashboard(host: HTMLElement, syncInfo: { text: string; warn: boolean }) {
  const s = state!;
  const open = s.tasks.filter(t => t.status === 'open');
  const completed = s.tasks.filter(t => t.status === 'complete');
  const review = open.filter(isReviewTask);
  const draftsCount = s.drafts.filter(d => d.status === 'draft').length;
  const accountCount = new Set(s.accounts.map(a => a.email.toLowerCase())).size;
  const totalTracked = open.length + completed.length;
  const momentumPct = totalTracked > 0 ? Math.round((completed.length / totalTracked) * 100) : 0;
  const allCaps = new Set<string>(s.accounts.flatMap(a => a.capabilities));

  // 1. Crisp 88px Executive Briefing Strip (replaces 280px marketing hero so Horizon + Timeline sit above the fold)
  const strip = el('section', 'briefing-strip');
  strip.dataset.testid = 'today-briefing-strip';

  const stripMain = el('div', 'briefing-strip-main');
  const stripHead = el('div', 'briefing-strip-head');
  const formattedToday = new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    timeZone: s.settings.timeZone || 'UTC',
  }).format(new Date());
  add(
    stripHead,
    el('h2', 'briefing-strip-greeting', timeOfDayGreeting()),
    el('span', 'briefing-strip-date', formattedToday)
  );

  const metrics = el('div', 'briefing-metrics');
  const mkMetric = (label: string, tone: string, onClick: () => void) => {
    const pill = button('', onClick, `briefing-metric-pill ${tone}`, label, true);
    const dot = el('span', 'briefing-metric-dot');
    dot.setAttribute('aria-hidden', 'true');
    add(pill, dot, el('span', '', label));
    return pill;
  };
  add(
    metrics,
    mkMetric(
      `${review.length} flagged`,
      review.length > 0 ? 'tone-amber' : 'tone-teal',
      () => {
        taskFilter = 'review';
        navigate('Tasks');
      }
    ),
    mkMetric(
      `${draftsCount} draft${draftsCount === 1 ? '' : 's'}`,
      draftsCount > 0 ? 'tone-coral' : 'tone-teal',
      () => navigate('Replies')
    ),
    mkMetric(
      `${open.length} open`,
      'tone-teal',
      () => {
        taskFilter = 'open';
        navigate('Tasks');
      }
    ),
    mkMetric(
      `${accountCount} account${accountCount === 1 ? '' : 's'}`,
      'tone-sky',
      () => navigate('Accounts')
    )
  );
  add(stripMain, stripHead, metrics);

  const stripActions = el('div', 'briefing-strip-actions');
  const briefBtn = button(
    '',
    () => {
      const prompt = 'Give me a concise briefing of my urgent emails, pending drafts, and upcoming deadlines today.';
      const aiReady = s.app.mode === 'demo' || (isAiLiveConfigured(s) && s.settings.aiEnabled && s.settings.aiConsent);
      selectedChat = '';
      preferNewChat = true;
      if (aiReady && isBrowserOnline()) {
        navigate('Chat');
        void submitAgentRun(prompt);
      } else {
        composerDrafts.set(PENDING_NEW_CHAT_KEY, prompt);
        navigate('Chat');
      }
    },
    'button primary briefing-ai-btn',
    'Brief me with AI',
    true
  );
  add(briefBtn, icon('spark', 15), el('span', '', 'Brief me with AI'));
  stripActions.append(briefBtn);

  add(strip, stripMain, stripActions);
  host.append(strip);

  // 2. Bento Middle Row: Interactive 7-Day Horizon + Momentum (or 3-step Getting Started when 0 tasks) + Category Bars
  const mid = el('div', 'bento-mid');

  const weekCard = el('section', 'bento-card');
  const wHead = el('div', 'week-head');
  add(
    wHead,
    el('h2', '', "This week's horizon"),
    selectedDay
      ? button('Show all days', () => {
          selectedDay = '';
          render();
        }, 'text-button')
      : el('span', 'xs subtle', s.settings.timeZone)
  );
  const weekStrip = el('div', 'week-strip');
  const days = buildWeekDays(s.tasks);
  const activeKey = selectedDay || days[1]?.key || '';
  days.forEach(d => {
    const pillBtn = button(
      '',
      () => {
        selectedDay = selectedDay === d.key ? '' : d.key;
        render();
      },
      `day-pill ${activeKey === d.key ? 'active' : ''}`,
      `${d.dayName} ${d.dayNum}`
    );
    const dots = el('span', 'day-dots');
    d.dots.forEach(col => {
      const dot = el('span', 'day-dot');
      dot.style.background = col;
      dots.append(dot);
    });
    add(pillBtn, el('span', 'day-pill-name', d.dayName), el('span', 'day-pill-num', d.dayNum), dots);
    weekStrip.append(pillBtn);
  });
  add(weekCard, wHead, weekStrip);

  // Momentum Donut Ring Card — OR crisp 3-step getting-started checklist when 0 tasks exist
  const momCard = el('section', 'bento-card momentum-card');
  if (totalTracked === 0) {
    const hasAccount = s.accounts.some(a => a.status === 'active');
    const hasAi = s.app.mode === 'demo' || isAiLiveConfigured(s);
    const stepsWrap = el('div', 'momentum-info');
    stepsWrap.dataset.testid = 'today-getting-started';
    add(stepsWrap, el('p', 'eyebrow', 'Get started'));
    const stepsList = el('div', 'list-stack');
    const mkStartStep = (label: string, done: boolean, onClick: () => void) => {
      const btn = button('', onClick, 'text-button', label, true);
      add(btn, icon(done ? 'check' : 'spark', 14), el('span', '', label));
      return btn;
    };
    add(
      stepsList,
      mkStartStep(hasAccount ? '1. Account connected' : '1. Connect Google or Zoho account', hasAccount, () => navigate('Accounts')),
      mkStartStep(hasAi ? '2. AI assistant ready' : '2. Add your AI API key', hasAi, jumpToAiSettings),
      mkStartStep('3. Ask AI to find deadlines or add a task', false, () => navigate('Chat'))
    );
    stepsWrap.append(stepsList);
    momCard.append(stepsWrap);
  } else {
    const ringWrap = el('div', 'momentum-ring-wrap');
    add(ringWrap, momentumRing(momentumPct, 84), el('span', 'momentum-ring-val', `${momentumPct}%`));
    const momInfo = el('div', 'momentum-info');
    add(
      momInfo,
      el('p', 'eyebrow', 'Orbit momentum'),
      el('p', 'momentum-big', `${open.length} open · ${completed.length} done`),
      el('p', 'xs muted', `${review.length} need review · ${draftsCount} reply draft${draftsCount === 1 ? '' : 's'}`)
    );
    add(momCard, ringWrap, momInfo);
  }

  // Live Category Sparkline Card
  const barCard = el('section', 'bento-card');
  barCard.append(el('p', 'eyebrow', 'By category'));
  const barStack = el('div', 'cat-bars');
  const barDefs: { label: string; count: number; color: string }[] = [
    { label: 'Exams', count: open.filter(t => t.category === 'exam').length, color: 'var(--acct-4)' },
    { label: 'Assignments', count: open.filter(t => t.category === 'assignment' || t.kind === 'classroom').length, color: 'var(--primary)' },
    { label: 'Interviews', count: open.filter(t => t.category === 'interview' || t.category === 'meeting').length, color: 'var(--acct-2)' },
    { label: 'Needs review', count: review.length, color: 'var(--acct-3)' },
  ];
  const maxBar = Math.max(1, ...barDefs.map(b => b.count));
  barDefs.forEach(b => {
    const row = el('div', 'cat-bar-row');
    const track = el('div', 'cat-bar-track');
    const fill = el('div', 'cat-bar-fill');
    fill.style.width = `${b.count ? Math.max(14, Math.round((b.count / maxBar) * 100)) : 6}%`;
    fill.style.background = b.count ? b.color : 'var(--border)';
    track.append(fill);
    add(row, el('span', 'cat-bar-label', `${b.label} (${b.count})`), track);
    barStack.append(row);
  });
  barCard.append(barStack);

  add(mid, weekCard, momCard, barCard);
  host.append(mid);

  // 3. Up Next Timeline + Connected Orbit Health (placed above the 9-app Workspace strip!)
  const grid = el('div', 'columns');
  const upNext = panel();
  const upHead = el('div', 'panel-head');
  const visibleTasks = selectedDay ? open.filter(t => taskDateKey(t) === selectedDay) : open;
  add(
    upHead,
    el('h2', '', selectedDay ? `Scheduled for ${selectedDay}` : 'Up next on your timeline'),
    button(`View all ${open.length} tasks →`, () => navigate('Tasks'), 'text-button')
  );
  upNext.append(upHead);
  if (!visibleTasks.length) {
    upNext.append(
      empty(
        selectedDay ? 'Clear horizon on this day' : 'Room to breathe',
        selectedDay ? 'Click the day pill again to see all open items.' : 'Add a task to start planning your orbit.',
        'tasks'
      )
    );
  } else {
    const list = el('div', 'task-list');
    visibleTasks.slice(0, 4).forEach(t => list.append(taskRow(t)));
    upNext.append(list);
  }

  const side = panel(
    'Connected orbit health',
    s.app.mode === 'demo' ? 'Simulated sample connections. No live Google data is accessed.' : 'Saved privately in your OrbitDesk workspace.'
  );
  if (s.accounts.length) {
    const stack = el('div', 'health-stack');
    s.accounts.forEach((a, idx) => {
      const warn = a.status === 'reconnect' || a.status === 'blocked';
      const hc = el('div', `health-card ${warn ? 'warn' : ''}`);
      const orb = el('div', `acc-orb ${warn ? 'warn' : idx % 2 === 1 ? 'violet' : ''}`, a.email[0]?.toUpperCase() || 'G');
      const hcCopy = el('div', 'health-copy');
      const sub = a.error
        ? a.error
        : s.app.mode === 'demo'
          ? 'Sample account · no live connection'
          : `${a.backgroundReady ? 'Background ready' : 'Direct access'} · ${a.lastSync ? dateLabel(a.lastSync) : 'not synced yet'}`;
      add(hcCopy, el('div', 'health-email', a.email), el('p', `xs ${a.error ? 'amber' : 'subtle'}`, sub));
      const st = a.paused ? 'Paused' : a.status === 'active' ? 'Connected' : a.status === 'reconnect' ? 'Needs reconnect' : a.status === 'blocked' ? 'Blocked' : 'Disconnected';
      const stKind = a.status === 'active' && !a.paused ? 'teal' : a.status === 'disconnected' ? '' : 'amber';
      add(hc, orb, hcCopy, badge(st, stKind));
      stack.append(hc);
    });
    side.append(stack);
  }

  const hBadges = el('div', 'health-badges');
  const remLabel = s.settings.remindersCalendar
    ? `Reminders: ${calendarName(s.settings.remindersCalendar.connectionId, s.settings.remindersCalendar.calendarId)}`
    : 'Reminders: Off';
  add(
    hBadges,
    badge(remLabel, s.settings.remindersCalendar ? 'teal wrap' : 'wrap'),
    badge(s.settings.automationEnabled ? 'Automation: Active' : 'Automation: Paused', s.settings.automationEnabled ? 'teal' : ''),
    badge(
      s.settings.aiEnabled && s.settings.aiConsent && isAiLiveConfigured(s)
        ? `AI: ${providerLabel(getAiStatus(s)?.provider || getAiSettings(s).aiProvider)}`
        : s.app.mode === 'demo'
          ? 'AI: Demo simulation'
          : 'AI is off',
      'purple'
    ),
    badge(syncInfo.text, syncInfo.warn ? 'amber' : 'blue')
  );
  add(side, hBadges, button('Manage connected accounts', () => navigate('Accounts'), 'button secondary full'));

  add(grid, upNext, side);
  host.append(grid);

  // 4. 9 Google Workspace Apps Quick-Access Strip (moved BELOW timeline)
  const appsCard = el('section', 'bento-card workspace-apps-card');
  const appsHead = el('div', 'week-head');
  add(
    appsHead,
    el('h2', '', 'Connected Google Workspace · 9 apps'),
    button('Manage permissions →', () => navigate('Accounts'), 'text-button')
  );
  const appsGrid = el('div', 'workspace-apps-grid');
  const appDefs: { name: string; glyph: IconName; tone: string; active: boolean; mode: string; target: View }[] = [
    { name: 'Gmail', glyph: 'replies', tone: 'coral', active: allCaps.has('mail.read') || allCaps.has('mail.send'), mode: allCaps.has('mail.send') ? 'Read & Send*' : allCaps.has('mail.read') ? 'Read-only' : 'Opt-in', target: 'Replies' },
    { name: 'Calendar', glyph: 'calendar', tone: 'azure', active: allCaps.has('calendar.list') || allCaps.has('calendar.read') || allCaps.has('calendar.write'), mode: allCaps.has('calendar.write') ? 'Read & Write' : allCaps.has('calendar.read') ? 'Read-only' : allCaps.has('calendar.list') ? 'List only' : 'Opt-in', target: 'Routing' },
    { name: 'Classroom', glyph: 'cap', tone: 'teal', active: allCaps.has('classroom.read'), mode: allCaps.has('classroom.read') ? 'Read-only' : 'Opt-in', target: 'Tasks' },
    { name: 'Tasks', glyph: 'tasks', tone: 'azure', active: allCaps.has('tasks.read') || allCaps.has('tasks.write'), mode: allCaps.has('tasks.write') ? 'Read & Write' : allCaps.has('tasks.read') ? 'Read-only' : 'Opt-in', target: 'Tasks' },
    { name: 'Drive', glyph: 'folder', tone: 'amber', active: allCaps.has('drive.read'), mode: allCaps.has('drive.read') ? 'Read-only' : 'Opt-in', target: 'Accounts' },
    { name: 'Docs', glyph: 'doc', tone: 'info', active: allCaps.has('docs.read') || allCaps.has('docs.write'), mode: allCaps.has('docs.write') ? 'Read & Write' : allCaps.has('docs.read') ? 'Read-only' : 'Opt-in', target: 'Accounts' },
    { name: 'Sheets', glyph: 'table', tone: 'teal', active: allCaps.has('sheets.read') || allCaps.has('sheets.write'), mode: allCaps.has('sheets.write') ? 'Read & Write' : allCaps.has('sheets.read') ? 'Read-only' : 'Opt-in', target: 'Accounts' },
    { name: 'Contacts', glyph: 'contacts', tone: 'muted', active: allCaps.has('contacts.read'), mode: allCaps.has('contacts.read') ? 'Read-only' : 'Opt-in', target: 'Accounts' },
    { name: 'Slides', glyph: 'slides', tone: 'amber', active: allCaps.has('slides.read'), mode: allCaps.has('slides.read') ? 'Read-only' : 'Opt-in', target: 'Accounts' },
  ];
  appDefs.forEach(def => {
    const tileBtn = button('', () => navigate(def.target), `ws-app-tile ${def.active ? 'active' : ''}`, `${def.name}: ${def.mode}`);
    const ico = el('div', `ws-app-icon ${def.tone}`);
    ico.append(icon(def.glyph, 16));
    const txt = el('div', 'ws-app-copy');
    add(txt, el('span', 'ws-app-name', def.name), el('span', 'ws-app-mode', def.mode));
    add(tileBtn, ico, txt);
    appsGrid.append(tileBtn);
  });
  add(appsCard, appsHead, appsGrid);
  host.append(appsCard);
}

function taskRow(t: Task, selected = false): HTMLElement {
  const v = taskVisual(t);
  const row = el('article', `task-row ${t.status === 'complete' ? 'done' : ''} ${selected ? 'selected' : ''}`);
  const accent = el('span', `task-accent ${v.tone}`);
  accent.setAttribute('aria-hidden', 'true');
  const tile = categoryTile(t);

  const main = el('div', 'task-main');
  const due = t.plannedDue || t.officialDue;
  const duePrefix = t.plannedDue ? 'Planned' : 'Official';
  const approx = !t.plannedDue && (t.officialDue.kind === 'date' || t.officialDue.kind === 'unknown');
  add(
    main,
    button(
      t.title,
      () => {
        selectedTask = t.id;
        view = 'Tasks';
        location.hash = 'Tasks';
        render();
        if (window.innerWidth <= 640) window.scrollTo({ top: 0 });
      },
      'task-title'
    ),
    el('p', `task-due ${approx && t.status === 'open' ? 'approx' : ''}`, `${duePrefix}: ${dueLabel(due)}`)
  );
  if (t.flagReason) main.append(el('p', 'task-reason', t.flagReason));

  const tags = el('div', 'row-tags');
  add(tags, badge(t.kind === 'manual' ? 'Manual' : t.kind === 'gmail' ? 'Gmail' : 'Classroom', t.kind === 'classroom' ? 'purple' : 'blue'));
  if (t.category) tags.append(badge(categoryLabels[t.category] || t.category, t.category === 'other' ? 'amber' : v.badgeKind));
  if (t.confidence === 'review') tags.append(badge('Review', 'amber'));
  if (t.importedUnreviewed) tags.append(badge('Review imported', 'amber'));
  if (t.lastChange) tags.append(badge(t.lastChange, 'amber wrap'));
  main.append(tags);

  const actions = el('div', 'row-actions');
  if (t.status === 'dismissed' || t.status === 'complete') {
    actions.append(iconBtn('restore', () => perform('task.restore', { id: t.id, version: t.version }, undefined, 'Task restored.'), `Restore ${t.title}`));
  }
  if (t.status === 'open') {
    const completeMsg = t.kind === 'classroom' ? 'Marked complete. Coursework is not submitted.' : 'Task marked complete.';
    actions.append(
      iconBtn('check', () => perform('task.complete', { id: t.id, version: t.version }, undefined, completeMsg), `Complete ${t.title}`)
    );
  }
  if (t.status !== 'dismissed') {
    actions.append(
      iconBtn('close', () => perform('task.dismiss', { id: t.id, version: t.version }, undefined, 'Task dismissed. Future syncs respect this choice.'), `Dismiss ${t.title}`, 'icon-button dismiss', 15)
    );
  }
  add(row, accent, tile, main, actions);
  return row;
}

function tasks(host: HTMLElement) {
  const s = state!;
  const counts: Record<string, number> = {
    open: s.tasks.filter(t => t.status === 'open').length,
    review: s.tasks.filter(isReviewTask).length,
    complete: s.tasks.filter(t => t.status === 'complete').length,
    dismissed: s.tasks.filter(t => t.status === 'dismissed').length,
    all: s.tasks.length,
  };

  const toolbar = el('div', 'section-toolbar');
  const tabs = el('div', 'tabs');
  [
    { label: 'Open', value: 'open' },
    { label: 'Needs review', value: 'review' },
    { label: 'Completed', value: 'complete' },
    { label: 'Dismissed', value: 'dismissed' },
    { label: 'All', value: 'all' },
  ].forEach(f => {
    const tBtn = button(
      '',
      () => {
        taskFilter = f.value;
        selectedTask = '';
        render();
      },
      `tab ${taskFilter === f.value ? 'active' : ''}`,
      f.label,
      true
    );
    tBtn.append(el('span', '', f.label));
    const c = el('span', 'tab-count', `(${counts[f.value]})`);
    c.setAttribute('aria-hidden', 'true');
    tBtn.append(c);
    tabs.append(tBtn);
  });

  const addBtn = button('', () => taskDialog(), 'button primary mobile-only-cta', 'Add task');
  addBtn.append(icon('plus', 15), el('span', '', 'Add task'));
  add(toolbar, tabs, addBtn);
  host.append(toolbar);

  const filtered = s.tasks.filter(t =>
    taskFilter === 'review' ? isReviewTask(t) : taskFilter === 'all' || t.status === taskFilter
  );

  const task = s.tasks.find(t => t.id === selectedTask);
  if (task) host.classList.add('tasks-detail-open');
  const grid = el('div', task ? 'task-detail-grid has-selection' : 'task-detail-grid');

  const listPanel = panel();
  if (!filtered.length) {
    listPanel.append(
      empty(
        'Nothing here yet',
        taskFilter === 'dismissed'
          ? 'Dismissed tasks will appear here. You can restore them any time.'
          : 'Create a task or sync an authorized source.',
        'tasks'
      )
    );
  } else {
    const list = el('div', 'task-list');
    filtered.forEach(t => list.append(taskRow(t, t.id === selectedTask)));
    listPanel.append(list);
  }
  grid.append(listPanel);

  const inspector = panel();
  inspector.classList.add('inspector-panel');

  if (!task) {
    inspector.append(
      empty(
        'Select a task to inspect',
        'Official deadlines and personal plans stay separate. Date-only entries default to 8 PM IST on Calendar without altering the source.',
        'calendar'
      )
    );
  } else {
    const head = el('div', 'inspector-head');
    const headCopy = el('div', 'inspector-head-copy');
    add(headCopy, el('p', 'eyebrow', `Task inspector · ${task.status} v${task.version}`), el('h3', 'inspector-title', task.title));
    add(
      head,
      categoryTile(task, 'lg'),
      headCopy,
      button('Close details', () => {
        selectedTask = '';
        render();
      }, 'text-button')
    );
    inspector.append(head);

    const flagParts = [task.flagReason ? `Flag reason: ${task.flagReason}` : '', task.lastChange ? `Source update: ${task.lastChange}` : ''].filter(Boolean);
    if (flagParts.length) inspector.append(el('p', 'inspector-flag', flagParts.join(' · ')));
    if (task.notes) inspector.append(el('p', 'inspector-notes prewrap', task.notes));

    const tiles = el('div', 'due-tiles');
    const officialIsApprox = task.officialDue.kind === 'date' || task.officialDue.kind === 'unknown';
    const officialTile = el('div', `due-tile ${officialIsApprox ? 'amber-box' : ''}`);
    add(
      officialTile,
      el('p', `eyebrow ${officialIsApprox ? 'amber' : ''}`, 'Official deadline'),
      el('p', `due-tile-value ${officialIsApprox ? 'amber' : ''}`, dueLabel(task.officialDue))
    );
    const planTile = el('div', `due-tile ${task.plannedDue ? 'emerald-box' : ''}`);
    add(
      planTile,
      el('p', 'eyebrow', 'Personal plan (separate)'),
      el('p', `due-tile-value ${task.plannedDue ? 'teal' : 'muted'}`, dueLabel(task.plannedDue)),
      el('p', 'due-tile-sub', task.plannedDue ? `Display: ${s.settings.timeZone}` : 'Never alters the official deadline')
    );
    add(tiles, officialTile, planTile);
    inspector.append(tiles, button('Edit task / reschedule', () => taskDialog(task), 'button secondary'));

    if (task.importedUnreviewed) {
      const warn = el('div', 'alert warn', 'This item came from an import. Routing holds it for review and calendar automation skips it.');
      warn.style.marginTop = '12px';
      warn.style.marginBottom = '0';
      inspector.append(warn);
    }
    if (task.linkedEvent) {
      const linked = el('p', 'xs subtle', `Linked calendar event (read-only): ${task.linkedEvent.summary || task.linkedEvent.eventId}. Alerts use your dedicated reminders calendar.`);
      linked.style.marginTop = '10px';
      inspector.append(linked);
    }

    const categoryBox = el('div', 'sub-card');
    const catSelect = select(
      'Task category',
      (['assignment', 'book_return', 'exam', 'interview', 'meeting', 'other'] as Category[]).map(c => ({ value: c, text: categoryLabels[c] })),
      task.category || 'other'
    );
    const phraseField = field('Remember phrase for this category', 'text', '', false, 'e.g. end-sem viva');
    const catGrid = el('div', 'sub-card-grid');
    add(catGrid, catSelect.wrap, phraseField.wrap);
    const catActions = el('div', 'form-actions');
    add(
      catActions,
      button(
        'Save category',
        () => perform('task.update', { id: task.id, version: task.version, patch: { category: catSelect.input.value } }, undefined, 'Task category saved.'),
        'button secondary'
      ),
      button(
        'Remember phrase',
        () => {
          const phrase = phraseField.input.value.trim();
          if (phrase.length < 2) {
            showError('Enter a keyword or phrase of at least 2 characters.');
            return;
          }
          perform('category.train', { phrase, category: catSelect.input.value }, undefined, 'Category phrase saved for future notices.');
        },
        'button secondary'
      )
    );
    add(categoryBox, el('p', 'eyebrow', 'Category & keyword memory'), catGrid, catActions);
    if (s.categoryRules?.length) {
      const ruleTags = el('div', 'row-tags');
      s.categoryRules.forEach((r, idx) => ruleTags.append(badge(`${r.phrase} → ${categoryLabels[r.category] || r.category}`, idx % 2 === 0 ? 'teal' : 'purple')));
      categoryBox.append(ruleTags);
    }
    inspector.append(categoryBox);

    const routingBox = el('div', 'sub-card');
    const routeSummary = task.override
      ? task.override.mode === 'automatic' && task.override.destinations.length
        ? `Override: always routes to ${task.override.destinations.map(d => calendarName(d.connectionId, d.calendarId)).join(', ')}`
        : task.override.mode === 'review'
          ? 'Override: review before creating events'
          : 'Override: never creates calendar events'
      : 'Rule / default routing';
    const writable = s.calendars.filter(c => c.writable);
    const routeSelect = el('select');
    routeSelect.setAttribute('aria-label', 'Item routing destination');
    const inherit = el('option', '', 'Rule / default routing');
    inherit.value = '';
    routeSelect.append(inherit);
    const grouped = new Map<string, typeof writable>();
    writable.forEach(c => grouped.set(c.connectionId, [...(grouped.get(c.connectionId) ?? []), c]));
    grouped.forEach((calendars, connectionId) => {
      const group = el('optgroup');
      group.label = accountName(connectionId);
      calendars.forEach(c => {
        const option = el('option', '', c.summary);
        option.value = `${c.connectionId}|${c.id}`;
        group.append(option);
      });
      routeSelect.append(group);
    });
    if (task.override?.mode === 'automatic' && task.override.destinations[0]) {
      routeSelect.value = `${task.override.destinations[0].connectionId}|${task.override.destinations[0].calendarId}`;
    }
    const routeWrap = el('label', 'field');
    routeWrap.style.margin = '8px 0 12px';
    add(routeWrap, el('span', 'field-label', 'Item routing destination'), routeSelect);

    const routeActions = el('div', 'form-actions');
    const addCalendar = button(
      'Add to Calendar',
      () => {
        if (!routeSelect.value) {
          showError('Choose a writable calendar destination first.');
          return;
        }
        const [connectionId, calendarId] = routeSelect.value.split('|');
        perform('task.addToCalendar', { id: task.id, destination: { connectionId, calendarId } }, undefined, 'Added to calendar.');
      },
      'button primary'
    );
    addCalendar.disabled = !writable.length || Boolean(task.importedUnreviewed);
    const saveOverride = button(
      'Save override',
      () => {
        if (!routeSelect.value) {
          showError('Choose a calendar for the item override first.');
          return;
        }
        const [connectionId, calendarId] = routeSelect.value.split('|');
        perform(
          'task.update',
          { id: task.id, version: task.version, patch: { override: { mode: 'automatic', destinations: [{ connectionId, calendarId }] } } },
          undefined,
          'Item routing override saved.'
        );
      },
      'button secondary',
      'Save item routing override'
    );
    saveOverride.disabled = !writable.length || Boolean(task.importedUnreviewed);
    add(routeActions, addCalendar, saveOverride);
    if (task.override) {
      const clearOverride = button(
        'Clear override',
        () =>
          perform(
            'task.update',
            { id: task.id, version: task.version, patch: { override: null } },
            undefined,
            'Item override cleared. This item falls back to your rules and account defaults.'
          ),
        'button secondary',
        'Clear item routing override'
      );
      clearOverride.disabled = Boolean(task.importedUnreviewed);
      routeActions.append(clearOverride);
    }

    add(routingBox, el('p', 'eyebrow', 'Item routing & dedicated reminders'), el('p', 'xs subtle', routeSummary), routeWrap, routeActions);

    const sched = task.category ? reminderScheduleText[task.category] : undefined;
    if (sched) {
      const remCallout = el('div', 'reminder-callout');
      const bellTile = el('div', 'cat-tile sm meeting');
      bellTile.append(icon('bell', 15));
      const targetText = s.settings.remindersCalendar
        ? `Target calendar: ${calendarName(s.settings.remindersCalendar.connectionId, s.settings.remindersCalendar.calendarId)}.`
        : 'Choose a dedicated reminders calendar in Settings to schedule these alerts.';
      add(remCallout, bellTile, el('span', '', `${sched}. ${targetText}`));
      routingBox.append(remCallout);
    } else {
      const note = el('p', 'xs subtle', 'Assign an explicit category (Assignment, Book return, Exam, Interview or Meeting) to enable category reminder schedules.');
      note.style.marginTop = '10px';
      routingBox.append(note);
    }
    inspector.append(routingBox);

    task.sourceRefs.forEach(ref => {
      const source = s.sources.find(x => x.id === ref.id && x.connectionId === ref.connectionId);
      const sourceBox = el('div', 'source-preview');
      add(
        sourceBox,
        el('p', 'eyebrow blue', `${ref.type} source · read-only`),
        el('p', 'xs subtle', accountName(ref.connectionId)),
        el('h4', '', source?.title || 'Original source'),
        el('p', 'prewrap', source?.text || 'Source content is unavailable. Reconnect or sync this account.'),
        safeLink(source?.url || ref.url)
      );
      inspector.append(sourceBox);
    });

    if (task.kind === 'classroom') {
      const note = el('p', 'xs subtle', 'Completing this task is personal tracking. It does not submit coursework or change Classroom.');
      note.style.marginTop = '12px';
      inspector.append(note);
    }
  }

  grid.append(inspector);
  host.append(grid);
}

function modal(title: string, options: { blocking?: boolean } = {}): HTMLDialogElement {
  const dialog = el('dialog', 'modal');
  const titleId = `modal-title-${safeUuid().slice(0, 8)}`;
  dialog.setAttribute('aria-labelledby', titleId);
  const header = el('div', 'section-toolbar modal-head');
  const titleEl = el('h2', 'modal-title', title);
  titleEl.id = titleId;
  add(header, titleEl, iconBtn('close', () => dialog.close(), 'Close dialog', 'icon-button modal-close', 16, true));
  dialog.append(header);
  if (!options.blocking) {
    dialog.addEventListener('click', e => {
      if (e.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        dialog.close();
        return;
      }
      const inDialog =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (!inDialog) {
        dialog.close();
      }
    });
  }
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

function taskDialog(task?: Task) {
  const dialog = modal(task ? 'Edit task' : 'Add a task');
  const form = el('form', 'form-stack');
  const title = field('Task title', 'text', task?.title || '', true, 'e.g. Signals & Systems revision');
  const notes = area('Notes', task?.notes || '', 3);
  const due = makeDue(
    task ? 'Personal planned time' : 'Due date',
    task?.plannedDue || (!task ? undefined : task.kind === 'manual' ? task.officialDue : undefined)
  );
  const actions = el('div', 'modal-actions');
  add(
    actions,
    button('Cancel', () => dialog.close(), 'button secondary'),
    formSubmit(form, task ? 'Save task' : 'Create task', () =>
      perform(
        task ? 'task.update' : 'task.create',
        task
          ? { id: task.id, version: task.version, patch: { title: title.input.value.trim(), notes: notes.input.value, plannedDue: due.read() } }
          : { title: title.input.value.trim(), notes: notes.input.value, due: due.read() },
        () => dialog.close(),
        task ? 'Task updated.' : 'Task created.'
      )
    )
  );
  add(form, title.wrap, notes.wrap, due.wrap, actions);
  dialog.append(form);
  title.input.focus();
}

function renderRichText(text: string): HTMLElement {
  const rootDiv = el('div', 'rich-text');
  appendMarkdownContent(rootDiv, text);
  return rootDiv;
}

function formatCount(value: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  return new Intl.NumberFormat('en-US').format(safe);
}

function renderToolTrace(trace: ToolTraceLike): HTMLElement {
  const details = el('details', `trace-card status-${trace.status}`);
  const summary = el('summary', 'trace-summary');
  const statusText = trace.status === 'needs_confirmation' ? 'needs confirmation' : trace.status;
  const statusTone = trace.status === 'ok' ? 'teal' : trace.status === 'error' ? 'red' : 'amber';
  const left = el('span', 'trace-left');
  add(
    left,
    badge(statusText, `${statusTone} trace-status`),
    badge(trace.tool, 'blue trace-tool'),
    el('span', 'trace-text', trace.summary)
  );
  const expandCue = el('span', 'trace-cue');
  add(expandCue, el('span', '', 'Args'), icon('chevron', 13, 'trace-chevron'));
  add(summary, left, expandCue);

  const body = el('div', 'trace-body');
  let argsJson = '{}';
  try {
    argsJson = JSON.stringify(trace.args ?? {}, null, 2);
  } catch {
    argsJson = '{}';
  }
  add(body, el('pre', 'trace-args', argsJson));
  add(details, summary, body);
  return details;
}

function renderToolTraceGroup(traces: ToolTraceLike[]): HTMLElement {
  const details = el('details', 'trace-group');
  details.setAttribute('aria-label', 'Tool action traces');
  const errorCount = traces.filter(t => t.status === 'error').length;
  const confirmCount = traces.filter(t => t.status === 'needs_confirmation').length;
  const hasIssue = errorCount > 0 || confirmCount > 0;
  if (hasIssue) details.classList.add('has-issue');

  const summary = el('summary', 'trace-group-summary');
  const left = el('span', 'trace-group-left');
  if (hasIssue) {
    const dot = el('span', 'trace-group-dot');
    dot.setAttribute('aria-hidden', 'true');
    left.append(dot);
  } else {
    left.append(icon('check', 12, 'trace-group-check'));
  }

  const countLabel = traces.length === 1 ? '1 action' : `${traces.length} actions`;
  left.append(el('span', 'trace-group-count', countLabel));
  if (hasIssue) {
    const issueParts: string[] = [];
    if (errorCount > 0) issueParts.push(errorCount === 1 ? '1 error' : `${errorCount} errors`);
    if (confirmCount > 0) issueParts.push(`${confirmCount} pending`);
    add(left, el('span', 'trace-group-sep', '·'), el('span', 'trace-group-issue', issueParts.join(', ')));
  }

  const cue = el('span', 'trace-group-cue');
  add(
    cue,
    el('span', 'trace-group-sep', '·'),
    el('span', 'trace-group-cue-closed', 'View details'),
    el('span', 'trace-group-cue-open', 'Hide details'),
    icon('chevron', 12, 'trace-group-chevron')
  );
  add(summary, left, cue);

  const body = el('div', 'trace-group-body');
  traces.forEach(tr => body.append(renderToolTrace(tr)));
  add(details, summary, body);
  return details;
}

function getAllowedConnectionIds(conv: Conversation | undefined, s: UiState): string[] {
  const activeIds = s.accounts
    .filter(a => a.status === 'active' && !a.paused)
    .map(a => a.id);
  const activeSet = new Set(activeIds);
  const overrideKey = conv?.id || PENDING_NEW_CHAT_KEY;
  if (Object.prototype.hasOwnProperty.call(chatAccountOverrides, overrideKey)) {
    return chatAccountOverrides[overrideKey].filter(id => activeSet.has(id));
  }
  if (conv && Array.isArray(conv.allowedConnectionIds)) {
    return conv.allowedConnectionIds.filter(id => activeSet.has(id));
  }
  return activeIds;
}

function renderPendingActionCard(action: AgentPendingAction): HTMLElement {
  if (action.kind === 'confirm_agent_action') {
    const isScheduleCreate = action.tool === 'schedule_task_create';
    const isCalendarTool = isScheduleCreate || action.tool.includes('calendar');
    const localState = confirmedAgentActions.get(action.id);
    const serverStatus = action.status;
    const mappedServerStatus: 'pending' | 'approved' | 'dismissed' | 'failed' =
      serverStatus === 'executed'
        ? 'approved'
        : serverStatus === 'dismissed'
          ? 'dismissed'
          : serverStatus === 'failed'
            ? 'failed'
            : 'pending';
    const effectiveStatus: 'pending' | 'approved' | 'dismissed' | 'failed' =
      mappedServerStatus !== 'pending'
        ? mappedServerStatus
        : localState?.status || 'pending';
    const isInFlight = localState?.status === 'pending';
    const isResolved = effectiveStatus === 'approved' || effectiveStatus === 'dismissed';

    const statusClass =
      effectiveStatus === 'approved'
        ? ' is-approved'
        : effectiveStatus === 'dismissed'
          ? ' is-dismissed'
          : '';
    const card = el(
      'div',
      `action-card confirm-agent-card ${isCalendarTool ? 'tone-apricot' : 'tone-iris'}${statusClass}`
    );
    card.dataset.testid = 'confirm-agent-action-card';
    card.dataset.actionId = action.id;
    card.dataset.actionTool = action.tool;
    card.dataset.actionStatus = effectiveStatus;
    card.dataset.pendingApproval = isResolved ? 'false' : 'true';

    const head = el('div', 'approval-head');
    const tile = el('div', `cat-tile sm confirm-agent-icon ${isCalendarTool ? 'tone-apricot' : 'tone-iris'}`);
    tile.append(icon(isScheduleCreate ? 'clock' : action.tool.includes('calendar') ? 'calendar' : 'shield', 15));
    const headCopy = el('div', 'approval-head-copy');
    add(
      headCopy,
      el('p', `eyebrow ${isCalendarTool ? 'amber' : 'purple'}`, 'Action confirmation required'),
      el('h4', 'approval-title', action.title || formatAgentToolTitle(action.tool))
    );
    const badgeSpec =
      effectiveStatus === 'approved'
        ? { text: 'Approved', tone: 'teal' }
        : effectiveStatus === 'dismissed'
          ? { text: 'Dismissed', tone: '' }
          : effectiveStatus === 'failed'
            ? { text: 'Failed', tone: 'red' }
            : isInFlight
              ? { text: 'Processing…', tone: 'blue' }
              : { text: 'Awaiting approval', tone: isCalendarTool ? 'amber' : 'iris' };
    add(head, tile, headCopy, badge(badgeSpec.text, badgeSpec.tone));
    card.append(head);

    const toolRow = el('div', 'confirm-agent-tool-row');
    toolRow.append(badge(action.tool, 'blue trace-tool'));
    card.append(toolRow);

    // Explicitly unchecked by default — LLM can never pre-authorize Calendar writes.
    const checkedVal = isResolved
      ? Boolean(localState?.allowCalendarWrite ?? false)
      : Boolean(pendingCalendarWriteOptIn.get(action.id) ?? false);

    const submitConfirm = (approve: boolean) => {
      if (isInFlight || isResolved) return;
      const allowCalendarWrite = Boolean(approve && isScheduleCreate && (pendingCalendarWriteOptIn.get(action.id) ?? false));
      confirmedAgentActions.set(action.id, { status: 'pending', allowCalendarWrite });
      render();
      void perform(
        'agent.action.confirm',
        { id: action.id, approve, allowCalendarWrite },
        val => {
          const valObj = val && typeof val === 'object' ? (val as Record<string, unknown>) : undefined;
          const summaryText = typeof valObj?.summary === 'string' ? valObj.summary : undefined;
          confirmedAgentActions.set(action.id, {
            status: approve ? 'approved' : 'dismissed',
            allowCalendarWrite,
            ...(summaryText ? { note: summaryText } : {}),
          });
          pendingCalendarWriteOptIn.delete(action.id);
          showToast(approve ? 'Action approved.' : 'Action dismissed.', approve ? 'success' : 'info');
        },
        approve ? 'Action approved.' : 'Action dismissed.',
        true,
        errMsg => {
          const message = errMsg || 'Could not confirm action.';
          confirmedAgentActions.set(action.id, {
            status: 'failed',
            allowCalendarWrite,
            error: message,
          });
          problem = message;
          showToast(message, 'error');
        }
      );
    };

    const body = renderConfirmAgentActionBody({
      toolName: action.tool,
      summary: action.summary || '',
      args: action.args ?? {},
      status: isInFlight ? 'executing' : effectiveStatus,
      receiptText: action.resultSummary || localState?.note,
      errorText: localState?.error || (effectiveStatus === 'failed' ? action.resultSummary : undefined),
      ...(isScheduleCreate
        ? {
            allowCalendarWriteOptIn: {
              checked: checkedVal,
              disabled: isResolved || isInFlight,
              onChange: nextChecked => {
                pendingCalendarWriteOptIn.set(action.id, nextChecked);
              },
            },
          }
        : {}),
      resolveAccountLabel: id => accountName(id),
      resolveCalendarLabel: (connId, calId) => calendarName(connId, calId),
      onApprove: () => submitConfirm(true),
      onDismiss: () => submitConfirm(false),
    });
    card.append(body);

    return card;
  }

  if (action.kind === 'calendar_event_saved') {
    const card = el('div', 'action-card calendar-action-card');
    const head = el('div', 'approval-head');
    const tile = el('div', 'cat-tile sm calendar-action-icon');
    tile.append(icon('calendar', 15));
    const headCopy = el('div', 'approval-head-copy');
    const verb = action.action === 'created' ? 'Created' : 'Updated';
    add(
      headCopy,
      el('p', 'eyebrow', 'Google Calendar'),
      el('h4', 'approval-title', action.summary || 'Calendar event')
    );
    add(head, tile, headCopy, badge(verb, action.action === 'created' ? 'teal' : 'blue'));

    const meta = el('div', 'approval-meta');
    const calRow = el('div', 'approval-row');
    add(
      calRow,
      el('span', 'approval-label', 'Calendar'),
      el('span', 'approval-val break', action.calendarSummary || calendarName(action.connectionId, action.calendarId))
    );
    const timeRow = el('div', 'approval-row');
    add(
      timeRow,
      el('span', 'approval-label', 'Time'),
      el('span', 'approval-val break', formatEventWindow(action.start, action.end, action.timeZone))
    );
    add(meta, calRow, timeRow);
    add(card, head, meta);

    const viewLink = externalActionLink('View in Calendar', action.htmlLink, 'button secondary action-link');
    if (viewLink) {
      const foot = el('div', 'approval-foot action-card-foot');
      foot.append(viewLink);
      card.append(foot);
    }

    const toastKey = `${action.eventId}:${action.action}`;
    if (action.eventId && !toastedCalendarEvents.has(toastKey)) {
      toastedCalendarEvents.add(toastKey);
      queueMicrotask(() => {
        showToast(`${verb} event: ${action.summary || 'Calendar event'}`, 'success', 'calendar');
      });
    }
    return card;
  }

  if (action.kind === 'classroom_turn_in_link') {
    const card = el('div', 'action-card classroom-action-card');
    const head = el('div', 'approval-head');
    const tile = el('div', 'cat-tile sm assignment');
    tile.append(icon('cap', 15));
    const headCopy = el('div', 'approval-head-copy');
    add(
      headCopy,
      el('p', 'eyebrow', action.courseName || 'Google Classroom'),
      el('h4', 'approval-title', action.title || 'Assignment')
    );
    const badges = el('div', 'action-badges');
    const stateSpec =
      action.submissionState === 'CREATED'
        ? { text: 'Attached · Not turned in', tone: 'amber' }
        : action.submissionState === 'NEW'
          ? { text: 'Missing', tone: 'red' }
          : { text: 'Reclaimed', tone: 'purple' };
    badges.append(badge(stateSpec.text, stateSpec.tone));
    if (action.late) badges.append(badge('Late', 'coral'));
    add(head, tile, headCopy, badges);
    card.append(head);

    if (action.dueText) {
      card.append(el('p', 'xs muted', `Due: ${action.dueText}`));
    }
    const foot = el('div', 'approval-foot action-card-foot');
    const turnInLink = externalActionLink('Open Assignment to Turn In', action.url, 'button primary action-link');
    add(
      foot,
      el('span', 'xs subtle', 'Read-only tracking — OrbitDesk never submits coursework.'),
      turnInLink
    );
    card.append(foot);
    return card;
  }

  // confirm_send_draft
  const draft = state?.drafts.find(d => d.id === action.draftId);
  const locked = Boolean(draft && ['sent', 'pending', 'unknown'].includes(draft.status));
  const statusLabel =
    draft?.status === 'sent'
      ? 'Sent'
      : draft?.status === 'pending'
        ? 'Sending…'
        : draft?.status === 'unknown'
          ? 'Unknown'
          : `v${draft?.version ?? action.version} · Not sent`;
  const statusTone =
    draft?.status === 'sent'
      ? 'teal'
      : draft?.status === 'unknown'
        ? 'red'
        : 'amber';
  const card = el('div', 'approval-card');
  card.dataset.pendingApproval = locked ? 'false' : 'true';
  const head = el('div', 'approval-head');
  const tile = el('div', 'cat-tile sm approval-icon');
  tile.append(icon('shield', 15));
  const headCopy = el('div', 'approval-head-copy');
  add(
    headCopy,
    el('p', 'eyebrow amber', 'Human approval required'),
    el('h4', 'approval-title', 'Reply draft ready for review')
  );
  add(
    head,
    tile,
    headCopy,
    badge(statusLabel, statusTone)
  );

  const meta = el('div', 'approval-meta');
  const toRow = el('div', 'approval-row');
  add(toRow, el('span', 'approval-label', 'To'), el('span', 'approval-val break', action.to.join(', ') || 'No recipients'));
  const subjRow = el('div', 'approval-row');
  add(subjRow, el('span', 'approval-label', 'Subject'), el('span', 'approval-val break', action.subject || '(No subject)'));
  add(meta, toRow, subjRow);

  const preview = el('p', 'approval-preview prewrap', action.bodyPreview || 'Empty draft body — review before sending.');

  const foot = el('div', 'approval-foot');
  const actionButtons = el('div', 'approval-actions');
  const gmailDraftLink = externalActionLink('Open in Gmail Drafts', action.gmailDraftUrl || draft?.gmailDraftUrl, 'button secondary action-link');
  if (gmailDraftLink) actionButtons.append(gmailDraftLink);

  const approveBtn = button(
    '',
    () => {
      const latestDraft = state?.drafts.find(d => d.id === action.draftId);
      if (!latestDraft) {
        showError('Draft not found in workspace. Open Drafts to refresh.');
        return;
      }
      if (['sent', 'pending', 'unknown'].includes(latestDraft.status)) {
        showError(`This draft is already ${latestDraft.status}.`);
        return;
      }
      if (latestDraft.importedUnreviewed) {
        showError('This imported draft must be reviewed in Drafts before sending.');
        return;
      }
      if (!latestDraft.userContent.trim() || !latestDraft.body.trim()) {
        showError('Draft content or body is empty. Open Drafts to complete it before sending.');
        return;
      }
      confirmReply(latestDraft);
    },
    'button accent-send',
    'Approve & Send'
  );
  add(approveBtn, icon('shield', 14), el('span', '', 'Approve & Send'));
  approveBtn.disabled = locked;
  actionButtons.append(approveBtn);

  const editLink = button(
    'Edit in Drafts',
    () => {
      selectedDraft = action.draftId;
      mobileDraftOpen = true;
      navigate('Replies');
    },
    'text-button'
  );
  add(foot, editLink, actionButtons);

  add(card, head, meta, preview, foot);
  return card;
}

function stopActiveAgentRun(): void {
  if (!agentRunning) return;
  const ctrl = agentStreamAbortController;
  agentStreamAbortController = null;
  if (ctrl) {
    ctrl.abort();
    return;
  }
  agentRunning = false;
  agentStreamActive = false;
  agentPendingText = '';
  agentStreamText = '';
  agentStreamTraces = [];
  agentStreamActions = [];
  agentStreamUsage = null;
  showToast('Stopped generating.', 'info');
  render();
}

async function submitAgentRun(text: string, onDone?: () => void) {
  const trimmed = text.trim();
  if (!trimmed || agentRunning || !state) return;
  if (!isBrowserOnline()) {
    showToast('Offline — reconnect to ask AI.', 'error');
    return;
  }
  pendingScrollToBottom = true;
  let convId = selectedChat;
  if (!convId) {
    agentRunning = true;
    agentPendingText = trimmed;
    render();
    try {
      const pendingAllowed = getAllowedConnectionIds(undefined, state);
      const createdRes = await call('conversation.create', { title: deriveChatTitle(trimmed) });
      if (!createdRes.ok) {
        if (createdRes.error?.code === 'UNAUTHENTICATED') {
          handleUnauthenticated(createdRes.error.message);
        } else {
          showError(createdRes.error?.message || 'Could not start a new chat.');
        }
        agentRunning = false;
        agentPendingText = '';
        render();
        return;
      }
      if (createdRes.state) {
        stateEpoch += 1;
        applyIncomingState(createdRes.state);
        persistLiveStateSnapshot(state);
      }
      const createdId = (createdRes.value as { id?: string } | undefined)?.id || '';
      if (!createdId) {
        showError('Could not start a new chat.');
        agentRunning = false;
        agentPendingText = '';
        render();
        return;
      }
      convId = createdId;
      selectedChat = createdId;
      preferNewChat = false;
      if (Object.prototype.hasOwnProperty.call(chatAccountOverrides, PENDING_NEW_CHAT_KEY)) {
        chatAccountOverrides[createdId] = pendingAllowed;
        delete chatAccountOverrides[PENDING_NEW_CHAT_KEY];
      }
      composerDrafts.delete(PENDING_NEW_CHAT_KEY);
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Could not start a new chat.');
      agentRunning = false;
      agentPendingText = '';
      render();
      return;
    }
  }

  const activeConv = state.conversations.find(c => c.id === convId);
  const allowedConnectionIds = getAllowedConnectionIds(activeConv, state);
  const payload = { conversationId: convId, text: trimmed, allowedConnectionIds };

  if (isEdgeMode()) {
    agentRunning = true;
    agentStreamActive = true;
    agentPendingText = trimmed;
    agentStreamText = '';
    agentStreamTraces = [];
    agentStreamActions = [];
    agentStreamUsage = null;
    agentStreamAbortController = typeof AbortController === 'function' ? new AbortController() : null;
    problem = '';
    problemCode = '';
    notice = '';
    render();

    const scrollIfNearBottom = () => {
      const container = document.querySelector<HTMLElement>('.chat-messages');
      if (!container) return;
      const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
      if (dist < 140) container.scrollTop = container.scrollHeight;
    };

    let deltaRafId: number | null = null;
    let firstDeltaPainted = false;
    let lastRenderedStreamText = '';
    const flushDeltaToDom = () => {
      deltaRafId = null;
      const textEl = document.getElementById('agent-stream-bubble-text');
      if (!textEl) return;
      if (!agentStreamText) {
        textEl.replaceChildren();
        textEl.hidden = true;
        lastRenderedStreamText = '';
        return;
      }
      if (textEl.hidden) textEl.hidden = false;
      textEl.classList.add('is-streaming');
      if (lastRenderedStreamText !== agentStreamText) {
        const scratch = document.createElement('div');
        appendMarkdownContent(scratch, agentStreamText);
        textEl.replaceChildren(...Array.from(scratch.childNodes));
        lastRenderedStreamText = agentStreamText;
      }
      const label = document.getElementById('agent-stream-label');
      if (label && label.textContent !== 'Streaming response…') {
        label.textContent = 'Streaming response…';
      }
      scrollIfNearBottom();
    };
    const cancelPendingDeltaRaf = () => {
      if (deltaRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(deltaRafId);
        deltaRafId = null;
      }
    };
    const scheduleDeltaFlush = () => {
      if (!firstDeltaPainted || typeof requestAnimationFrame !== 'function') {
        firstDeltaPainted = true;
        cancelPendingDeltaRaf();
        flushDeltaToDom();
        return;
      }
      if (deltaRafId !== null) return;
      deltaRafId = requestAnimationFrame(flushDeltaToDom);
    };

    try {
      const streamRes = await streamAgent(
        payload,
        {
          onTrace: rawTrace => {
            const normalized = normalizeStreamTrace(rawTrace as Record<string, unknown>, agentStreamTraces.length);
            agentStreamTraces.push(normalized);
            const traceWrap = document.getElementById('agent-stream-traces');
            if (traceWrap) {
              traceWrap.hidden = false;
              traceWrap.append(buildStreamTraceChip(normalized));
              const label = document.getElementById('agent-stream-label');
              if (label && !agentStreamText) {
                label.textContent = `Checking ${normalized.tool}…`;
              }
              scrollIfNearBottom();
            }
          },
          onDelta: delta => {
            if (!delta) return;
            agentStreamText += delta;
            scheduleDeltaFlush();
          },
          onRoundReset: () => {
            // Clear interim tool-preamble text while preserving streamed toolTraces, pendingActions, and usage
            cancelPendingDeltaRaf();
            agentStreamText = '';
            lastRenderedStreamText = '';
            firstDeltaPainted = false;
            const textEl = document.getElementById('agent-stream-bubble-text');
            if (textEl) {
              textEl.replaceChildren();
              textEl.hidden = true;
            }
            const label = document.getElementById('agent-stream-label');
            if (label) {
              label.textContent = 'OrbitDesk Agent is writing final response…';
            }
          },
          onUsage: rawUsage => {
            if (rawUsage && typeof rawUsage === 'object') {
              const u = rawUsage as Record<string, unknown>;
              agentStreamUsage = {
                promptTokens: typeof u.promptTokens === 'number' ? u.promptTokens : 0,
                completionTokens: typeof u.completionTokens === 'number' ? u.completionTokens : 0,
                totalTokens: typeof u.totalTokens === 'number' ? u.totalTokens : 0,
                ...(typeof u.thoughtsTokens === 'number' ? { thoughtsTokens: u.thoughtsTokens } : {}),
              };
            }
          },
          onPendingAction: rawAction => {
            if (!rawAction || typeof rawAction !== 'object') return;
            cancelPendingDeltaRaf();
            if (agentStreamText) flushDeltaToDom();
            const act = rawAction as AgentPendingAction;
            agentStreamActions.push(act);
            const actWrap = document.getElementById('agent-stream-actions');
            if (actWrap) {
              actWrap.hidden = false;
              actWrap.append(renderPendingActionCard(act));
              scrollIfNearBottom();
            }
          },
          onDone: () => {
            cancelPendingDeltaRaf();
            if (agentStreamText) flushDeltaToDom();
            const textEl = document.getElementById('agent-stream-bubble-text');
            textEl?.classList.remove('is-streaming');
          },
        },
        agentStreamAbortController ? { signal: agentStreamAbortController.signal } : {}
      );
      cancelPendingDeltaRaf();

      if (!streamRes.ok) {
        if (streamRes.state) applyIncomingState(streamRes.state);
        const errCode = streamRes.error?.code || '';
        const errMsg = streamRes.error?.message || 'Agent request failed.';
        if (errCode === 'ABORTED') {
          showToast('Stopped generating.', 'info');
          return;
        }
        if (errCode === 'UNAUTHENTICATED') {
          handleUnauthenticated(errMsg);
          return;
        }
        problem = errMsg;
        problemCode = errCode;
        showToast(errMsg, 'error');
        return;
      }

      if (streamRes.state) {
        stateEpoch += 1;
        applyIncomingState(streamRes.state);
        persistLiveStateSnapshot(state);
      } else {
        const refreshed = await call('state.get').catch(() => null);
        if (refreshed && refreshed.ok && refreshed.state) {
          stateEpoch += 1;
          applyIncomingState(refreshed.state);
          persistLiveStateSnapshot(state);
        }
      }
      const updatedConv = state?.conversations.find(c => c.id === convId);
      if (updatedConv && Array.isArray(updatedConv.allowedConnectionIds)) {
        delete chatAccountOverrides[convId];
      }
      onDone?.();
    } catch (err) {
      cancelPendingDeltaRaf();
      if (err instanceof Error && err.name === 'AbortError') {
        showToast('Stopped generating.', 'info');
        return;
      }
      const errMsg = err instanceof Error ? err.message : 'Agent stream failed. Try again.';
      problem = errMsg;
      showToast(errMsg, 'error');
    } finally {
      cancelPendingDeltaRaf();
      agentStreamAbortController = null;
      agentRunning = false;
      agentStreamActive = false;
      agentPendingText = '';
      agentStreamText = '';
      agentStreamTraces = [];
      agentStreamActions = [];
      agentStreamUsage = null;
      pendingScrollToBottom = true;
      render();
    }
    return;
  }

  agentRunning = true;
  agentPendingText = trimmed;
  render();
  // Reset running flag right before perform's single final render to avoid double-render flash.
  perform(
    'agent.run',
    payload,
    () => {
      const updatedConv = state?.conversations.find(c => c.id === convId);
      if (updatedConv && Array.isArray(updatedConv.allowedConnectionIds)) {
        delete chatAccountOverrides[convId];
      }
      agentRunning = false;
      agentPendingText = '';
      pendingScrollToBottom = true;
      onDone?.();
    },
    '',
    false
  ).finally(() => {
    agentRunning = false;
    agentPendingText = '';
    pendingScrollToBottom = true;
    render();
  });
}

async function saveMessageEnsuringChat(text: string, onDone?: () => void) {
  const trimmed = text.trim();
  if (!trimmed || !state) return;
  pendingScrollToBottom = true;
  let convId = selectedChat;
  if (!convId) {
    try {
      const createdRes = await call('conversation.create', { title: deriveChatTitle(trimmed) });
      if (!createdRes.ok) {
        if (createdRes.error?.code === 'UNAUTHENTICATED') {
          handleUnauthenticated(createdRes.error.message);
        } else {
          showError(createdRes.error?.message || 'Could not start a new chat.');
        }
        render();
        return;
      }
      if (createdRes.state) {
        stateEpoch += 1;
        applyIncomingState(createdRes.state);
        persistLiveStateSnapshot(state);
      }
      const createdId = (createdRes.value as { id?: string } | undefined)?.id || '';
      if (!createdId) {
        showError('Could not start a new chat.');
        render();
        return;
      }
      convId = createdId;
      selectedChat = createdId;
      preferNewChat = false;
      composerDrafts.delete(PENDING_NEW_CHAT_KEY);
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Could not start a new chat.');
      render();
      return;
    }
  }
  perform('message.append', { conversationId: convId, text: trimmed }, onDone, 'Message saved.');
}

function chat(host: HTMLElement) {
  const s = state!;
  const ai = getAiStatus(s);
  const aiCfg = getAiSettings(s);
  const statusInfo = agentStatusSummary(s);
  const hasConfiguredProvider = Boolean(ai && Array.isArray(ai.configuredProviders) && ai.configuredProviders.length > 0);
  const showActivateBanner = s.app.mode === 'live' && hasConfiguredProvider && (!s.settings.aiEnabled || !s.settings.aiConsent);
  const showSetupBanner = s.app.mode === 'live' && !hasConfiguredProvider && !isAiLiveConfigured(s);
  const isDesktop = isViewportMin(1024);
  const isMobileCompact = !isViewportMin(641);
  const showPulseRail = isViewportMin(1280);

  const visibleChats = visibleConversations(s);
  if (selectedChat && !visibleChats.find(c => c.id === selectedChat)) {
    selectedChat = preferNewChat ? '' : visibleChats[0]?.id || '';
  } else if (!selectedChat && !preferNewChat) {
    selectedChat = visibleChats[0]?.id || '';
  }
  const activeConversation = selectedChat ? visibleChats.find(c => c.id === selectedChat) : undefined;
  const items = s.messages.filter(m => m.conversationId === selectedChat) as MessageWithAgent[];
  const isEmptyChat = !items.length && !agentRunning;

  const activeProvider = ai?.provider || aiCfg.aiProvider || 'gemini';
  const activeModel = ai?.model || aiCfg.aiModel || getCatalogEntry(activeProvider, ai).defaultModel || '';

  const main = el('section', isEmptyChat ? 'chat-shell is-empty' : 'chat-shell');

  // Minimal agent context header: crisp 1-row pill on mobile, full status + usage ring on desktop
  const agentHead = el('div', 'agent-header');
  const headLeft = el('div', 'agent-header-left');
  const botTile = el('div', 'cat-tile sm agent-tile');
  botTile.append(icon('bot', 16));
  const headCopy = el('div', 'agent-header-copy');
  add(
    headCopy,
    el('p', 'eyebrow', 'OrbitDesk Agent'),
    el('h2', 'agent-conv-title', activeConversation ? getChatDisplayTitle(activeConversation) : 'New chat')
  );
  add(headLeft, botTile, headCopy);

  const headRight = el('div', 'agent-header-right');
  const aiUsage = getAiUsage(s);
  const activeAlerts = Array.isArray(aiUsage?.activeSpendAlerts) ? aiUsage.activeSpendAlerts.filter(a => !a.dismissed) : [];
  const pendingDraftsCount = s.drafts.filter(d => d.status === 'draft').length;
  const openTasksCount = s.tasks.filter(t => t.status === 'open').length;

  // Compact 1-tap Pulse trigger on Mobile/Tablet Ask AI when pending drafts/tasks/alerts exist
  if (!showPulseRail && (pendingDraftsCount > 0 || openTasksCount > 0 || activeAlerts.length > 0)) {
    const pulseCount = pendingDraftsCount + openTasksCount;
    const pulseWarn = pendingDraftsCount > 0 || activeAlerts.length > 0;
    const pulseBtn = button(
      '',
      () => openMobilePulseForState(s),
      `agent-compact-pill${pulseWarn ? ' is-warn' : ''}`,
      `Open Today Pulse (${pendingDraftsCount} pending drafts, ${openTasksCount} open tasks)`,
      true
    );
    pulseBtn.dataset.testid = 'mobile-pulse-trigger';
    add(
      pulseBtn,
      icon('bell', 13),
      el('span', '', pulseCount > 0 ? `Pulse · ${pulseCount}` : 'Pulse')
    );
    headRight.append(pulseBtn);
  }

  if (isMobileCompact) {
    const ringPct = aiUsage
      ? Math.max(
          clampedPct(aiUsage.dailyRequestPct),
          clampedPct(aiUsage.contextPct),
          aiUsage.weeklyCapEnabled ? clampedPct(aiUsage.weeklySpendPct ?? 0) : 0
        )
      : 0;
    const isWarn = ringPct >= 85 || Boolean(aiUsage?.weeklyCapReached);
    const shortName = shortModelLabel(s);
    const pillText = aiUsage ? `${shortName} · ${formatPctLabel(ringPct)}` : shortName;
    const compactPill = button(
      '',
      () => {
        if (s.app.mode === 'live' && !isAiLiveConfigured(s)) {
          jumpToAiSettings();
        } else {
          jumpToUsageSettings();
        }
      },
      `agent-compact-pill${isWarn ? ' is-warn' : ''}`,
      `Model and usage: ${pillText}. Open usage and caps.`,
      true
    );
    compactPill.dataset.testid = 'agent-compact-pill';
    add(compactPill, el('span', `agent-dot dot-${statusInfo.dot}`), el('span', '', pillText));
    headRight.append(compactPill);
  } else {
    if (aiUsage) {
      headRight.append(buildChatUsagePill(aiUsage));
    }
    const statusPill = el(
      'span',
      `agent-status-pill tone-${statusInfo.tone}${s.app.mode === 'demo' ? ' is-demo' : ''}`
    );
    statusPill.dataset.testid = 'agent-status-pill';
    add(statusPill, el('span', `agent-dot dot-${statusInfo.dot}`), el('span', '', statusInfo.label));
    headRight.append(statusPill);
  }
  add(agentHead, headLeft, headRight);
  main.append(agentHead);

  // Dismissible Spend Milestone Alert Banner (vermilion hairline accent)
  if (activeAlerts.length > 0) {
    const latestAlert: AiSpendAlert = activeAlerts[activeAlerts.length - 1];
    const alertCur: AiCurrency = latestAlert.currency === 'USD' ? 'USD' : 'INR';
    const alertFx = Number.isFinite(latestAlert.inrPerUsd) && latestAlert.inrPerUsd > 0 ? latestAlert.inrPerUsd : 85;
    const banner = el('div', 'spend-alert-banner');
    banner.dataset.testid = 'spend-milestone-banner';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');
    const copy = el('div', 'spend-alert-copy');
    const titleStr = `Paid API spend crossed ${formatMilestoneText(latestAlert.milestoneUsd, alertCur, alertFx)}`;
    const detailStr = `Weekly spend is now ${formatSpendAmount(latestAlert.spendUsd, alertCur, alertFx)} (${latestAlert.weekKey}).${
      activeAlerts.length > 1 ? ` ${activeAlerts.length} milestone alerts active.` : ''
    }`;
    add(copy, el('strong', 'spend-alert-title', titleStr), el('span', 'xs spend-alert-detail', detailStr));
    const bannerActs = el('div', 'spend-alert-actions');
    add(
      bannerActs,
      button('Usage & Caps', jumpToUsageSettings, 'button secondary compact', 'Open Usage and Caps settings', true),
      button(
        'Dismiss',
        () =>
          perform(
            'ai.usage.alerts.dismiss',
            activeAlerts.length === 1 ? { alertId: latestAlert.id } : {},
            undefined,
            'Spend alert dismissed.'
          ),
        'button secondary compact',
        'Dismiss spend milestone alert'
      )
    );
    add(banner, copy, bannerActs);
    main.append(banner);
  }

  // 1-Tap AI Activation Banner when a provider key is already configured
  if (showActivateBanner) {
    const activateBanner = el('div', 'ai-activate-banner');
    activateBanner.dataset.testid = 'ai-activate-banner';
    const bTile = el('div', 'cat-tile sm agent-tile');
    bTile.append(icon('spark', 15));
    const bCopy = el('div', 'ai-activate-copy');
    add(
      bCopy,
      el('strong', 'ai-activate-title', 'AI key ready to activate'),
      el('p', 'xs muted', 'Turn on OrbitDesk Agent with consent to send selected context to your configured provider.')
    );
    const enableBtn = button(
      'Enable OrbitDesk Agent',
      () =>
        perform(
          'settings.save',
          { settings: { ...s.settings, aiEnabled: true, aiConsent: true } },
          undefined,
          'OrbitDesk Agent enabled.'
        ),
      'button primary'
    );
    add(activateBanner, bTile, bCopy, enableBtn);
    main.append(activateBanner);
  } else if (showSetupBanner) {
    // BYOK Setup Banner in live mode when unconfigured
    const setupBanner = el('div', 'ai-setup-banner');
    const bTile = el('div', 'cat-tile sm key-tile');
    bTile.append(icon('key', 15));
    const bCopy = el('div', 'ai-setup-copy');
    add(
      bCopy,
      el('strong', 'ai-setup-title', 'Bring Your Own API Key'),
      el(
        'p',
        'xs muted',
        'Connect any of the 11 supported providers (Gemini, OpenAI, Claude, Groq, OpenRouter, DeepSeek, Mistral, xAI, Together, Fireworks, or Custom HTTPS) in Settings → AI & Keys. Your messages still save privately without AI.'
      )
    );
    const jumpBtn = button('Configure AI Provider →', jumpToAiSettings, 'button secondary');
    add(setupBanner, bTile, bCopy, jumpBtn);
    main.append(setupBanner);
  }

  const messagesWrap = el('div', 'chat-messages-wrap');
  const messages = el('div', 'messages chat-messages');
  if (isEmptyChat) {
    const intro = el('div', 'agent-empty');
    add(
      intro,
      el('p', 'eyebrow quiet-date', new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })),
      el('h3', 'quiet-greeting', timeOfDayGreeting()),
      el('p', 'muted', 'Ask across your emails, Classroom assignments, and Calendar — drafts always wait for your approval.')
    );
    messages.append(intro);
  }

  items.forEach((m, idx) => {
    const bubble = el('article', `message ${m.role}`);
    bubble.dataset.role = m.role;

    // Assistant answers start immediately on line 1 (zero header clutter!)
    add(bubble, m.role === 'assistant' ? renderRichText(m.text) : el('p', 'prewrap', m.text));

    if (m.toolTraces?.length) {
      bubble.append(renderToolTraceGroup(m.toolTraces));
    }

    if (m.pendingActions?.length) {
      const actWrap = el('div', 'approval-list');
      m.pendingActions.forEach(act => {
        actWrap.append(renderPendingActionCard(act));
      });
      bubble.append(actWrap);
    }

    // Quiet .message-footer: muted metadata (diff model if any · tokens · time) + Copy & Schedule actions
    const footer = el('div', 'message-footer');
    const footerMeta = el('div', 'message-footer-meta');
    const metaParts: Node[] = [];
    if (m.role === 'assistant' && m.agentMeta) {
      const modelDiffers =
        (m.agentMeta.provider && m.agentMeta.provider !== activeProvider) ||
        (m.agentMeta.model && activeModel && m.agentMeta.model !== activeModel);
      if (modelDiffers) {
        metaParts.push(el('span', '', `${providerLabel(m.agentMeta.provider)} · ${m.agentMeta.model}`));
      }
      const totalTokens = m.agentMeta.usage?.totalTokens;
      if (typeof totalTokens === 'number' && Number.isFinite(totalTokens) && totalTokens > 0) {
        metaParts.push(el('span', '', `${formatTokensCompact(totalTokens)} tok`));
      }
    }
    metaParts.push(el('time', '', dateLabel(m.createdAt)));
    metaParts.forEach((part, pIdx) => {
      if (pIdx > 0) footerMeta.append(el('span', 'message-footer-sep', '·'));
      footerMeta.append(part);
    });

    const footerActions = el('div', 'message-footer-actions');
    const copyBtn = button(
      '',
      () => {
        copyTextSafe(
          m.text,
          () => {
            copyBtn.classList.add('is-copied');
            copyBtn.replaceChildren(icon('check', 12), el('span', 'msg-action-label', 'Copied'));
            window.setTimeout(() => {
              if (!copyBtn.isConnected) return;
              copyBtn.classList.remove('is-copied');
              copyBtn.replaceChildren(icon('copy', 12), el('span', 'msg-action-label', 'Copy'));
            }, 1600);
          },
          'Could not copy message text.'
        );
      },
      'msg-copy-btn',
      'Copy message',
      true
    );
    copyBtn.title = 'Copy message';
    add(copyBtn, icon('copy', 12), el('span', 'msg-action-label', 'Copy'));

    const sourcePromptText =
      m.role === 'user'
        ? m.text
        : (() => {
            for (let j = idx - 1; j >= 0; j -= 1) {
              if (items[j].role === 'user' && items[j].text.trim()) return items[j].text;
            }
            return m.text;
          })();
    const scheduleBtn = button(
      '',
      () => {
        const cleanPrompt = sourcePromptText.trim().slice(0, 1500);
        const suggestedTitle = (
          cleanPrompt.split('\n')[0] ||
          (activeConversation ? getChatDisplayTitle(activeConversation) : 'Scheduled task')
        ).slice(0, 60);
        routineDialog(undefined, {
          title: suggestedTitle,
          prompt: cleanPrompt,
          allowedConnectionIds: getAllowedConnectionIds(activeConversation, s),
        });
      },
      'msg-schedule-btn',
      'Schedule this prompt',
      true
    );
    scheduleBtn.title = 'Turn into Scheduled Task';
    add(scheduleBtn, icon('clock', 12), el('span', 'msg-action-label', 'Schedule'));

    add(footerActions, copyBtn, scheduleBtn);
    add(footer, footerMeta, footerActions);
    bubble.append(footer);
    messages.append(bubble);
  });

  if (agentRunning && agentPendingText) {
    const optimistic = el('article', 'message user');
    add(optimistic, el('p', 'prewrap', agentPendingText));
    messages.append(optimistic);

    if (agentStreamActive) {
      const streaming = el('article', 'message assistant stream-bubble');
      streaming.dataset.testid = 'agent-stream-bubble';
      streaming.setAttribute('role', 'status');
      streaming.setAttribute('aria-live', 'polite');
      streaming.setAttribute('aria-atomic', 'false');

      const statusRow = el('div', 'stream-status-row');
      const dots = el('span', 'thinking-dots');
      dots.setAttribute('aria-hidden', 'true');
      add(dots, el('span'), el('span'), el('span'));
      const label = el(
        'span',
        'thinking-label',
        agentStreamText ? 'Streaming response…' : 'OrbitDesk Agent is thinking & checking tools…'
      );
      label.id = 'agent-stream-label';
      add(statusRow, dots, label);

      const traceWrap = el('div', 'stream-trace-strip');
      traceWrap.id = 'agent-stream-traces';
      traceWrap.dataset.testid = 'agent-stream-traces';
      traceWrap.setAttribute('aria-label', 'Live tool activity');
      traceWrap.hidden = agentStreamTraces.length === 0;
      agentStreamTraces.forEach(tr => traceWrap.append(buildStreamTraceChip(tr)));

      const textEl = el('div', 'rich-text stream-delta-text is-streaming');
      textEl.id = 'agent-stream-bubble-text';
      textEl.hidden = !agentStreamText;
      if (agentStreamText) {
        appendMarkdownContent(textEl, agentStreamText);
      }

      const actionsWrap = el('div', 'approval-list');
      actionsWrap.id = 'agent-stream-actions';
      actionsWrap.hidden = agentStreamActions.length === 0;
      agentStreamActions.forEach(act => actionsWrap.append(renderPendingActionCard(act)));

      add(streaming, statusRow, traceWrap, textEl, actionsWrap);
      messages.append(streaming);
    } else {
      const thinking = el('article', 'message assistant thinking-bubble');
      thinking.setAttribute('role', 'status');
      thinking.setAttribute('aria-live', 'polite');
      const dots = el('span', 'thinking-dots');
      dots.setAttribute('aria-hidden', 'true');
      add(dots, el('span'), el('span'), el('span'));
      add(thinking, dots, el('span', 'thinking-label', 'OrbitDesk Agent is thinking & checking tools…'));
      messages.append(thinking);
    }
  }

  messagesWrap.append(messages);

  // Floating Jump-to-Approval pill when unapproved cards sit outside the scroll viewport
  const pendingApprovalCards = Array.from(
    messages.querySelectorAll<HTMLElement>('[data-pending-approval="true"]')
  );
  if (pendingApprovalCards.length > 0) {
    const jumpPill = el('button', 'jump-approval-pill');
    jumpPill.type = 'button';
    jumpPill.hidden = true;
    jumpPill.dataset.testid = 'jump-approval-pill';
    const countSpan = el('span', 'jump-approval-pill-count', String(pendingApprovalCards.length));
    add(jumpPill, icon('arrowDown', 13), el('span', '', 'Jump to approval'), countSpan);

    const visibleMap = new Map<HTMLElement, boolean>();
    pendingApprovalCards.forEach(c => visibleMap.set(c, true));

    const syncJumpPill = () => {
      const anyVisible = pendingApprovalCards.some(c => visibleMap.get(c) === true);
      const offscreen = pendingApprovalCards.filter(c => visibleMap.get(c) === false);
      if (anyVisible || offscreen.length === 0) {
        jumpPill.hidden = true;
        return;
      }
      countSpan.textContent = String(offscreen.length);
      jumpPill.setAttribute(
        'aria-label',
        `Jump to ${offscreen.length} pending approval${offscreen.length === 1 ? '' : 's'}`
      );
      jumpPill.hidden = false;
    };

    const checkViaGeometry = () => {
      const rootRect = messages.getBoundingClientRect();
      if (rootRect.height <= 0) return;
      pendingApprovalCards.forEach(card => {
        const r = card.getBoundingClientRect();
        const isVis = r.bottom > rootRect.top + 8 && r.top < rootRect.bottom - 8;
        visibleMap.set(card, isVis);
      });
      syncJumpPill();
    };

    jumpPill.addEventListener('click', () => {
      const target =
        pendingApprovalCards.find(c => visibleMap.get(c) === false) || pendingApprovalCards[0];
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    if (typeof IntersectionObserver === 'function') {
      const obs = new IntersectionObserver(
        entries => {
          entries.forEach(entry => {
            visibleMap.set(entry.target as HTMLElement, entry.isIntersecting);
          });
          syncJumpPill();
        },
        { root: messages, threshold: 0.05 }
      );
      pendingApprovalCards.forEach(card => obs.observe(card));
      activeApprovalObserver = obs;
    } else {
      messages.addEventListener('scroll', checkViaGeometry, { passive: true });
      queueMicrotask(checkViaGeometry);
    }

    messagesWrap.append(jumpPill);
  }

  main.append(messagesWrap);

  // Composer Dock (Claude/Gemini Card)
  const dock = el('div', 'chat-composer-dock');
  {
    const draftKey = selectedChat || PENDING_NEW_CHAT_KEY;
    const agentUnavailable = (s.app.mode === 'live' && !isAiLiveConfigured(s)) || (s.app.mode === 'live' && showActivateBanner);
    const hasConversationTurns = items.length >= 2;
    const activeAccounts = s.accounts.filter(a => a.status === 'active' && !a.paused);
    const allowedIdsList = getAllowedConnectionIds(activeConversation, s);
    const allowedIds = new Set(allowedIdsList);

    // Empty / new thread starter prompt chips
    if (!hasConversationTurns) {
      const startersWrap = el('div', 'starter-chips-wrap');
      const starters = el('div', 'starter-chips');
      starters.setAttribute('aria-label', 'Starter prompts');
      AGENT_STARTER_PROMPTS.forEach(prompt => {
        const chip = button(
          '',
          () => {
            if (agentUnavailable) {
              if (!showActivateBanner) jumpToAiSettings();
              return;
            }
            void submitAgentRun(prompt);
          },
          'starter-chip',
          prompt
        );
        add(chip, icon('spark', 13, 'chip-icon'), el('span', '', prompt));
        chip.disabled = agentRunning || agentUnavailable || !isBrowserOnline();
        starters.append(chip);
      });
      startersWrap.append(starters);
      dock.append(startersWrap);
    }

    // Optional desktop-only (>=1024px) quick account chips with Accounts label pinned OUTSIDE .account-access-scroll
    if (isDesktop) {
      const accessBar = el('div', 'account-access-bar');
      accessBar.dataset.testid = 'account-access-bar';
      accessBar.setAttribute('role', 'group');
      accessBar.setAttribute('aria-label', 'Account access for this chat');

      const barLabel = el('span', 'access-bar-label', 'Accounts');
      const scrollWrap = el('div', 'account-access-scroll-wrap');
      const scrollRow = el('div', 'account-access-scroll');
      activeAccounts.forEach((a, idx) => {
        const enabled = allowedIds.has(a.id);
        const isZoho = isZohoAccount(a);
        const chip = button(
          '',
          () => {
            const cur = getAllowedConnectionIds(activeConversation, s);
            const next = cur.includes(a.id) ? cur.filter(id => id !== a.id) : [...cur, a.id];
            chatAccountOverrides[activeConversation?.id || PENDING_NEW_CHAT_KEY] = next;
            render();
          },
          `access-chip ${enabled ? 'active' : 'off'}${isZoho ? ' has-zoho' : ''}`,
          undefined,
          true
        );
        chip.dataset.accountId = a.id;
        chip.dataset.acctIdx = String(idx % 6);
        chip.setAttribute('aria-pressed', String(enabled));
        chip.title = `${a.email}${isZoho ? ' · ZOHO · Draft-only' : ''} (${enabled ? 'allowed in this chat' : 'excluded from this chat'})`;
        add(chip, el('span', `access-dot ${enabled ? 'on' : ''}`), el('span', 'access-chip-text', a.email));
        if (isZoho) {
          chip.append(badge('ZOHO · Draft-only', 'iris zoho-chip-badge'));
        }
        scrollRow.append(chip);
      });
      if (!activeAccounts.length) {
        scrollRow.append(el('span', 'xs subtle', 'No active accounts'));
      }
      scrollWrap.append(scrollRow);

      const pinned = el('div', 'account-access-pinned');
      pinned.append(button('+ Add', () => navigate('Accounts'), 'access-chip add-chip', undefined, true));
      add(accessBar, barLabel, scrollWrap, pinned);
      dock.append(accessBar);
    }

    const form = el('form', 'chat-compose');
    const savedDraftText = composerDrafts.get(draftKey) ?? '';
    const text = area('Message', savedDraftText, 2, 'Ask OrbitDesk to summarize emails, route deadlines, or draft a reply…');
    text.input.required = true;
    text.input.dataset.focusKey = 'chat-composer-textarea';
    text.input.setAttribute('aria-label', 'Ask OrbitDesk');
    const chatIdForDraft = draftKey;

    const triggerSubmit = () => {
      if (agentRunning) {
        stopActiveAgentRun();
        return;
      }
      if (!text.input.value.trim()) return;
      if (!isBrowserOnline()) {
        showToast('Offline — reconnect to ask AI.', 'error');
        return;
      }
      stopVoiceDictation();
      if (agentUnavailable) {
        showError(
          showActivateBanner
            ? 'Tap Enable OrbitDesk Agent above to activate the agent, or tap Save message.'
            : 'Configure your own AI API key in Settings → AI & Keys to run live AI, or tap Save message.'
        );
        return;
      }
      const toSend = text.input.value;
      composerDrafts.delete(chatIdForDraft);
      void submitAgentRun(toSend, () => {
        text.input.value = '';
        autoGrowComposer(text.input);
        syncComposerSendButtonInDom();
      });
    };

    text.input.addEventListener('input', () => {
      autoGrowComposer(text.input);
      if (text.input.value) {
        composerDrafts.set(chatIdForDraft, text.input.value);
      } else {
        composerDrafts.delete(chatIdForDraft);
      }
      syncComposerSendButtonInDom();
    });
    queueMicrotask(() => {
      autoGrowComposer(text.input);
      syncComposerSendButtonInDom();
    });
    text.input.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && text.input.value.trim()) {
        e.preventDefault();
        if (agentUnavailable) {
          const toSave = text.input.value;
          void saveMessageEnsuringChat(toSave, () => {
            composerDrafts.delete(chatIdForDraft);
            text.input.value = '';
            autoGrowComposer(text.input);
            syncComposerSendButtonInDom();
          });
          return;
        }
        triggerSubmit();
      }
    });

    // Single clean .compose-toolbar row below the textarea
    const toolbar = el('div', 'compose-toolbar');
    const toolbarLeft = el('div', 'compose-toolbar-left');
    const toolbarRight = el('div', 'compose-toolbar-right');

    // Left: unified Accounts popover/sheet trigger + active-thread Prompts popover trigger
    const accountsTrigger = renderAccountsPopoverTrigger({
      accounts: s.accounts,
      allowedIds: allowedIdsList,
      disabled: agentRunning,
      onOpen: anchorEl => {
        let changed = false;
        const overrideKey = activeConversation?.id || PENDING_NEW_CHAT_KEY;
        openAccountsPopover({
          anchorEl,
          accounts: s.accounts,
          allowedIds: getAllowedConnectionIds(activeConversation, s),
          onToggleAccount: (accountId, nextAllowed) => {
            const cur = getAllowedConnectionIds(activeConversation, s);
            const next = nextAllowed
              ? cur.includes(accountId)
                ? cur
                : [...cur, accountId]
              : cur.filter(id => id !== accountId);
            chatAccountOverrides[overrideKey] = next;
            changed = true;
            // Live-sync trigger label, popover header badge, and any desktop quick chips
            const labelSpan = anchorEl.querySelector<HTMLElement>('.compose-accounts-label');
            if (labelSpan) labelSpan.textContent = `Accounts (${next.length}) ▾`;
            const popBadge = document.querySelector<HTMLElement>('[data-testid="accounts-popover"] .badge.teal');
            if (popBadge) popBadge.textContent = `${next.length} on`;
            const desktopChip = Array.from(
              document.querySelectorAll<HTMLElement>('.account-access-bar .access-chip')
            ).find(node => node.dataset.accountId === accountId);
            if (desktopChip) {
              desktopChip.classList.toggle('active', nextAllowed);
              desktopChip.classList.toggle('off', !nextAllowed);
              desktopChip.setAttribute('aria-pressed', String(nextAllowed));
              desktopChip.querySelector('.access-dot')?.classList.toggle('on', nextAllowed);
            }
          },
          onAddAccount: () => navigate('Accounts'),
          onReconnectAccount: acct => {
            if (isZohoAccount(acct)) {
              location.href = `/oauth/zoho/link?region=${encodeURIComponent(getZohoAccountRegion(acct))}`;
            } else {
              void perform(
                'account.connect',
                { email: acct.email, capabilities: acct.capabilities, workflow: 'manual' },
                value => authorizationResult(value, acct.email)
              );
            }
          },
          onClose: () => {
            if (changed) render();
          },
        });
      },
    });
    toolbarLeft.append(accountsTrigger);

    if (hasConversationTurns) {
      const promptsTrigger = el('button', 'compose-prompts-trigger');
      promptsTrigger.type = 'button';
      promptsTrigger.dataset.testid = 'compose-prompts-trigger';
      promptsTrigger.setAttribute('aria-haspopup', 'dialog');
      promptsTrigger.setAttribute('aria-expanded', 'false');
      promptsTrigger.setAttribute('aria-label', 'Show starter prompts');
      promptsTrigger.disabled = agentRunning || agentUnavailable || !isBrowserOnline();
      add(promptsTrigger, icon('spark', 13), el('span', '', 'Prompts'));
      promptsTrigger.addEventListener('click', () => {
        openPromptsPopover({
          anchorEl: promptsTrigger,
          prompts: AGENT_STARTER_PROMPTS,
          disabled: agentRunning || agentUnavailable || !isBrowserOnline(),
          onSelectPrompt: prompt => {
            if (agentUnavailable) {
              if (!showActivateBanner) jumpToAiSettings();
              return;
            }
            void submitAgentRun(prompt);
          },
        });
      });
      toolbarLeft.append(promptsTrigger);
    }

    // Right: offline cue + optional Save message + voice listening pill + 44x44 mic + 44x44 circular send/stop
    const offlinePill = el('span', 'compose-offline-pill', 'Offline');
    offlinePill.dataset.testid = 'compose-offline-pill';
    offlinePill.hidden = isBrowserOnline();
    toolbarRight.append(offlinePill);

    const showSaveMessageBtn = s.app.mode === 'demo' || agentUnavailable;
    if (showSaveMessageBtn) {
      const saveOnly = button(
        'Save message',
        () => {
          const msg = text.input.value.trim();
          if (!msg) {
            showError('Enter a message first.');
            return;
          }
          void saveMessageEnsuringChat(msg, () => {
            composerDrafts.delete(chatIdForDraft);
            text.input.value = '';
            autoGrowComposer(text.input);
            syncComposerSendButtonInDom();
          });
        },
        agentUnavailable ? 'button primary compact' : 'button secondary compact'
      );
      saveOnly.disabled = agentRunning;
      toolbarRight.append(saveOnly);
    }

    const SpeechRec = getSpeechRecognitionCtor();
    let listeningPill: HTMLButtonElement | null = null;
    if (SpeechRec) {
      listeningPill = el('button', 'voice-listening-pill');
      listeningPill.type = 'button';
      listeningPill.dataset.testid = 'voice-listening-pill';
      listeningPill.hidden = !voiceListening;
      listeningPill.style.alignSelf = 'flex-start';
      listeningPill.setAttribute('aria-label', 'Listening — tap to stop voice dictation');
      add(listeningPill, el('span', 'voice-listening-dot'), el('span', '', 'Listening… tap to stop'));
      listeningPill.addEventListener('click', () => stopVoiceDictation());

      const micBtn = el('button', voiceListening ? 'voice-mic-btn is-listening' : 'voice-mic-btn');
      micBtn.type = 'button';
      micBtn.dataset.testid = 'voice-mic-btn';
      micBtn.setAttribute('aria-pressed', String(voiceListening));
      micBtn.setAttribute('aria-label', voiceListening ? 'Stop voice dictation' : 'Dictate message with voice');
      micBtn.title = voiceListening ? 'Stop voice dictation' : 'Dictate message with voice';
      micBtn.disabled = agentRunning;
      micBtn.append(micIconSvg(16));
      micBtn.addEventListener('click', () => {
        if (voiceListening || voiceUserWantsListening) {
          stopVoiceDictation();
          return;
        }
        voiceUserWantsListening = true;
        voiceSessionChatId = chatIdForDraft;
        voiceSessionTextarea = text.input;
        resetVoiceInactivityTimer();
        launchVoiceRecognitionInstance(SpeechRec);
      });
      toolbarRight.append(micBtn);
    }

    form.addEventListener('submit', e => {
      e.preventDefault();
      triggerSubmit();
    });

    const sendBtn = el('button', agentRunning ? 'compose-send-btn is-stop' : 'compose-send-btn');
    sendBtn.dataset.testid = 'compose-send-btn';
    sendBtn.dataset.agentUnavailable = agentUnavailable ? 'true' : 'false';
    if (agentRunning) {
      sendBtn.type = 'button';
      sendBtn.setAttribute('aria-label', 'Stop generating');
      sendBtn.title = 'Stop generating';
      sendBtn.disabled = false;
      sendBtn.append(icon('stop', 15));
      sendBtn.addEventListener('click', () => stopActiveAgentRun());
    } else {
      sendBtn.type = 'submit';
      sendBtn.setAttribute('aria-label', 'Ask AI Agent');
      const hasText = Boolean(savedDraftText.trim());
      const online = isBrowserOnline();
      sendBtn.disabled = !hasText || agentUnavailable || !online;
      sendBtn.classList.toggle('is-empty', !hasText);
      sendBtn.classList.toggle('is-offline', !online);
      sendBtn.title = !online
        ? 'Offline — reconnect to ask AI'
        : agentUnavailable
          ? 'Configure or enable your AI provider first'
          : !hasText
            ? 'Type a message to send'
            : 'Send message (Ctrl/⌘+Enter)';
      sendBtn.append(icon('arrowUp', 18));
    }
    toolbarRight.append(sendBtn);

    if (showSaveMessageBtn) {
      toolbar.style.flexWrap = 'wrap';
    }
    add(toolbar, toolbarLeft, toolbarRight);
    add(form, text.wrap, listeningPill, toolbar);
    dock.append(form);
  }

  main.append(dock);
  host.append(main);
}

function replies(host: HTMLElement) {
  const s = state!;
  const sources = s.sources.filter(x => x.type === 'gmail');

  const buildCreateDraftForm = () => {
    const create = el('form', 'form-stack source-form');
    const source = select('Message to reply to', sources.map(x => ({ value: `${x.connectionId}|${x.id}`, text: x.title })));
    const content = area('Content for new reply', '', 3, 'Write what you want to say…');
    const acts = el('div', 'form-actions');
    add(
      acts,
      formSubmit(
        create,
        'Create reply draft',
        () => {
          if (!content.input.value.trim()) {
            showError('Add your reply content before creating a draft.');
            return;
          }
          const [connectionId, sourceId] = source.input.value.split('|');
          perform(
            'draft.create',
            { sourceId, connectionId, userContent: content.input.value },
            v => {
              selectedDraft = (v as { id?: string } | undefined)?.id || '';
              createDraftFormOpen = false;
              mobileDraftOpen = true;
            },
            'Reply draft created.'
          );
        },
        'button primary compact'
      ),
      button(
        'Cancel',
        () => {
          createDraftFormOpen = false;
          render();
        },
        'button secondary compact',
        undefined,
        true
      )
    );
    add(create, source.wrap, content.wrap, acts);
    return create;
  };

  // Unified single empty card when there are 0 drafts
  if (!s.drafts.length) {
    const emptyPanel = panel();
    const emptyBox = empty(
      'No reply drafts yet',
      'Sync Gmail to import messages or ask OrbitDesk AI to draft a reply for your explicit review.',
      'replies'
    );
    const ctas = el('div', 'form-actions');
    ctas.style.justifyContent = 'center';
    ctas.style.marginTop = '14px';
    const syncBtn = button('Sync Gmail', triggerSync, 'button primary');
    const askAiBtn = button(
      '',
      () => {
        composerDrafts.set(PENDING_NEW_CHAT_KEY, 'Draft a reply to my latest email');
        createQuickConversation();
      },
      'button secondary',
      'Draft with Ask AI',
      true
    );
    add(askAiBtn, icon('spark', 14), el('span', '', 'Draft with Ask AI'));
    add(ctas, syncBtn, askAiBtn);
    if (sources.length) {
      ctas.append(
        button(
          createDraftFormOpen ? 'Hide new draft' : '+ New draft',
          () => {
            createDraftFormOpen = !createDraftFormOpen;
            render();
          },
          'button secondary mobile-only-cta',
          undefined,
          true
        )
      );
    }
    emptyBox.append(ctas);
    emptyPanel.append(emptyBox);
    if (sources.length && createDraftFormOpen) {
      emptyPanel.append(buildCreateDraftForm());
    }
    host.append(emptyPanel);
    return;
  }

  if (!s.drafts.find(d => d.id === selectedDraft)) {
    selectedDraft = s.drafts[0]?.id || '';
    mobileDraftOpen = false;
  }
  const draft = s.drafts.find(d => d.id === selectedDraft) || s.drafts[0];
  const shell = el('div', `drafts-shell${mobileDraftOpen ? ' is-detail-open' : ''}`);

  // Left Pane: Scannable Drafts List + Collapsible "+ New draft" composer
  const list = panel();
  list.classList.add('drafts-list-pane');
  const listHead = el('div', 'panel-head');
  const listTitleWrap = el('div');
  add(listTitleWrap, el('h2', '', 'Reply drafts'), el('p', 'xs muted', 'Your words. Your final say.'));
  listHead.append(listTitleWrap);
  if (sources.length) {
    listHead.append(
      button(
        createDraftFormOpen ? 'Close' : '+ New draft',
        () => {
          createDraftFormOpen = !createDraftFormOpen;
          render();
        },
        'button secondary compact mobile-only-cta',
        createDraftFormOpen ? 'Close new draft form' : 'Create new draft',
        true
      )
    );
  }
  list.append(listHead);

  if (sources.length && createDraftFormOpen) {
    list.append(buildCreateDraftForm());
  }

  const dList = el('div', 'list-stack');
  s.drafts.forEach(d => {
    const row = button(
      d.subject || '(No subject)',
      () => {
        selectedDraft = d.id;
        mobileDraftOpen = true;
        render();
      },
      `draft-item ${d.id === selectedDraft ? 'active' : ''}`,
      undefined,
      true
    );
    add(row, el('span', 'subtle', `${accountName(d.connectionId)} · v${d.version}`), badge(d.status, d.status === 'sent' ? 'teal' : 'purple'));
    if (d.importedUnreviewed) row.append(badge('Review imported', 'amber'));
    dList.append(row);
  });
  list.append(dList);
  shell.append(list);

  // Right Pane: Focused Draft Review & Send with Mobile Back Button
  const p = panel();
  p.classList.add('drafts-detail-pane');
  const backBtn = button(
    '',
    () => {
      mobileDraftOpen = false;
      render();
    },
    'draft-back-btn',
    'Back to Drafts',
    true
  );
  add(backBtn, icon('back', 16), el('span', '', 'Back to Drafts'));
  p.append(backBtn);

  const pHead = el('div', 'panel-head');
  add(pHead, el('h2', '', draft.subject || 'Reply draft'), badge(draft.status, draft.status === 'sent' ? 'teal' : 'purple'));
  add(p, pHead, el('p', 'xs subtle', `From ${accountName(draft.connectionId)} · Version ${draft.version}`));

  const source = s.sources.find(x => x.id === draft.sourceId && x.connectionId === draft.connectionId);
  if (source) {
    const preview = el('details', 'source-details');
    add(preview, el('summary', '', 'Original message'), el('p', 'prewrap', source.text), safeLink(source.url));
    p.append(preview);
  }

  const locked = ['sent', 'pending', 'unknown'].includes(draft.status);
  const gate = Boolean(draft.importedUnreviewed) && !locked;
  if (draft.status === 'unknown') {
    p.append(el('div', 'alert error', 'The send outcome is unknown. Check the original mailbox before taking any further action. Automatic retry is disabled.'));
  }
  if (draft.status === 'sent') p.append(el('div', 'alert success', 'Sent'));
  if (gate) {
    p.append(el('div', 'alert warn', 'This reply was imported and has not been reviewed. Check the recipients and content, then confirm below. Sending and rephrasing stay locked until you keep this draft.'));
  }

  const form = el('form', 'form-stack');
  form.style.marginTop = '14px';
  const to = field('Recipients', 'text', draft.to.join(', '), true);
  const content = area('Your reply content', draft.userContent, 3, 'What do you want to tell them? Your content is required.');
  const body = area('Draft body', draft.body, 6);
  [to.input, content.input, body.input].forEach(x => {
    x.disabled = locked;
  });

  const buttons = el('div', 'form-actions');
  const save = formSubmit(form, 'Save draft', () =>
    perform(
      'draft.save',
      {
        id: draft.id,
        version: draft.version,
        to: to.input.value.split(',').map(x => x.trim()).filter(Boolean),
        body: body.input.value,
        userContent: content.input.value,
      },
      undefined,
      'Draft saved.'
    )
  );
  save.disabled = locked || gate;

  const review = button(
    'Review & send',
    () => {
      if (!content.input.value.trim() || !body.input.value.trim()) {
        showError('Add your reply content and a draft body before sending.');
        return;
      }
      if (content.input.value !== draft.userContent || body.input.value !== draft.body || to.input.value !== draft.to.join(', ')) {
        showError('Save your changes before reviewing this exact reply.');
        return;
      }
      confirmReply(draft);
    },
    'button secondary'
  );
  review.disabled = locked || gate;
  add(buttons, save, review);

  if (gate) {
    buttons.append(
      button(
        'Review & keep draft',
        () => {
          const recipients = to.input.value.split(',').map(x => x.trim()).filter(Boolean);
          if (!recipients.length) {
            showError('Add at least one recipient before keeping this draft.');
            return;
          }
          perform(
            'draft.save',
            { id: draft.id, version: draft.version, to: recipients, body: body.input.value, userContent: content.input.value },
            undefined,
            'Imported draft reviewed and saved. Sending is available again.'
          );
        },
        'button primary',
        'Review and keep the imported draft'
      )
    );
  }

  const replyMode = select(
    'Reply mode',
    [
      { value: 'curate', text: 'AI-curated reply from outline' },
      { value: 'exact', text: 'Exact wording verbatim' },
    ],
    'curate'
  );
  const tone = select(
    'Rephrase tone',
    [
      { value: 'clear', text: 'Clear and concise' },
      { value: 'friendly', text: 'Friendly' },
      { value: 'formal', text: 'Formal' },
    ],
    'clear'
  );
  const rephraseHint = el('p', 'xs subtle', '');
  const rephrase = button(
    'Rephrase saved draft',
    () =>
      perform('draft.rephrase', { id: draft.id, version: draft.version, tone: tone.input.value }, value => {
        notice = 'Suggested wording (not saved): ' + String((value as { replyText?: string } | undefined)?.replyText ?? '').slice(0, 300);
      }),
    'text-button'
  );
  const aiRephraseReady = !locked && !gate && Boolean(s.settings.aiConsent) && Boolean(s.settings.aiEnabled) && Boolean(s.app.aiConfigured);
  const syncReplyModeUi = () => {
    const isExact = replyMode.input.value === 'exact';
    tone.wrap.hidden = isExact;
    rephrase.disabled = isExact || !aiRephraseReady;
    rephraseHint.textContent = isExact
      ? 'Exact wording mode keeps your supplied text verbatim when saving or sending.'
      : aiRephraseReady
        ? 'AI-curated mode proposes polished wording from your outline. Review and save before sending.'
        : 'Rephrasing requires AI consent, enabled AI, and a confirmed free or personal API key configured in Settings.';
  };
  replyMode.input.addEventListener('change', syncReplyModeUi);
  syncReplyModeUi();

  add(
    form,
    to.wrap,
    content.wrap,
    el('p', 'xs subtle', 'A reply must contain content you supplied. AI suggestions cannot authorize a send.'),
    body.wrap,
    buttons,
    el('hr'),
    replyMode.wrap,
    tone.wrap,
    rephrase,
    rephraseHint
  );
  p.append(form);
  shell.append(p);
  host.append(shell);
}

function confirmReply(draft: ReplyDraft) {
  const exact = { ...draft, to: [...draft.to] };
  const d = modal('Confirm this exact reply');
  d.append(
    el(
      'p',
      'muted',
      state!.app.mode === 'demo'
        ? 'Demo action only. No real email will be sent.'
        : `OrbitDesk sends the exact saved Version ${exact.version} below. Automatic retry on unknown outcomes is disabled.`
    )
  );
  const box = el('div', 'send-preview');
  const isReply = Boolean(
    exact.messageId?.trim() ||
    (exact.threadId && exact.threadId !== 'new' && exact.sourceId !== 'chat-draft')
  );
  add(
    box,
    badge(`Exact Version ${exact.version} · locked`, 'purple'),
    el('p', 'small muted', `From: ${accountName(exact.connectionId)}`),
    el('p', 'small', `To: ${exact.to.join(', ')}`),
    el('h4', '', isReply ? `Re: ${exact.subject.replace(/^Re:\s*/i, '')}` : exact.subject),
    el('p', 'prewrap', exact.body),
    el('p', 'xs subtle', `Thread: ${exact.threadId}`)
  );
  const authorize = check('I authorize this exact message');
  const send = button(
    'Send this exact reply',
    () => {
      if (!authorize.input.checked) return;
      send.disabled = true;
      const recipients = exact.to.join(', ') || 'recipient';
      void (async () => {
        let bodyHash: string;
        try {
          bodyHash = await computeDraftBodyHash(exact);
        } catch (err) {
          send.disabled = false;
          const msg = `Could not compute send integrity hash: ${err instanceof Error ? err.message : 'crypto unavailable'}`;
          showError(msg);
          showToast(msg);
          return;
        }
        d.close();
        perform(
          'draft.send',
          {
            id: exact.id,
            version: exact.version,
            instruction: 'send',
            to: exact.to,
            subject: exact.subject,
            bodyHash,
          },
          () => {
            showToast(`Email sent to ${recipients}`);
          },
          `Email sent to ${recipients}.`,
          true,
          errMsg => {
            const msg = `Email send failed: ${errMsg || 'Request was rejected.'}`;
            problem = msg;
            showToast(msg);
          }
        );
      })();
    },
    'button accent-send'
  );
  send.disabled = true;
  authorize.input.addEventListener('change', () => {
    send.disabled = !authorize.input.checked;
  });
  const actions = el('div', 'modal-actions');
  add(actions, button('Cancel', () => d.close(), 'button secondary'), send);
  add(d, box, authorize.wrap, actions);
}

function accounts(host: HTMLElement) {
  const s = state!;
  const toolbar = el('div', 'section-toolbar');
  add(
    toolbar,
    el('p', 'muted', 'Authorize only the access you need. Sync health reflects the last fully completed import; an unfinished page never looks fresh.'),
    button('Connect Google account', () => connectDialog(), 'button primary mobile-only-cta')
  );
  host.append(toolbar);

  const grid = el('div', 'account-grid');
  s.accounts.forEach((a, idx) => {
    const warn = a.status === 'reconnect' || a.status === 'blocked';
    const isZoho = isZohoAccount(a);
    const zohoRegion = isZoho ? getZohoAccountRegion(a) : '';
    const p = panel();
    p.classList.add('account-card', warn ? 'warn-card' : 'active-card');
    if (isZoho) p.classList.add('zoho-account-card');
    const head = el('div', 'account-card-head');
    const orb = el(
      'div',
      `acc-orb ${warn ? 'warn' : isZoho ? 'zoho' : idx % 2 === 1 ? 'violet' : ''}`,
      isZoho ? 'Z' : a.email[0]?.toUpperCase() || 'G'
    );
    const meta = el('div', 'account-card-meta');
    const escapedEmail = a.email.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cleanedLabel = (a.label || '')
      .replace(new RegExp(`\\(\\s*${escapedEmail}\\s*\\)`, 'i'), '')
      .trim();
    const distinctLabel = isZoho
      ? `Zoho Mail${zohoRegion ? ` · ${zohoRegion}` : ''}`
      : cleanedLabel && cleanedLabel.toLowerCase() !== a.email.trim().toLowerCase()
        ? cleanedLabel
        : 'Google account';
    add(meta, el('p', `eyebrow ${warn ? 'amber' : isZoho ? 'purple' : ''}`, distinctLabel), el('h3', 'account-email', a.email));
    const st = a.paused
      ? 'Paused'
      : a.status === 'active'
        ? 'Connected'
        : a.status === 'reconnect'
          ? 'Needs reconnect'
          : a.status === 'blocked'
            ? 'Blocked'
            : 'Disconnected';
    const stKind = a.status === 'active' && !a.paused ? 'teal' : a.status === 'disconnected' ? '' : 'amber';
    add(head, orb, meta, badge(st, stKind));
    const syncText = s.app.mode === 'demo'
      ? 'Sample account · no live connection'
      : `${a.lastSync ? `Last sync ${dateLabel(a.lastSync)}` : 'Not synced yet'}${a.backgroundReady ? ' · Background ready' : ''}`;
    add(p, head, el('p', 'xs subtle', syncText));
    if (a.error) p.append(el('p', 'connection-error', a.error));
    if (a.freshnessWarning && a.freshnessWarning !== a.error) p.append(el('p', 'connection-error', a.freshnessWarning));

    const capabilities = el('div', 'row-tags');
    const capSet = new Set<string>(a.capabilities);
    const hasMailRead = capSet.has('mail.read');
    const hasMailSend = capSet.has('mail.send');
    const hasCalList = capSet.has('calendar.list');
    const hasCalRead = capSet.has('calendar.read');
    const hasCalWrite = capSet.has('calendar.write');
    const hasClassRead = capSet.has('classroom.read');
    const hasTasksRead = capSet.has('tasks.read');
    const hasTasksWrite = capSet.has('tasks.write');
    const hasDriveRead = capSet.has('drive.read');
    const hasDocsRead = capSet.has('docs.read');
    const hasDocsWrite = capSet.has('docs.write');
    const hasSheetsRead = capSet.has('sheets.read');
    const hasSheetsWrite = capSet.has('sheets.write');
    const hasContactsRead = capSet.has('contacts.read');
    const hasSlidesRead = capSet.has('slides.read');
    if (isZoho) {
      capabilities.append(badge('ZOHO · Draft-only', 'iris'));
      capabilities.append(badge('Zoho Mail: Read & Draft only', 'blue'));
    } else {
      if (hasMailRead || hasMailSend) {
        capabilities.append(badge(`Gmail: ${hasMailRead && hasMailSend ? 'Read & Reply' : hasMailSend ? 'Send only' : 'Read-only'}`, 'blue'));
      }
      if (hasCalList || hasCalRead || hasCalWrite) {
        capabilities.append(badge(`Calendar: ${hasCalWrite ? 'Read & Write' : hasCalRead ? 'Read-only' : 'List only'}`, 'teal'));
      }
      if (hasClassRead) capabilities.append(badge('Classroom: Read-only', 'purple'));
      if (hasTasksRead || hasTasksWrite) {
        capabilities.append(badge(`Tasks: ${hasTasksWrite ? 'Read & Write' : 'Read-only'}`, 'teal'));
      }
      if (hasDriveRead) capabilities.append(badge('Drive: Read-only', 'blue'));
      if (hasDocsRead || hasDocsWrite) {
        capabilities.append(badge(`Docs: ${hasDocsWrite ? 'Read & Write' : 'Read-only'}`, 'blue'));
      }
      if (hasSheetsRead || hasSheetsWrite) {
        capabilities.append(badge(`Sheets: ${hasSheetsWrite ? 'Read & Write' : 'Read-only'}`, 'teal'));
      }
      if (hasContactsRead) capabilities.append(badge('Contacts: Read-only', 'purple'));
      if (hasSlidesRead) capabilities.append(badge('Slides: Read-only', 'amber'));
      if (!a.capabilities.length) capabilities.append(badge('No app access', 'amber'));
    }
    p.append(capabilities);

    if (a.status === 'disconnected') {
      const msg = el('p', 'xs subtle', 'Disconnected. Connect again to use this account.');
      msg.style.marginTop = 'auto';
      msg.style.paddingTop = '8px';
      p.append(msg);
      grid.append(p);
      return;
    }

    const foot = el('div', 'account-card-foot');
    const actions = el('div', 'account-card-actions');
    if (warn) {
      if (isZoho) {
        const zohoReconnect = el('a', 'button primary', 'Reconnect Zoho');
        zohoReconnect.href = `/oauth/zoho/link?region=${encodeURIComponent(zohoRegion)}`;
        actions.append(zohoReconnect);
      } else {
        actions.append(
          button(
            'Reconnect',
            () => perform('account.connect', { email: a.email, capabilities: a.capabilities, workflow: 'manual' }, value => authorizationResult(value, a.email)),
            'button primary'
          )
        );
      }
    }
    if (!isZoho) {
      actions.append(
        button('Apps & access', () => connectDialog({ email: a.email, capabilities: a.capabilities, workflow: 'manual' }), 'button secondary')
      );
    }
    add(
      actions,
      button(a.paused ? 'Resume' : 'Pause', () => perform('account.pause', { id: a.id, paused: !a.paused }), 'button secondary'),
      button(
        'Disconnect',
        () => {
          const d = modal('Disconnect this account?');
          const acts = el('div', 'modal-actions');
          add(
            acts,
            button('Cancel', () => d.close(), 'button secondary'),
            button(
              'Disconnect account',
              () => {
                d.close();
                perform('account.disconnect', { id: a.id });
              },
              'button danger'
            )
          );
          add(d, el('p', '', a.email), el('p', 'muted', 'Importing and routing for this connection will stop. Your saved workspace records remain available.'), acts);
        },
        'account-disconnect-btn',
        `Disconnect ${a.email}`
      )
    );
    if (isZoho) {
      add(foot, actions, el('span', 'xs subtle', 'Draft-only connector — emails are never sent automatically.'));
    } else {
      const bgBtnLabel = a.backgroundReady ? 'Update background access' : 'Authorize background access';
      add(foot, actions, button(bgBtnLabel, () => backgroundDialog(a.email, a.backgroundCapabilities), 'text-button'));
    }
    p.append(foot);
    grid.append(p);
  });

  if (!s.accounts.length) {
    const emptyPanel = panel();
    emptyPanel.style.gridColumn = '1 / -1';
    emptyPanel.append(empty('Bring your accounts together', 'Connect a Google account after deployment to start importing bounded changes.', 'accounts'));
    grid.append(emptyPanel);
  }
  host.append(grid);

  // Calm Zoho Mail Connect Card (Read + Draft Only, Multi-DC region picker)
  const zohoCard = panel();
  zohoCard.classList.add('zoho-connect-card');
  zohoCard.dataset.testid = 'zoho-connect-card';
  const zohoHead = el('div', 'zoho-card-head');
  const zohoTitleWrap = el('div', 'zoho-card-title-wrap');
  const zohoOrb = el('div', 'acc-orb zoho', 'Z');
  const zohoMeta = el('div', 'account-card-meta');
  add(
    zohoMeta,
    el('p', 'eyebrow purple', 'Optional mail connector'),
    el('h2', '', 'Connect Zoho Mail (Read + Draft Only)')
  );
  add(zohoTitleWrap, zohoOrb, zohoMeta);
  add(zohoHead, zohoTitleWrap, badge('ZOHO · Draft-only', 'iris'));
  const zohoCopy = el(
    'p',
    'muted small',
    'Reads messages and creates drafts only — OrbitDesk never sends emails autonomously through Zoho. Choose your Zoho datacenter region to open the safe confirmation screen.'
  );
  const zohoSelfHost = el('details', 'self-host-details');
  zohoSelfHost.append(
    el('summary', 'self-host-summary', 'Self-hosting details'),
    el('p', 'self-host-copy', 'Requires ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET configured on your server.')
  );
  const zohoControls = el('div', 'zoho-connect-controls');
  const regionSelect = select(
    'Zoho datacenter region',
    ZOHO_DATACENTERS.map(dc => ({ value: dc.value, text: dc.label })),
    selectedZohoRegion
  );
  regionSelect.input.dataset.testid = 'zoho-region-select';
  regionSelect.input.setAttribute('aria-label', 'Zoho datacenter region');
  const zohoLink = el('a', 'button primary zoho-connect-link', 'Connect Zoho Mail');
  zohoLink.dataset.testid = 'zoho-connect-link';
  zohoLink.href = `/oauth/zoho/link?region=${encodeURIComponent(selectedZohoRegion)}`;
  regionSelect.input.addEventListener('change', () => {
    selectedZohoRegion = regionSelect.input.value || 'zoho.in';
    zohoLink.href = `/oauth/zoho/link?region=${encodeURIComponent(selectedZohoRegion)}`;
  });
  add(zohoControls, regionSelect.wrap, zohoLink);
  add(zohoCard, zohoHead, zohoCopy, zohoSelfHost, zohoControls);
  host.append(zohoCard);

  const calendar = panel('Calendar destinations', 'Only explicitly authorized writable calendars can receive events.');
  const calList = el('div', 'calendar-list');
  s.calendars.forEach((c, idx) => {
    const row = el('div', 'calendar-row');
    const info = el('div', 'calendar-info');
    const tile = el('div', `cat-tile sm ${c.writable ? (idx % 2 === 0 ? 'interview' : 'assignment') : 'exam'}`);
    tile.append(icon('calendar', 15));
    const text = el('div', 'calendar-text');
    add(text, el('p', 'calendar-name', c.summary), el('p', 'calendar-owner', accountName(c.connectionId)));
    add(info, tile, text);
    add(row, info, badge(c.writable ? 'Writable' : 'Read only', c.writable ? 'teal' : 'amber'));
    calList.append(row);
  });
  calendar.append(calList);
  host.append(calendar);
}

function authorizationResult(value: unknown, hintedEmail?: string) {
  const rec = value as { authorizationUrl?: string; authUrl?: string; url?: string } | undefined;
  const rawUrl = rec?.authorizationUrl || rec?.authUrl || rec?.url;
  if (!rawUrl) return;
  try {
    const parsed = new URL(rawUrl, location.origin);
    const noUserinfo = !parsed.username && !parsed.password;
    const sameEdgeAuth = parsed.origin === location.origin && parsed.pathname.startsWith('/oauth/') && noUserinfo;
    const googleAuth = parsed.protocol === 'https:' && parsed.hostname === 'accounts.google.com' && noUserinfo;
    if (googleAuth || sameEdgeAuth) {
      const owner = state?.app.owner.toLowerCase() ?? '';
      const target = (hintedEmail ?? '').trim().toLowerCase();
      const isSecondary = Boolean(target && owner && target !== owner);
      const d = modal('Authorize Google access');
      add(d, el('p', 'muted', 'Review every requested permission on Google’s consent screen, then return here and refresh account status.'));
      if (isSecondary && googleAuth) {
        const tip = el('div', 'alert warn');
        add(
          tip,
          el(
            'p',
            'small',
            `Secondary/edu/work account (${target}): copy this link and open it in a single-account Incognito/private window signed into only ${target} to avoid Google’s multi-login redirect bug. Tick every granular permission checkbox.`
          )
        );
        d.append(tip);
      }
      const acts = el('div', 'modal-actions');
      const copyBtn = button(
        'Copy link',
        () =>
          copyTextSafe(
            parsed.href,
            () => {
              copyBtn.textContent = 'Copied!';
            },
            'Could not access clipboard; copy the authorization link manually.'
          ),
        'button secondary'
      );
      const nativeBridge = getNativeBridge();
      const continueControl = nativeBridge?.openAuth
        ? button('Open Google Sign-In ↗', () => {
            d.close();
            nativeBridge.openAuth?.(parsed.href);
          }, 'button primary')
        : (() => {
            const a = el('a', 'button primary', 'Continue to Google ↗');
            a.href = parsed.href;
            if (googleAuth) {
              a.target = '_blank';
              a.rel = 'noopener noreferrer';
            }
            return a;
          })();
      add(acts, button('Close', () => d.close(), 'button secondary'), copyBtn, continueControl);
      d.append(acts);
    }
  } catch {
    showError('The server did not return a valid Google authorization link.');
  }
}

type WorkspaceCapability =
  | Capability
  | 'tasks.read'
  | 'tasks.write'
  | 'drive.read'
  | 'docs.read'
  | 'docs.write'
  | 'sheets.read'
  | 'sheets.write'
  | 'contacts.read'
  | 'slides.read';

type AppSelection = {
  gmail: 'off' | 'read' | 'read_send';
  calendar: 'off' | 'list' | 'read' | 'read_write';
  classroom: 'off' | 'read';
  tasks: 'off' | 'read' | 'read_write';
  drive: 'off' | 'read';
  docs: 'off' | 'read' | 'read_write';
  sheets: 'off' | 'read' | 'read_write';
  contacts: 'off' | 'read';
  slides: 'off' | 'read';
};

function capsToApps(caps: readonly string[]): AppSelection {
  const set = new Set(caps);
  return {
    gmail: set.has('mail.read') && set.has('mail.send') ? 'read_send' : set.has('mail.read') ? 'read' : 'off',
    calendar: set.has('calendar.write') ? 'read_write' : set.has('calendar.read') ? 'read' : set.has('calendar.list') ? 'list' : 'off',
    classroom: set.has('classroom.read') ? 'read' : 'off',
    tasks: set.has('tasks.write') ? 'read_write' : set.has('tasks.read') ? 'read' : 'off',
    drive: set.has('drive.read') ? 'read' : 'off',
    docs: set.has('docs.write') ? 'read_write' : set.has('docs.read') ? 'read' : 'off',
    sheets: set.has('sheets.write') ? 'read_write' : set.has('sheets.read') ? 'read' : 'off',
    contacts: set.has('contacts.read') ? 'read' : 'off',
    slides: set.has('slides.read') ? 'read' : 'off',
  };
}

function appsToCaps(sel: AppSelection): WorkspaceCapability[] {
  const out: WorkspaceCapability[] = [];
  if (sel.gmail === 'read') out.push('mail.read');
  if (sel.gmail === 'read_send') out.push('mail.read', 'mail.send');
  if (sel.calendar === 'list') out.push('calendar.list');
  if (sel.calendar === 'read') out.push('calendar.list', 'calendar.read');
  if (sel.calendar === 'read_write') out.push('calendar.list', 'calendar.read', 'calendar.write');
  if (sel.classroom === 'read') out.push('classroom.read');
  if (sel.tasks === 'read') out.push('tasks.read');
  if (sel.tasks === 'read_write') out.push('tasks.read', 'tasks.write');
  if (sel.drive === 'read') out.push('drive.read');
  if (sel.docs === 'read') out.push('docs.read');
  if (sel.docs === 'read_write') out.push('docs.read', 'docs.write');
  if (sel.sheets === 'read') out.push('sheets.read');
  if (sel.sheets === 'read_write') out.push('sheets.read', 'sheets.write');
  if (sel.contacts === 'read') out.push('contacts.read');
  if (sel.slides === 'read') out.push('slides.read');
  return out;
}

const APP_PRESETS: Record<'personal' | 'work' | 'edu' | 'full', AppSelection> = {
  personal: {
    gmail: 'read_send',
    calendar: 'read_write',
    classroom: 'off',
    tasks: 'read_write',
    drive: 'off',
    docs: 'off',
    sheets: 'off',
    contacts: 'read',
    slides: 'off',
  },
  work: {
    gmail: 'read',
    calendar: 'read',
    classroom: 'off',
    tasks: 'off',
    drive: 'read',
    docs: 'read',
    sheets: 'read',
    contacts: 'read',
    slides: 'read',
  },
  edu: {
    gmail: 'read',
    calendar: 'read',
    classroom: 'read',
    tasks: 'off',
    drive: 'read',
    docs: 'read',
    sheets: 'off',
    contacts: 'off',
    slides: 'read',
  },
  full: {
    gmail: 'read_send',
    calendar: 'read_write',
    classroom: 'read',
    tasks: 'read_write',
    drive: 'read',
    docs: 'read_write',
    sheets: 'read_write',
    contacts: 'read',
    slides: 'read',
  },
};

function buildAppPermissionPicker(initialCaps: readonly string[]) {
  const current = capsToApps(initialCaps);
  const wrap = el('div', 'perm-picker');

  const presets = el('div', 'perm-presets');
  const applyPreset = (sel: AppSelection) => {
    gmailSel.input.value = sel.gmail;
    calSel.input.value = sel.calendar;
    classSel.input.value = sel.classroom;
    tasksSel.input.value = sel.tasks;
    driveSel.input.value = sel.drive;
    docsSel.input.value = sel.docs;
    sheetsSel.input.value = sel.sheets;
    contactsSel.input.value = sel.contacts;
    slidesSel.input.value = sel.slides;
    updateSummary();
  };
  add(
    presets,
    el('span', 'xs subtle', 'Quick preset:'),
    button('Personal', () => applyPreset(APP_PRESETS.personal), 'tab'),
    button('Work (read-only)', () => applyPreset(APP_PRESETS.work), 'tab'),
    button('Student / Edu', () => applyPreset(APP_PRESETS.edu), 'tab'),
    button('Full Workspace', () => applyPreset(APP_PRESETS.full), 'tab')
  );

  const makeCard = (glyph: IconName, tone: string, title: string, desc: string, ctrl: HTMLElement) => {
    const row = el('div', 'perm-row');
    const head = el('div', 'perm-row-head');
    const tile = el('div', `cat-tile sm ${tone}`);
    tile.append(icon(glyph, 15));
    const meta = el('div', 'perm-row-meta');
    add(meta, el('strong', 'perm-row-title', title), el('span', 'xs subtle', desc));
    add(head, tile, meta);
    add(row, head, ctrl);
    return row;
  };

  const gmailSel = select(
    'Gmail access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read' },
      { value: 'read_send', text: 'Read & Send*' },
    ],
    current.gmail
  );
  gmailSel.input.setAttribute('aria-label', 'Gmail access');

  const calSel = select(
    'Google Calendar access',
    [
      { value: 'off', text: 'Off' },
      { value: 'list', text: 'List' },
      { value: 'read', text: 'Read' },
      { value: 'read_write', text: 'Read & Write' },
    ],
    current.calendar
  );
  calSel.input.setAttribute('aria-label', 'Google Calendar access');

  const classSel = select(
    'Google Classroom access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read only' },
    ],
    current.classroom
  );
  classSel.input.setAttribute('aria-label', 'Google Classroom access');

  const tasksSel = select(
    'Google Tasks access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read' },
      { value: 'read_write', text: 'Read & Write' },
    ],
    current.tasks
  );
  tasksSel.input.setAttribute('aria-label', 'Google Tasks access');

  const driveSel = select(
    'Google Drive access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read only' },
    ],
    current.drive
  );
  driveSel.input.setAttribute('aria-label', 'Google Drive access');

  const docsSel = select(
    'Google Docs access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read' },
      { value: 'read_write', text: 'Read & Write' },
    ],
    current.docs
  );
  docsSel.input.setAttribute('aria-label', 'Google Docs access');

  const sheetsSel = select(
    'Google Sheets access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read' },
      { value: 'read_write', text: 'Read & Write' },
    ],
    current.sheets
  );
  sheetsSel.input.setAttribute('aria-label', 'Google Sheets access');

  const contactsSel = select(
    'Google Contacts access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read only' },
    ],
    current.contacts
  );
  contactsSel.input.setAttribute('aria-label', 'Google Contacts access');

  const slidesSel = select(
    'Google Slides access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read only' },
    ],
    current.slides
  );
  slidesSel.input.setAttribute('aria-label', 'Google Slides access');

  const rows = el('div', 'perm-rows');
  add(
    rows,
    makeCard('replies', 'book_return', 'Gmail', 'Import emails · *send requires approval', gmailSel.wrap),
    makeCard('calendar', 'interview', 'Google Calendar', 'Writable destinations only for writes', calSel.wrap),
    makeCard('cap', 'assignment', 'Google Classroom', 'Strictly read-only coursework', classSel.wrap),
    makeCard('tasks', 'interview', 'Google Tasks', 'List, create & complete tasks', tasksSel.wrap),
    makeCard('folder', 'book_return', 'Google Drive', 'Search & read file metadata', driveSel.wrap),
    makeCard('doc', 'book_return', 'Google Docs', 'Read text or create new docs', docsSel.wrap),
    makeCard('table', 'interview', 'Google Sheets', 'Read ranges or append rows safely', sheetsSel.wrap),
    makeCard('contacts', 'assignment', 'Google Contacts', 'Read-only People lookup', contactsSel.wrap),
    makeCard('slides', 'exam', 'Google Slides', 'Read-only slide & speaker notes', slidesSel.wrap)
  );

  const writeWarn = el('div', 'alert warn perm-write-warn');
  const scopeLine = el('p', 'xs subtle perm-scope-line');
  const read = (): WorkspaceCapability[] =>
    appsToCaps({
      gmail: gmailSel.input.value as AppSelection['gmail'],
      calendar: calSel.input.value as AppSelection['calendar'],
      classroom: classSel.input.value as AppSelection['classroom'],
      tasks: tasksSel.input.value as AppSelection['tasks'],
      drive: driveSel.input.value as AppSelection['drive'],
      docs: docsSel.input.value as AppSelection['docs'],
      sheets: sheetsSel.input.value as AppSelection['sheets'],
      contacts: contactsSel.input.value as AppSelection['contacts'],
      slides: slidesSel.input.value as AppSelection['slides'],
    });
  const updateSummary = () => {
    const caps = read();
    scopeLine.textContent = caps.length
      ? `Google permissions requested (${caps.length}): ${caps.join(', ')}`
      : 'Select at least one app access level above.';
    const writableApps: string[] = [];
    if (caps.includes('calendar.write')) writableApps.push('Calendar');
    if (caps.includes('tasks.write')) writableApps.push('Tasks');
    if (caps.includes('docs.write')) writableApps.push('Docs');
    if (caps.includes('sheets.write')) writableApps.push('Sheets');
    if (writableApps.length) {
      writeWarn.hidden = false;
      writeWarn.textContent = `Write access enabled for ${writableApps.join(', ')}. Internal OrbitDesk storage Sheets remain protected. *Gmail sending always requires explicit human approval in Replies.`;
    } else {
      writeWarn.hidden = true;
      writeWarn.textContent = '';
    }
  };
  [
    gmailSel.input,
    calSel.input,
    classSel.input,
    tasksSel.input,
    driveSel.input,
    docsSel.input,
    sheetsSel.input,
    contactsSel.input,
    slidesSel.input,
  ].forEach(sel => sel.addEventListener('change', updateSummary));
  updateSummary();

  const note = el(
    'p',
    'xs subtle',
    'Drive, Contacts, Slides, and Classroom remain strictly read-only. You can adjust or revoke permissions at any time.'
  );
  add(wrap, presets, rows, writeWarn, scopeLine, note);
  return { wrap, read };
}

function connectDialog(preset?: { email?: string; capabilities?: readonly string[]; workflow?: 'manual' | 'agent' }) {
  const isEdit = Boolean(preset?.email);
  const d = modal(isEdit ? 'Manage apps & permissions' : 'Connect a Google account');
  d.classList.add('modal-wide');
  const f = el('form', 'form-stack');
  const email = field('Google account email', 'email', preset?.email ?? '', false, 'you@gmail.com, work, or student@bmu.edu.in');
  if (isEdit) email.input.readOnly = true;
  add(
    f,
    email.wrap,
    el(
      'p',
      'small muted',
      'Pick exactly which Google apps this account shares and how much access each app gets. Credentials remain in restricted server storage.'
    )
  );
  const picker = buildAppPermissionPicker(preset?.capabilities ?? []);
  f.append(picker.wrap);
  const acts = el('div', 'modal-actions');
  add(
    acts,
    button('Cancel', () => d.close(), 'button secondary'),
    formSubmit(f, isEdit ? 'Update permissions on Google' : 'Begin Google authorization', () => {
      const capabilities = picker.read();
      if (!capabilities.length) {
        showError('Select at least one app permission.');
        return;
      }
      const targetEmail = email.input.value.trim() || undefined;
      d.close();
      perform(
        'account.connect',
        { capabilities, email: targetEmail, workflow: preset?.workflow ?? 'manual' },
        value => authorizationResult(value, targetEmail)
      );
    })
  );
  f.append(acts);
  d.append(f);
}

function backgroundDialog(email: string, existingCapabilities?: readonly string[]) {
  const d = modal('Authorize background access');
  d.classList.add('modal-wide');
  const f = el('form', 'form-stack');
  f.append(
    el(
      'p',
      'small muted',
      `Background (scheduled) access for ${email} is granted separately from direct access and strictly rejects extra scopes. Select only what scheduled imports need.`
    )
  );
  const picker = buildAppPermissionPicker(existingCapabilities ?? []);
  f.append(picker.wrap);
  const acts = el('div', 'modal-actions');
  add(
    acts,
    button('Cancel', () => d.close(), 'button secondary'),
    formSubmit(f, 'Begin background authorization', () => {
      const capabilities = picker.read();
      if (!capabilities.length) {
        showError('Select at least one app permission.');
        return;
      }
      d.close();
      perform('account.connect', { email, capabilities, workflow: 'agent' }, value => authorizationResult(value, email));
    })
  );
  f.append(acts);
  d.append(f);
}

function routinesView(host: HTMLElement) {
  const s = state!;
  const items = getRoutinesList(s);

  if (!s.settings.automationEnabled) {
    const banner = el('section', 'routine-banner');
    banner.dataset.testid = 'routine-automation-banner';
    const copy = el('div', 'routine-banner-copy');
    add(
      copy,
      el('strong', 'routine-banner-title', 'Background automation is off'),
      el(
        'p',
        'small',
        'Scheduled tasks run automatically via background scheduler when Automation is ON. Gmail stays draft-only and Classroom stays read-only.'
      )
    );
    const acts = el('div', 'routine-banner-actions');
    add(
      acts,
      button(
        'Enable Automation',
        () =>
          perform(
            'settings.save',
            { settings: { ...s.settings, automationEnabled: true } },
            undefined,
            'Automation enabled. Scheduled tasks will run automatically.'
          ),
        'button primary compact'
      ),
      button(
        'Open Settings',
        () => {
          settingsTab = 'workspace';
          navigate('Settings');
        },
        'button secondary compact',
        undefined,
        true
      )
    );
    add(banner, copy, acts);
    host.append(banner);
  }

  const toolbar = el('div', 'section-toolbar');
  add(
    toolbar,
    el(
      'p',
      'muted',
      'Automate recurring or one-time prompts on your local schedule. Gmail stays draft-only · Classroom stays read-only.'
    ),
    button('New scheduled task', () => routineDialog(), 'button primary mobile-only-cta')
  );
  host.append(toolbar);

  // 1-click starter templates strip
  const tplSection = el('section', 'panel routine-templates-panel');
  tplSection.dataset.testid = 'routine-templates';
  add(tplSection, el('p', 'eyebrow', '1-Click Starter Templates'));
  const tplGrid = el('div', 'routine-templates-grid');
  ROUTINE_TEMPLATES.forEach(tpl => {
    const cardBtn = button(
      '',
      () =>
        routineDialog(undefined, {
          title: tpl.title,
          prompt: tpl.prompt,
          frequency: tpl.frequency,
          timeOfDay: tpl.timeOfDay,
          ...(tpl.dayOfWeek !== undefined ? { dayOfWeek: tpl.dayOfWeek } : {}),
          allowCalendarWrite: tpl.allowCalendarWrite,
        }),
      'routine-template-card',
      `Use template: ${tpl.label}`
    );
    const tplHead = el('div', 'routine-template-head');
    add(tplHead, icon('clock', 14), el('span', 'routine-template-title', tpl.label));
    add(cardBtn, tplHead, el('span', 'xs subtle', tpl.desc));
    tplGrid.append(cardBtn);
  });
  tplSection.append(tplGrid);
  host.append(tplSection);

  const listPanel = el('section', 'panel routine-list-panel');
  if (!items.length) {
    const emptyBox = empty(
      'No scheduled tasks yet',
      'Pick a starter template above or create a one-time, hourly, daily, weekday, weekly, or monthly schedule.',
      'clock'
    );
    const ctaWrap = el('div', 'form-actions');
    ctaWrap.style.justifyContent = 'center';
    ctaWrap.style.marginTop = '12px';
    ctaWrap.append(button('Create first scheduled task', () => routineDialog(), 'button primary compact'));
    emptyBox.append(ctaWrap);
    listPanel.append(emptyBox);
    host.append(listPanel);
    return;
  }

  const list = el('div', 'routine-list');
  items.forEach(r => {
    const row = el('article', `routine-row ${r.enabled ? '' : 'disabled'}`.trim());
    row.dataset.routineId = r.id;

    const head = el('div', 'routine-row-head');
    const copy = el('div', 'routine-row-copy');
    const titleLine = el('div', 'routine-title-line');
    add(
      titleLine,
      el('h3', 'routine-title', r.title),
      badge(r.enabled ? 'Enabled' : 'Disabled', r.enabled ? 'teal' : ''),
      badge(r.allowCalendarWrite ? 'Calendar writes ON' : 'Drafts & read-only', r.allowCalendarWrite ? 'blue' : '')
    );
    const countdown = formatNextRunCountdown(r);
    const sched = el(
      'p',
      'routine-schedule',
      countdown ? `${formatRoutineSchedule(r)} · ${countdown}` : formatRoutineSchedule(r)
    );
    add(copy, titleLine, sched);

    const toggleWrap = el('label', 'routine-toggle-wrap');
    const toggleInput = el('input', 'toggle-input');
    toggleInput.type = 'checkbox';
    toggleInput.checked = r.enabled;
    toggleInput.setAttribute('aria-label', `${r.enabled ? 'Disable' : 'Enable'} ${r.title}`);
    toggleInput.addEventListener('change', () => {
      const nextEnabled = toggleInput.checked;
      perform(
        'routine.save',
        {
          id: r.id,
          version: r.version,
          title: r.title,
          prompt: r.prompt,
          enabled: nextEnabled,
          frequency: r.frequency,
          timeOfDay: r.timeOfDay,
          ...(r.frequency === 'once' && r.runDate ? { runDate: r.runDate } : {}),
          ...(r.frequency === 'hourly' ? { intervalHours: r.intervalHours ?? 1 } : {}),
          ...(r.frequency === 'weekly' ? { dayOfWeek: r.dayOfWeek ?? 1 } : {}),
          ...(r.frequency === 'monthly' ? { dayOfMonth: r.dayOfMonth ?? 1 } : {}),
          allowCalendarWrite: Boolean(r.allowCalendarWrite),
          timeZone: r.timeZone,
          ...(r.allowedConnectionIds ? { allowedConnectionIds: r.allowedConnectionIds } : {}),
        },
        undefined,
        nextEnabled ? `Enabled "${r.title}".` : `Disabled "${r.title}".`
      );
    });
    add(toggleWrap, el('span', '', r.enabled ? 'On' : 'Off'), toggleInput);
    add(head, copy, toggleWrap);

    const promptText = el('p', 'routine-prompt', r.prompt);

    const statusLine = el('div', 'routine-status-line');
    const dotTone = r.lastRunStatus === 'success' ? 'success' : r.lastRunStatus === 'error' ? 'error' : r.lastRunStatus === 'skipped' ? 'skipped' : '';
    const dot = el('span', `routine-status-dot ${dotTone}`.trim());
    const statusText = r.lastRunStatus
      ? `${r.lastRunStatus.toUpperCase()}${r.lastRunAt ? ` · ${dateLabel(r.lastRunAt)}` : ''}${r.lastRunSummary ? ` · ${r.lastRunSummary}` : ''}`
      : 'Not run yet';
    add(statusLine, dot, el('span', '', statusText));

    // Expandable Last 5 runs history
    const historyEntries: RoutineRunHistoryEntry[] = Array.isArray(r.runHistory) ? r.runHistory : [];
    let historyDetails: HTMLDetailsElement | null = null;
    if (historyEntries.length > 0) {
      historyDetails = el('details', 'routine-history');
      const histSummary = el('summary', 'routine-history-summary');
      add(
        histSummary,
        el('span', '', `Run history (${historyEntries.length})`),
        icon('chevron', 12, 'routine-history-chevron')
      );
      const histList = el('div', 'routine-history-list');
      [...historyEntries].reverse().forEach(entry => {
        const hRow = el('div', 'routine-history-row');
        const hDot = el('span', `routine-status-dot ${entry.status === 'ok' ? 'success' : 'error'}`);
        const hBody = el('div', 'routine-history-copy');
        add(
          hBody,
          el('span', 'routine-history-time', dateLabel(entry.runAt)),
          el('span', 'routine-history-text', entry.summary || (entry.status === 'ok' ? 'Completed' : 'Error'))
        );
        add(hRow, hDot, hBody);
        if (entry.conversationId) {
          const cid = entry.conversationId;
          hRow.append(
            button(
              'Thread',
              () => {
                selectedChat = cid;
                preferNewChat = false;
                navigate('Chat');
              },
              'text-button routine-history-link',
              'Open run thread in Chat',
              true
            )
          );
        }
        histList.append(hRow);
      });
      add(historyDetails, histSummary, histList);
    }

    const foot = el('div', 'routine-row-foot');
    const scopeText =
      r.allowedConnectionIds && r.allowedConnectionIds.length
        ? `Scope: ${r.allowedConnectionIds.map(id => accountName(id)).join(', ')}`
        : 'Scope: All active accounts';
    const actions = el('div', 'routine-actions');
    if (r.conversationId) {
      const threadId = r.conversationId;
      const openThreadBtn = button(
        'Open last thread',
        () => {
          selectedChat = threadId;
          preferNewChat = false;
          navigate('Chat');
        },
        'button secondary compact',
        undefined,
        true
      );
      openThreadBtn.title = `Open last thread for ${r.title}`;
      actions.append(openThreadBtn);
    }
    const runBtn = button(
      'Run now',
      () => {
        perform(
          'routine.runNow',
          { id: r.id },
          value => {
            const val = value as { routine?: ScheduledRoutine; message?: ChatMessage } | undefined;
            const convId = val?.routine?.conversationId || val?.message?.conversationId;
            if (convId) {
              selectedChat = convId;
              preferNewChat = false;
              noticeAction = {
                label: 'Open in Chat',
                run: () => {
                  selectedChat = convId;
                  preferNewChat = false;
                  navigate('Chat');
                },
              };
            }
          },
          `Ran "${r.title}". Review results in Chat.`
        );
      },
      'button secondary compact'
    );
    const editBtn = button('Edit', () => routineDialog(r), 'button secondary compact');
    const deleteBtn = button(
      'Delete',
      () => {
        const d = modal('Delete this scheduled task?');
        const acts = el('div', 'modal-actions');
        add(
          acts,
          button('Cancel', () => d.close(), 'button secondary'),
          button(
            'Delete task',
            () => {
              d.close();
              perform('routine.delete', { id: r.id, version: r.version }, undefined, `Deleted "${r.title}".`);
            },
            'button danger'
          )
        );
        add(
          d,
          el('p', '', r.title),
          el('p', 'muted', 'Scheduled execution for this task will stop immediately. Existing chat messages remain saved.'),
          acts
        );
      },
      'button danger compact'
    );
    add(actions, runBtn, editBtn, deleteBtn);
    add(foot, el('span', 'routine-scope-meta', scopeText), actions);

    add(row, head, promptText, statusLine, historyDetails, foot);
    list.append(row);
  });

  listPanel.append(list);
  host.append(listPanel);
}

function routineDialog(existing?: ScheduledRoutine, prefill?: Partial<ScheduledRoutine>) {
  const s = state!;
  const isEdit = Boolean(existing);
  const seed = existing ?? prefill;
  const d = modal(isEdit ? 'Edit scheduled task' : 'New scheduled task');
  const form = el('form', 'form-stack');

  const title = field('Task title', 'text', seed?.title || '', true, 'e.g. Morning briefing');
  title.input.maxLength = 80;
  const prompt = area(
    'Prompt',
    seed?.prompt || '',
    4,
    'Summarize unread priority emails and upcoming Classroom deadlines'
  );
  prompt.input.required = true;
  prompt.input.maxLength = 1500;

  const freq = select(
    'Schedule frequency',
    [
      { value: 'once', text: 'One-time (specific date & time)' },
      { value: 'hourly', text: 'Hourly (every 1–24 hours)' },
      { value: 'daily', text: 'Daily' },
      { value: 'weekdays', text: 'Weekdays (Mon–Fri)' },
      { value: 'weekly', text: 'Weekly' },
      { value: 'monthly', text: 'Monthly (day 1–31)' },
    ],
    seed?.frequency || 'daily'
  );
  freq.input.setAttribute('aria-label', 'Schedule frequency');

  const todayIso = new Date().toISOString().slice(0, 10);
  const runDateInput = field('Run date', 'date', seed?.runDate || todayIso, false);
  const intervalHoursInput = field(
    'Repeat every (hours)',
    'number',
    String(seed?.intervalHours ?? 1),
    false,
    '1–24'
  );
  intervalHoursInput.input.min = '1';
  intervalHoursInput.input.max = '24';
  intervalHoursInput.input.step = '1';

  const dayOfWeek = select(
    'Day of week',
    WEEKDAY_FULL_NAMES.map((label, idx) => ({ value: String(idx), text: label })),
    String(seed?.dayOfWeek ?? 1)
  );
  const dayOfMonthInput = field(
    'Day of month (1–31)',
    'number',
    String(seed?.dayOfMonth ?? 1),
    false,
    '1–31 (clamps to month end)'
  );
  dayOfMonthInput.input.min = '1';
  dayOfMonthInput.input.max = '31';
  dayOfMonthInput.input.step = '1';

  const timeInput = field('Time', 'time', seed?.timeOfDay || '08:00', true);

  const tzListId = ensureTimezoneDatalist();
  const tzRow = el('div', 'tz-input-row');
  const timeZoneInput = field('Time zone', 'text', seed?.timeZone || s.settings.timeZone || 'UTC', true, 'Asia/Kolkata');
  timeZoneInput.input.setAttribute('list', tzListId);
  const deviceTzBtn = button(
    'Use device timezone',
    () => {
      timeZoneInput.input.value = getDeviceTimeZone();
      inlineError.clear();
    },
    'button secondary compact tz-device-btn',
    'Use device timezone',
    true
  );
  add(tzRow, timeZoneInput.wrap, deviceTzBtn);

  const syncScheduleVisibility = () => {
    const f = freq.input.value as RoutineFrequency;
    runDateInput.wrap.hidden = f !== 'once';
    runDateInput.input.required = f === 'once';
    intervalHoursInput.wrap.hidden = f !== 'hourly';
    intervalHoursInput.input.required = f === 'hourly';
    dayOfWeek.wrap.hidden = f !== 'weekly';
    dayOfMonthInput.wrap.hidden = f !== 'monthly';
    dayOfMonthInput.input.required = f === 'monthly';
    timeInput.wrap.hidden = f === 'hourly';
    timeInput.input.required = f !== 'hourly';
  };
  freq.input.addEventListener('change', syncScheduleVisibility);
  syncScheduleVisibility();

  const schedGrid = el('div', 'routine-form-grid');
  add(schedGrid, freq.wrap, timeInput.wrap);

  const calendarOptIn = toggleCard(
    'Allow Google Calendar updates on writable calendars',
    'Off by default. Gmail stays draft-only · Classroom stays read-only.',
    Boolean(seed?.allowCalendarWrite)
  );

  const enabledToggle = toggleCard(
    'Task enabled',
    'Runs automatically when Automation is enabled in Settings.',
    seed?.enabled ?? true
  );

  const activeAccounts = s.accounts.filter(a => a.status === 'active' && !a.paused);
  const scopeBox = el('fieldset', 'source-options');
  scopeBox.append(el('legend', '', 'Account scope (none selected means all active accounts)'));
  const scopeChecks = activeAccounts.map(a => ({
    id: a.id,
    ...check(`${a.label ? `${a.label} · ` : ''}${a.email}`, Boolean(seed?.allowedConnectionIds?.includes(a.id))),
  }));
  if (scopeChecks.length) {
    scopeChecks.forEach(c => scopeBox.append(c.wrap));
  } else {
    scopeBox.append(el('p', 'xs subtle', 'No active unpaused accounts connected yet.'));
  }

  const inlineError = createModalErrorSlot();
  [
    title.input,
    prompt.input,
    freq.input,
    runDateInput.input,
    intervalHoursInput.input,
    dayOfWeek.input,
    dayOfMonthInput.input,
    timeInput.input,
    timeZoneInput.input,
  ].forEach(ctrl => {
    ctrl.addEventListener('input', () => inlineError.clear());
    ctrl.addEventListener('change', () => inlineError.clear());
  });

  const actions = el('div', 'modal-actions');
  add(
    actions,
    button('Cancel', () => d.close(), 'button secondary'),
    formSubmit(form, 'Save task', () => {
      inlineError.clear();
      const cleanTitle = title.input.value.trim();
      const cleanPrompt = prompt.input.value.trim();
      const chosenFreq = freq.input.value as RoutineFrequency;
      const cleanTime = chosenFreq === 'hourly' ? '00:00' : timeInput.input.value.trim();
      const cleanTz = timeZoneInput.input.value.trim();
      if (!cleanTitle || !cleanPrompt) {
        inlineError.show('Enter both a title and a prompt for this scheduled task.');
        return;
      }
      if (chosenFreq !== 'hourly' && !/^([01]\d|2[0-3]):([0-5]\d)$/.test(cleanTime)) {
        inlineError.show('Enter a valid 24-hour time (HH:MM).');
        return;
      }
      if (chosenFreq === 'once' && !/^\d{4}-\d{2}-\d{2}$/.test(runDateInput.input.value.trim())) {
        inlineError.show('Select a valid run date (YYYY-MM-DD) for a one-time task.');
        return;
      }
      const intervalHrs = Number(intervalHoursInput.input.value);
      if (chosenFreq === 'hourly' && (!Number.isInteger(intervalHrs) || intervalHrs < 1 || intervalHrs > 24)) {
        inlineError.show('Hourly interval must be a whole number between 1 and 24.');
        return;
      }
      const dom = Number(dayOfMonthInput.input.value);
      if (chosenFreq === 'monthly' && (!Number.isInteger(dom) || dom < 1 || dom > 31)) {
        inlineError.show('Day of month must be a whole number between 1 and 31.');
        return;
      }
      try {
        new Intl.DateTimeFormat('en', { timeZone: cleanTz }).format();
      } catch {
        inlineError.show('Enter a valid IANA time zone, such as Asia/Kolkata.');
        return;
      }
      const selectedIds = scopeChecks.filter(c => c.input.checked).map(c => c.id);
      const payload: Record<string, unknown> = {
        ...(existing ? { id: existing.id, version: existing.version } : {}),
        title: cleanTitle,
        prompt: cleanPrompt,
        enabled: enabledToggle.input.checked,
        frequency: chosenFreq,
        timeOfDay: cleanTime,
        ...(chosenFreq === 'once' ? { runDate: runDateInput.input.value.trim() } : {}),
        ...(chosenFreq === 'hourly' ? { intervalHours: intervalHrs } : {}),
        ...(chosenFreq === 'weekly' ? { dayOfWeek: Number(dayOfWeek.input.value) } : {}),
        ...(chosenFreq === 'monthly' ? { dayOfMonth: dom } : {}),
        allowCalendarWrite: calendarOptIn.input.checked,
        timeZone: cleanTz,
        ...(selectedIds.length ? { allowedConnectionIds: selectedIds } : { allowedConnectionIds: [] }),
      };
      perform(
        'routine.save',
        payload,
        () => d.close(),
        isEdit ? `Updated "${cleanTitle}".` : `Created "${cleanTitle}".`,
        true,
        errMsg => inlineError.show(errMsg)
      );
    })
  );

  add(
    form,
    title.wrap,
    prompt.wrap,
    schedGrid,
    runDateInput.wrap,
    intervalHoursInput.wrap,
    dayOfWeek.wrap,
    dayOfMonthInput.wrap,
    tzRow,
    calendarOptIn.wrap,
    enabledToggle.wrap,
    scopeBox,
    el(
      'p',
      'xs subtle',
      'Safety guarantee: Gmail stays draft-only (never sent automatically) and Classroom stays strictly read-only. Calendar writes only occur when explicitly enabled above on writable calendars.'
    ),
    inlineError.box,
    actions
  );
  d.append(form);
  title.input.focus();
}

function openApiKeyVaultDialog(presetProvider?: AiProviderId) {
  const s = state!;
  const ai = getAiStatus(s);
  const catalog = resolveProviderCatalog(ai);
  const metaList = getAiKeyMetaList(s);
  const initialId: AiProviderId = presetProvider || ai?.provider || 'gemini';
  const existingMeta = metaList.find(m => m.provider === initialId);

  const d = modal('Save encrypted API key');
  const form = el('form', 'form-stack');

  const providerSel = select(
    'Provider',
    catalog.map(c => ({ value: c.id, text: c.label })),
    initialId
  );
  providerSel.input.setAttribute('aria-label', 'Vault provider');

  const keysField = el('label', 'field');
  const keysInput = el('input');
  keysInput.type = 'password';
  keysInput.name = 'apiKeys';
  keysInput.autocomplete = 'new-password';
  keysInput.required = true;
  keysInput.placeholder = 'Paste key (comma-separate multiple for failover)';
  keysInput.addEventListener('paste', e => {
    const text = e.clipboardData?.getData('text');
    if (text && /[\r\n]/.test(text)) {
      e.preventDefault();
      const normalized = text
        .split(/[\r\n]+/)
        .map(line => line.trim())
        .filter(Boolean)
        .join(', ');
      const start = keysInput.selectionStart ?? keysInput.value.length;
      const end = keysInput.selectionEnd ?? keysInput.value.length;
      keysInput.value = `${keysInput.value.slice(0, start)}${normalized}${keysInput.value.slice(end)}`;
    }
  });
  add(keysField, el('span', 'field-label', 'API key(s)'), keysInput);

  const keysHint = el(
    'p',
    'xs subtle',
    'Paste 1–5 keys separated by commas or newlines for automatic 429/503 quota failover. Keys are encrypted per account with AES-GCM, cleared on submit, and never displayed again.'
  );

  const baseUrlField = field(
    'Custom HTTPS Base URL',
    'url',
    '',
    false,
    'https://api.example.com/v1'
  );
  baseUrlField.input.name = 'baseUrl';
  const baseUrlNote = el(
    'p',
    'xs subtle',
    'Required for Custom OpenAI-compatible endpoints. HTTPS only; private/loopback/metadata IPs are blocked.'
  );

  const modelField = field(
    'Model override (optional)',
    'text',
    existingMeta?.source === 'user_vault' ? existingMeta.model || '' : '',
    false,
    'Leave blank for provider default'
  );
  modelField.input.name = 'model';

  const tierSel = select(
    'Billing tier',
    [
      { value: 'free', text: 'Free plan' },
      { value: 'byok_payg', text: 'Personal pay-as-you-go' },
    ],
    existingMeta?.source === 'user_vault' ? existingMeta.tier : 'free'
  );
  tierSel.input.setAttribute('aria-label', 'Vault billing tier');

  const confirmWrap = el('label', 'check');
  const confirmInput = el('input');
  confirmInput.type = 'checkbox';
  confirmInput.checked = false;
  const confirmText = el('span', '', '');
  add(confirmWrap, confirmInput, confirmText);

  const syncVaultFormVisibility = () => {
    const isCustom = providerSel.input.value === 'custom';
    baseUrlField.wrap.hidden = !isCustom;
    baseUrlField.input.required = isCustom;
    baseUrlNote.hidden = !isCustom;
    const isPayg = tierSel.input.value === 'byok_payg';
    confirmText.textContent = isPayg
      ? 'I confirm this key uses personal pay-as-you-go billing on my provider account.'
      : 'I confirm this key is on a free plan (zero silent paid fallback).';
  };
  providerSel.input.addEventListener('change', () => {
    const nextMeta = metaList.find(m => m.provider === providerSel.input.value);
    modelField.input.value = nextMeta?.source === 'user_vault' ? nextMeta.model || '' : '';
    if (nextMeta?.source === 'user_vault') tierSel.input.value = nextMeta.tier;
    confirmInput.checked = false;
    syncVaultFormVisibility();
  });
  tierSel.input.addEventListener('change', () => {
    confirmInput.checked = false;
    syncVaultFormVisibility();
  });
  syncVaultFormVisibility();

  const note = el(
    'p',
    'xs vault-dialog-note',
    'Your keys stay inside the server-side encrypted vault scoped strictly to your signed-in account. Saving replaces any previously stored keys for this provider.'
  );

  const inlineError = createModalErrorSlot();
  [keysInput, baseUrlField.input, modelField.input, confirmInput, providerSel.input, tierSel.input].forEach(ctrl => {
    ctrl.addEventListener('input', () => inlineError.clear());
    ctrl.addEventListener('change', () => inlineError.clear());
  });

  const actions = el('div', 'modal-actions');
  add(
    actions,
    button('Cancel', () => {
      keysInput.value = '';
      d.close();
    }, 'button secondary'),
    formSubmit(form, 'Save key securely', () => {
      inlineError.clear();
      const providerId = providerSel.input.value as AiProviderId;
      const parsedKeys = splitApiKeysInput(keysInput.value);

      if (!parsedKeys.length) {
        inlineError.show('Enter at least one valid API key.');
        return;
      }
      if (parsedKeys.length > 5) {
        inlineError.show('Enter at most 5 API keys per provider.');
        return;
      }
      if (parsedKeys.some(k => k.length < 6 || k.length > 512)) {
        inlineError.show('Each API key must be between 6 and 512 characters.');
        return;
      }
      const cleanBaseUrl = baseUrlField.input.value.trim();
      if (providerId === 'custom' && !cleanBaseUrl.startsWith('https://')) {
        inlineError.show('Custom endpoints require an https:// Base URL.');
        return;
      }
      const cleanModel = modelField.input.value.trim();
      if (cleanModel && !MODEL_ID_PATTERN.test(cleanModel)) {
        inlineError.show('Enter a valid model ID or leave it blank.');
        return;
      }
      const chosenTier = tierSel.input.value as AiBillingTier;
      if (!confirmInput.checked) {
        inlineError.show(
          chosenTier === 'byok_payg'
            ? 'Confirm personal pay-as-you-go billing before saving.'
            : 'Confirm free-plan usage before saving.'
        );
        return;
      }
      // Clear secret input strictly right before sending the validated RPC.
      keysInput.value = '';
      const label = getCatalogEntry(providerId, ai).label;
      perform(
        'ai.key.save',
        {
          provider: providerId,
          apiKeys: parsedKeys,
          ...(providerId === 'custom' ? { baseUrl: cleanBaseUrl } : {}),
          ...(cleanModel ? { model: cleanModel } : {}),
          tier: chosenTier,
          freePlanConfirmed: chosenTier === 'free',
          paygConfirmed: chosenTier === 'byok_payg',
        },
        () => d.close(),
        `Saved ${parsedKeys.length} encrypted key${parsedKeys.length === 1 ? '' : 's'} for ${label}.`,
        true,
        errMsg => inlineError.show(errMsg)
      );
    })
  );

  d.addEventListener('close', () => {
    keysInput.value = '';
  });

  add(
    form,
    providerSel.wrap,
    keysField,
    keysHint,
    baseUrlField.wrap,
    baseUrlNote,
    modelField.wrap,
    tierSel.wrap,
    confirmWrap,
    note,
    inlineError.box,
    actions
  );
  d.append(form);
  keysInput.focus();
}

function buildApiKeyVaultPanel(s: UiState): HTMLElement {
  const ai = getAiStatus(s);
  const metaList = getAiKeyMetaList(s);
  const isDemo = s.app.mode === 'demo';
  const vaultEntries = metaList.filter(m => m.source === 'user_vault');
  const serverEntries = metaList.filter(m => m.source === 'server_env');
  const unsetEntries = metaList.filter(m => m.source === 'none');

  const card = el('section', 'panel vault-card');
  card.id = 'api-key-vault-card';

  const head = el('div', 'vault-card-head');
  const headLeft = el('div', 'vault-card-head-left');
  const tile = el('div', 'cat-tile agent-tile');
  tile.append(icon('shield', 18));
  const headCopy = el('div');
  add(
    headCopy,
    el('p', 'eyebrow', 'Encrypted Per-User Vault'),
    el('h2', '', 'Your API Keys (Encrypted Vault)')
  );
  add(headLeft, tile, headCopy);

  const headActions = el('div', 'vault-card-actions');
  const statusBadge = isDemo
    ? badge('DEMO', 'amber')
    : badge(
        vaultEntries.length ? `${vaultEntries.length} saved in vault` : 'No vault keys',
        vaultEntries.length ? 'teal' : ''
      );
  const addKeyBtn = button('Add API key', () => openApiKeyVaultDialog(), 'button primary compact');
  addKeyBtn.disabled = isDemo;
  add(headActions, statusBadge, addKeyBtn);
  add(head, headLeft, headActions);
  card.append(head);

  if (isDemo) {
    const demoNote = el(
      'div',
      'alert warn',
      'Demo mode: encrypted per-user API key storage is available in live deployments only. No keys are accepted or stored here.'
    );
    demoNote.style.marginBottom = '0';
    card.append(demoNote);
  } else {
    const vaultIntro = el('div', 'vault-intro-wrap');
    vaultIntro.append(
      el(
        'p',
        'small muted vault-intro',
        'Paste your own provider keys encrypted privately per account before saving. Keys never appear again in the UI, exports, activity logs, or Google Sheets.'
      )
    );
    const vaultDetails = el('details', 'self-host-details');
    vaultDetails.append(
      el('summary', 'self-host-summary', 'Self-hosting details'),
      el('p', 'self-host-copy', 'Keys are encrypted per account with AES-256-GCM before storage in your database.')
    );
    vaultIntro.append(vaultDetails);
    card.append(vaultIntro);
  }

  const renderGroup = (title: string, entries: AiKeyPoolEntryMeta[]) => {
    if (!entries.length) return;
    const group = el('div', 'vault-group');
    group.append(el('p', 'vault-group-label', title));
    const list = el('div', 'vault-list');

    entries.forEach(entry => {
      const cat = getCatalogEntry(entry.provider, ai);
      const row = el('div', `vault-row ${entry.source === 'user_vault' ? 'in-vault' : ''}`.trim());
      row.dataset.vaultProvider = entry.provider;

      const main = el('div', 'vault-row-main');
      const titleRow = el('div', 'vault-row-title');
      add(titleRow, el('span', 'vault-provider-name', cat.label));
      if (entry.source === 'user_vault') {
        add(titleRow, badge(entry.tier === 'byok_payg' ? 'BYOK pay-as-you-go' : 'Free plan', 'teal'));
        if (entry.provider === 'custom' && entry.baseUrlConfigured) {
          titleRow.append(badge('Custom URL set', 'blue'));
        }
      } else if (entry.source === 'server_env') {
        titleRow.append(badge('Server default', 'blue'));
      }

      const metaText =
        entry.source === 'user_vault'
          ? `Saved in your vault · ${entry.keyCount} ${entry.keyCount === 1 ? 'key' : 'keys'}${entry.model ? ` · ${entry.model}` : ''}`
          : entry.source === 'server_env'
            ? entry.model
              ? `Configured on server · ${entry.model}`
              : 'Configured on server'
            : 'Not configured';
      add(main, titleRow, el('span', 'vault-row-meta', metaText));

      const acts = el('div', 'vault-row-actions');
      const editBtn = button(
        entry.source === 'user_vault' ? 'Update' : entry.source === 'server_env' ? 'Override' : 'Add key',
        () => openApiKeyVaultDialog(entry.provider),
        'button secondary compact',
        `${entry.source === 'user_vault' ? 'Update' : 'Add'} ${cat.label} API key`
      );
      editBtn.disabled = isDemo;
      acts.append(editBtn);

      if (entry.source === 'user_vault') {
        const removeBtn = button(
          'Remove',
          () => {
            const d = modal(`Remove ${cat.label} key?`);
            const modalActs = el('div', 'modal-actions');
            add(
              modalActs,
              button('Cancel', () => d.close(), 'button secondary'),
              button(
                'Remove key',
                () => {
                  d.close();
                  perform('ai.key.remove', { provider: entry.provider }, undefined, `Removed saved ${cat.label} key(s) from your vault.`);
                },
                'button danger'
              )
            );
            add(
              d,
              el(
                'p',
                'muted',
                `OrbitDesk will delete your encrypted ${cat.label} key(s) from your vault. If a server default exists, it will fall back to that.`
              ),
              modalActs
            );
          },
          'button danger compact',
          `Remove ${cat.label} API key`
        );
        removeBtn.disabled = isDemo;
        acts.append(removeBtn);
      }

      add(row, main, acts);
      list.append(row);
    });

    group.append(list);
    groupsWrap.append(group);
  };

  const groupsWrap = el('div', 'vault-groups');
  renderGroup('Saved in your vault', vaultEntries);
  renderGroup('Server default', serverEntries);
  if (unsetEntries.length) {
    const moreDetails = el('details', 'vault-add-details');
    const moreSummary = el('summary', 'vault-add-summary');
    add(
      moreSummary,
      icon('plus', 14),
      el('span', '', `Add provider key (${unsetEntries.length} more)`),
      icon('chevron', 13, 'vault-add-chevron')
    );
    const list = el('div', 'vault-list');
    unsetEntries.forEach(entry => {
      const cat = getCatalogEntry(entry.provider, ai);
      const row = el('div', 'vault-row');
      row.dataset.vaultProvider = entry.provider;
      const main = el('div', 'vault-row-main');
      add(main, el('span', 'vault-provider-name', cat.label), el('span', 'vault-row-meta', 'Not configured'));
      const addBtn = button(
        'Add key',
        () => openApiKeyVaultDialog(entry.provider),
        'button secondary compact',
        `Add ${cat.label} API key`
      );
      addBtn.disabled = isDemo;
      add(row, main, addBtn);
      list.append(row);
    });
    add(moreDetails, moreSummary, list);
    groupsWrap.append(moreDetails);
  }
  card.append(groupsWrap);

  return card;
}

function buildUsageBar(labelText: string, valueText: string, pct: number, barKey: string): HTMLElement {
  const safePct = clampedPct(pct);
  const isWarn = safePct >= 85;
  const row = el('div', isWarn ? 'usage-bar-row is-warn' : 'usage-bar-row');
  row.dataset.meter = barKey;
  const meta = el('div', 'usage-bar-meta');
  add(meta, el('span', 'usage-bar-label', labelText), el('span', 'usage-bar-value', valueText));
  const track = el('div', 'usage-bar-track');
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-label', labelText);
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.setAttribute('aria-valuenow', String(Math.round(safePct)));
  const fill = el('div', isWarn ? 'usage-bar-fill is-warn' : 'usage-bar-fill');
  fill.style.width = `${safePct}%`;
  if (safePct > 0 && safePct < 1) fill.style.minWidth = '3px';
  track.append(fill);
  add(row, meta, track);
  return row;
}

function buildAiUsageCard(s: UiState): HTMLElement {
  const realUsage = getAiUsage(s);
  const isDemoPreview = s.app.mode === 'demo' && !realUsage;
  const usage = realUsage || (isDemoPreview ? getDemoPreviewUsage() : undefined);
  const card = el('section', 'panel ai-usage-card');
  card.id = 'ai-usage-card';

  if (!usage) {
    const head = el('div', 'ai-usage-head');
    const headLeft = el('div', 'ai-usage-head-left');
    const ringWrap = el('div', 'ai-usage-ring-wrap');
    add(ringWrap, createUsageRingSvg(0, 56, 4.5, false), el('span', 'ai-usage-ring-val', '—'));
    const headCopy = el('div', 'ai-usage-head-copy');
    add(
      headCopy,
      el('p', 'eyebrow', 'AI Usage & Spending Caps'),
      el('h2', '', 'Usage & Spending Caps'),
      el('p', 'xs muted', 'No usage telemetry recorded yet. Run the agent to populate token and spend counts.')
    );
    add(headLeft, ringWrap, headCopy);
    add(head, headLeft, badge('Pending', ''));
    add(card, head, el('p', 'xs subtle ai-usage-note', AI_USAGE_HONEST_NOTE));
    return card;
  }

  const dailyPct = clampedPct(usage.dailyRequestPct);
  const monthlyPct = clampedPct(usage.monthlyTokenPct);
  const ctxPct = clampedPct(usage.contextPct);
  const cur: AiCurrency = usage.currency === 'USD' ? 'USD' : 'INR';
  const fx = Number.isFinite(usage.inrPerUsd) && usage.inrPerUsd > 0 ? usage.inrPerUsd : 85;
  const weeklySpendUsd = Number.isFinite(usage.weeklySpendUsd) ? Math.max(0, usage.weeklySpendUsd) : 0;
  const weeklyCapEnabled = Boolean(usage.weeklyCapEnabled);
  const weeklyCapAmount = usage.weeklyCapAmount ?? usage.budget.weeklySpendCapAmount ?? null;
  const weeklyRemainingUsd = usage.weeklyRemainingUsd ?? null;
  const weeklyPct = weeklyCapEnabled ? clampedPct(usage.weeklySpendPct ?? 0) : 0;
  const weeklyCapReached = Boolean(usage.weeklyCapReached);
  const nextMilestoneUsd = Number.isFinite(usage.nextMilestoneUsd) && usage.nextMilestoneUsd > 0 ? usage.nextMilestoneUsd : 1;
  const heroPct = Math.max(dailyPct, monthlyPct, ctxPct, weeklyPct);
  const heroWarn = heroPct >= 85 || weeklyCapReached;
  const dailyRemaining = Math.max(0, usage.dailyRequestLimit - usage.requestsToday);
  const monthlyRemaining = Math.max(0, usage.monthlyTokenLimit - usage.tokensMonth);

  const head = el('div', 'ai-usage-head');
  const headLeft = el('div', 'ai-usage-head-left');
  const ringWrap = el('div', heroWarn ? 'ai-usage-ring-wrap is-warn' : 'ai-usage-ring-wrap');
  ringWrap.dataset.warn = heroWarn ? 'true' : 'false';
  add(ringWrap, createUsageRingSvg(heroPct, 56, 4.5, heroWarn), el('span', 'ai-usage-ring-val', formatPctLabel(heroPct)));

  const headCopy = el('div', 'ai-usage-head-copy');
  add(
    headCopy,
    el('p', 'eyebrow', 'AI Usage & Spending Caps'),
    el('h2', '', 'Usage & Soft Budgets'),
    el(
      'p',
      'xs muted ai-usage-active-meta',
      `${providerLabel(usage.activeProvider)} · ${usage.activeModel} · ${tierLabel(usage.activeTier)} · ${usage.dateKey}`
    )
  );
  add(headLeft, ringWrap, headCopy);

  const headBadges = el('div', 'ai-usage-head-badges');
  if (isDemoPreview) {
    headBadges.append(badge('DEMO', 'amber'));
  }
  add(
    headBadges,
    badge(
      isDemoPreview
        ? 'Sample preview'
        : weeklyCapReached
          ? 'Weekly cap reached'
          : heroWarn
            ? 'Near soft limit'
            : 'Within budget',
      isDemoPreview ? '' : heroWarn ? 'coral' : 'teal'
    ),
    badge(`Month ${usage.monthKey}`, '')
  );
  add(head, headLeft, headBadges);

  // Weekly Paid API Spending Cap section
  const weeklyBox = el('div', `weekly-spend-section ${weeklyCapReached ? 'is-capped' : ''}`.trim());
  weeklyBox.id = 'weekly-spend-section';
  const weeklyHead = el('div', 'weekly-spend-head');
  const weeklyGaugePct = weeklyCapEnabled
    ? weeklyPct
    : clampedPct((weeklySpendUsd / Math.max(1, nextMilestoneUsd)) * 100);
  const weeklyWarn = weeklyCapReached || (weeklyCapEnabled && weeklyPct >= 85);
  const weeklyRingWrap = el('div', weeklyWarn ? 'weekly-ring-wrap is-warn' : 'weekly-ring-wrap');
  add(
    weeklyRingWrap,
    createUsageRingSvg(weeklyGaugePct, 52, 4.2, weeklyWarn),
    el('span', 'weekly-ring-val', weeklyCapEnabled ? formatPctLabel(weeklyPct) : formatSpendAmount(weeklySpendUsd, cur, fx))
  );

  const weeklyCopy = el('div', 'weekly-spend-copy');
  const weeklyTitleRow = el('div', 'weekly-spend-title-row');
  add(
    weeklyTitleRow,
    el('p', 'eyebrow', `Weekly Paid API Spend · ${usage.weekKey || 'This week'}`),
    badge(
      weeklyCapReached
        ? 'Hard stop active'
        : weeklyCapEnabled
          ? 'Hard cap enabled'
          : 'Track spend only',
      weeklyCapReached ? 'coral' : weeklyCapEnabled ? 'teal' : ''
    )
  );
  const spentText = formatSpendAmount(weeklySpendUsd, cur, fx);
  const capText = weeklyCapEnabled && weeklyCapAmount !== null ? formatCapAmount(weeklyCapAmount, cur) : 'No cap';
  const remainingText =
    weeklyCapEnabled && weeklyRemainingUsd !== null
      ? formatSpendAmount(weeklyRemainingUsd, cur, fx)
      : 'Uncapped';

  const weeklyStats = el('div', 'weekly-spend-stats');
  const mkWStat = (lbl: string, val: string, warnTone = false) => {
    const cell = el('div', 'weekly-stat');
    add(
      cell,
      el('span', 'usage-stat-label', lbl),
      el('span', warnTone ? 'weekly-stat-val is-warn' : 'weekly-stat-val', val)
    );
    return cell;
  };
  add(
    weeklyStats,
    mkWStat('Spent this week', spentText, weeklyWarn),
    mkWStat(weeklyCapEnabled ? 'Weekly cap' : 'Mode', capText),
    mkWStat(weeklyCapEnabled ? 'Remaining' : 'Next milestone', weeklyCapEnabled ? remainingText : formatMilestoneText(nextMilestoneUsd, cur, fx), weeklyCapReached)
  );
  add(weeklyCopy, weeklyTitleRow, weeklyStats);
  add(weeklyHead, weeklyRingWrap, weeklyCopy);

  const weeklyBarLabel = weeklyCapEnabled ? 'Weekly paid spending cap' : 'Progress to next milestone alert';
  const weeklyBarValue = weeklyCapEnabled && weeklyCapAmount !== null
    ? `${spentText} / ${capText} · ${remainingText} remaining`
    : `${spentText} spent · Next alert at ${formatMilestoneText(nextMilestoneUsd, cur, fx)}`;
  const weeklyBar = buildUsageBar(weeklyBarLabel, weeklyBarValue, weeklyGaugePct, 'weekly-spend');

  const weeklyMeta = el('div', 'weekly-spend-meta');
  const milestoneInfo = el(
    'p',
    'xs muted weekly-milestone-line',
    `Next milestone alert: ${formatMilestoneText(nextMilestoneUsd, cur, fx)} · Ladder: $1 → $2 → $5 → $10 → $20 → $50 → $100 → +$100`
  );
  const resetRow = el('div', 'weekly-reset-row');
  const resetLabel = el('span', 'xs subtle', usage.weekResetLabel || 'Auto-resets Monday 00:00');
  const resetWeekBtn = button(
    'Mark week cleared · Reset to $0',
    () => perform('ai.usage.week.reset', {}, undefined, 'Weekly paid spend counter reset to $0.'),
    'button secondary compact',
    'Mark week cleared and reset weekly spend to zero'
  );
  resetWeekBtn.dataset.testid = 'reset-weekly-spend-btn';
  resetWeekBtn.disabled = s.app.mode === 'demo';
  add(resetRow, resetLabel, resetWeekBtn);
  add(weeklyMeta, milestoneInfo, resetRow);
  add(weeklyBox, weeklyHead, weeklyBar, weeklyMeta);

  const meters = el('div', 'ai-usage-meters');
  add(
    meters,
    buildUsageBar(
      'Daily requests',
      `${formatCount(usage.requestsToday)} / ${formatCount(usage.dailyRequestLimit)} · ${formatCount(dailyRemaining)} remaining`,
      dailyPct,
      'daily-requests'
    ),
    buildUsageBar(
      'Monthly tokens',
      `${formatCount(usage.tokensMonth)} / ${formatCount(usage.monthlyTokenLimit)} · ${formatCount(monthlyRemaining)} remaining`,
      monthlyPct,
      'monthly-tokens'
    ),
    buildUsageBar(
      'Last turn context',
      `${formatCount(usage.lastPromptTokens)} + ${formatCount(usage.lastCompletionTokens)} / ${formatCount(usage.contextWindowLimit)} tok (${formatPctLabel(ctxPct)})`,
      ctxPct,
      'context'
    )
  );

  // Per-provider/model breakdown
  const breakdown = el('div', 'ai-usage-breakdown');
  breakdown.append(el('p', 'eyebrow', 'Breakdown by provider & model'));
  const rows = Array.isArray(usage.providers) ? usage.providers : [];
  if (!rows.length) {
    breakdown.append(el('p', 'xs muted', `No provider requests recorded yet for ${usage.monthKey}.`));
  } else {
    const list = el('div', 'usage-breakdown-list');
    rows.forEach(r => {
      const hasRateErrors = r.errors429Today > 0 || r.errors503Today > 0;
      const item = el('div', 'usage-breakdown-row');
      const top = el('div', 'usage-breakdown-top');
      const titleGroup = el('div', 'usage-breakdown-title');
      add(
        titleGroup,
        el('span', 'usage-provider-name', `${providerLabel(r.provider)} · ${r.model}`),
        badge(tierLabel(r.tier), '')
      );
      if (hasRateErrors) {
        titleGroup.append(badge(`429: ${formatCount(r.errors429Today)} · 503: ${formatCount(r.errors503Today)}`, 'coral'));
      }
      add(top, titleGroup);

      const stats = el('div', 'usage-provider-stats');
      const mkStat = (labelText: string, valText: string) => {
        const cell = el('div', 'usage-stat');
        add(cell, el('span', 'usage-stat-label', labelText), el('span', 'usage-stat-value', valText));
        return cell;
      };
      add(
        stats,
        mkStat('Today', `${formatCount(r.requestsToday)} req · ${formatTokensCompact(r.tokensToday)} tok`),
        mkStat('Month', `${formatCount(r.requestsMonth)} req · ${formatTokensCompact(r.tokensMonth)} tok`),
        mkStat(
          'Tokens (month)',
          `${formatCount(r.promptTokensMonth)} in · ${formatCount(r.completionTokensMonth)} out · ${formatCount(r.thoughtsTokensMonth)} thought`
        ),
        mkStat('Errors today', `429: ${formatCount(r.errors429Today)} · 503: ${formatCount(r.errors503Today)}`)
      );
      add(item, top, stats);
      list.append(item);
    });
    breakdown.append(list);
  }

  // Editable Weekly Spending Cap & Soft Budget form wired to RPC ai.usage.budget.save
  const budgetSection = el('div', 'ai-usage-budget');
  budgetSection.append(el('p', 'eyebrow', 'Weekly Spending Cap & Soft Budget Limits'));
  const budgetForm = el('form', 'form-stack');
  budgetForm.noValidate = true;

  const currencySel = select(
    'Spending currency',
    [
      { value: 'INR', text: 'INR (₹ · min ₹100)' },
      { value: 'USD', text: 'USD ($ · min $1)' },
    ],
    cur
  );
  currencySel.input.name = 'currency';
  currencySel.input.setAttribute('aria-label', 'Spending currency');

  const fxInput = field('FX rate (₹ per $1 USD)', 'number', String(fx), false, '85');
  fxInput.input.min = '10';
  fxInput.input.max = '500';
  fxInput.input.step = '0.5';
  fxInput.input.name = 'inrPerUsd';

  const capEnabledToggle = toggleCard(
    'Enable weekly spending cap (hard stop at 100%)',
    'When off, OrbitDesk tracks paid spend and milestone alerts only (no cap). Free-tier runs are never blocked.',
    weeklyCapEnabled
  );
  capEnabledToggle.input.name = 'weeklySpendCapEnabled';

  const capAmountInput = field(
    'Weekly spending cap',
    'number',
    weeklyCapAmount !== null && weeklyCapAmount !== undefined ? String(weeklyCapAmount) : '',
    false,
    cur === 'INR' ? 'e.g. 200 (min ₹100)' : 'e.g. 5 (min $1)'
  );
  capAmountInput.input.name = 'weeklySpendCapAmount';
  capAmountInput.input.step = 'any';

  const syncSpendInputs = () => {
    const chosenCur = currencySel.input.value as AiCurrency;
    capAmountInput.input.placeholder = chosenCur === 'INR' ? 'e.g. 200 (min ₹100)' : 'e.g. 5 (min $1)';
    capAmountInput.input.min = chosenCur === 'INR' ? '100' : '1';
    fxInput.wrap.hidden = chosenCur !== 'INR';
    capAmountInput.wrap.hidden = !capEnabledToggle.input.checked;
  };
  currencySel.input.addEventListener('change', syncSpendInputs);
  capEnabledToggle.input.addEventListener('change', syncSpendInputs);
  syncSpendInputs();

  const spendGrid = el('div', 'ai-usage-spend-grid');
  add(spendGrid, currencySel.wrap, fxInput.wrap, capAmountInput.wrap);

  const budgetGrid = el('div', 'ai-usage-budget-grid');

  const dailyInput = field('Daily request limit', 'number', String(usage.budget.dailyRequestLimit), true);
  dailyInput.input.min = '1';
  dailyInput.input.max = '100000';
  dailyInput.input.step = '1';
  dailyInput.input.name = 'dailyRequestLimit';

  const monthlyInput = field('Monthly token limit', 'number', String(usage.budget.monthlyTokenLimit), true);
  monthlyInput.input.min = '1000';
  monthlyInput.input.max = '1000000000';
  monthlyInput.input.step = '1000';
  monthlyInput.input.name = 'monthlyTokenLimit';

  const contextInput = field(
    'Context window override (optional)',
    'number',
    usage.budget.contextWindowOverride ? String(usage.budget.contextWindowOverride) : '',
    false,
    `Auto (${formatCount(usage.contextWindowLimit)})`
  );
  contextInput.input.min = '1000';
  contextInput.input.max = '10000000';
  contextInput.input.step = '1000';
  contextInput.input.name = 'contextWindowOverride';

  add(budgetGrid, dailyInput.wrap, monthlyInput.wrap, contextInput.wrap);

  const budgetError = createModalErrorSlot();
  const budgetStatus = el('p', 'xs usage-budget-status');
  budgetStatus.setAttribute('role', 'status');
  budgetStatus.hidden = true;

  [
    currencySel.input,
    fxInput.input,
    capEnabledToggle.input,
    capAmountInput.input,
    dailyInput.input,
    monthlyInput.input,
    contextInput.input,
  ].forEach(ctrl => {
    ctrl.addEventListener('input', () => {
      budgetError.clear();
      budgetStatus.hidden = true;
    });
    ctrl.addEventListener('change', () => {
      budgetError.clear();
      budgetStatus.hidden = true;
    });
  });

  const parseIntInRange = (raw: string, min: number, max: number): number | null => {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
  };

  const budgetActions = el('div', 'form-actions');
  const saveBudgetBtn = formSubmit(
    budgetForm,
    'Save budget',
    () => {
      budgetError.clear();
      budgetStatus.hidden = true;

      const dailyVal = parseIntInRange(dailyInput.input.value, 1, 100_000);
      if (dailyVal === null) {
        budgetError.show('Enter a whole number of 1 or more (up to 100,000) for Daily request limit.');
        return;
      }
      const monthlyVal = parseIntInRange(monthlyInput.input.value, 1_000, 1_000_000_000);
      if (monthlyVal === null) {
        budgetError.show('Monthly token limit must be a whole number between 1,000 and 1,000,000,000.');
        return;
      }
      const overrideRaw = contextInput.input.value.trim();
      let overrideVal: number | null = null;
      if (overrideRaw !== '') {
        const parsedOverride = parseIntInRange(overrideRaw, 1_000, 10_000_000);
        if (parsedOverride === null) {
          budgetError.show('Context window override must be between 1,000 and 10,000,000 or left blank.');
          return;
        }
        overrideVal = parsedOverride;
      }

      const chosenCurrency = (currencySel.input.value === 'USD' ? 'USD' : 'INR') as AiCurrency;
      const fxParsed = Number(fxInput.input.value.trim() || String(fx));
      if (!Number.isFinite(fxParsed) || fxParsed < 10 || fxParsed > 500) {
        budgetError.show('FX rate must be between 10 and 500 ₹ per $1 USD.');
        return;
      }

      const capEnabled = capEnabledToggle.input.checked;
      let capVal: number | undefined;
      if (capEnabled) {
        const rawCap = capAmountInput.input.value.trim();
        const parsedCap = Number(rawCap);
        if (!rawCap || !Number.isFinite(parsedCap) || parsedCap <= 0) {
          budgetError.show(
            chosenCurrency === 'INR'
              ? 'Enter a positive weekly spending cap (minimum ₹100).'
              : 'Enter a positive weekly spending cap (minimum $1).'
          );
          return;
        }
        if (chosenCurrency === 'INR' && parsedCap < 100) {
          budgetError.show('Minimum weekly spending cap is ₹100 for INR.');
          return;
        }
        if (chosenCurrency === 'USD' && parsedCap < 1) {
          budgetError.show('Minimum weekly spending cap is $1 for USD.');
          return;
        }
        if (parsedCap > 10_000_000) {
          budgetError.show('Weekly spending cap cannot exceed 10,000,000.');
          return;
        }
        capVal = parsedCap;
      }

      const budgetPayload: Record<string, unknown> = {
        dailyRequestLimit: dailyVal,
        monthlyTokenLimit: monthlyVal,
        contextWindowOverride: overrideVal,
        currency: chosenCurrency,
        inrPerUsd: fxParsed,
        weeklySpendCapEnabled: capEnabled,
        ...(capEnabled && capVal !== undefined ? { weeklySpendCapAmount: capVal } : {}),
      };

      perform(
        'ai.usage.budget.save',
        budgetPayload,
        () => {
          budgetStatus.textContent = 'Budget limits saved.';
          budgetStatus.hidden = false;
        },
        'Soft AI usage budget saved.',
        true,
        errMsg => budgetError.show(errMsg)
      );
    },
    'button primary'
  );
  saveBudgetBtn.disabled = s.app.mode === 'demo';
  budgetActions.append(saveBudgetBtn);

  add(budgetForm, capEnabledToggle.wrap, spendGrid, budgetGrid, budgetError.box, budgetStatus, budgetActions);
  budgetSection.append(budgetForm);

  const noteText = usage.note && usage.note.trim() ? usage.note.trim() : AI_USAGE_HONEST_NOTE;
  const noteEl = el('p', 'xs subtle ai-usage-note', noteText);

  add(card, head, weeklyBox, meters, breakdown, budgetSection, noteEl);
  return card;
}

function settings(host: HTMLElement) {
  const s = state!;
  const ai = getAiStatus(s);
  const aiCfg = getAiSettings(s);
  const nativeBridge = getNativeBridge();

  if (focusAiUsage) {
    settingsTab = 'usage';
  } else if (focusAiSettings) {
    settingsTab = 'ai';
  }

  // Horizontal Quiet Studio Sub-Tabs
  const tabBar = el('div', 'settings-subtabs');
  tabBar.dataset.testid = 'settings-tabs';
  tabBar.setAttribute('role', 'tablist');
  tabBar.setAttribute('aria-label', 'Settings sections');
  const tabDefs: { id: SettingsTab; label: string }[] = [
    { id: 'ai', label: 'AI & Keys' },
    { id: 'usage', label: 'Usage & Caps' },
    { id: 'workspace', label: 'Workspace' },
    { id: 'session', label: 'Session' },
  ];
  tabDefs.forEach((t, idx) => {
    const isActive = settingsTab === t.id;
    const tBtn = button(
      t.label,
      () => {
        settingsTab = t.id;
        render();
      },
      `settings-subtab ${isActive ? 'active' : ''}`,
      t.label,
      true
    );
    tBtn.id = `settings-tab-${t.id}`;
    tBtn.dataset.focusKey = `settings-tab-${t.id}`;
    tBtn.setAttribute('role', 'tab');
    tBtn.setAttribute('aria-selected', String(isActive));
    tBtn.setAttribute('aria-controls', `settings-panel-${t.id}`);
    tBtn.tabIndex = isActive ? 0 : -1;
    tBtn.dataset.settingsTab = t.id;
    tBtn.addEventListener('keydown', e => {
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabDefs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabDefs.length) % tabDefs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabDefs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        const nextTab = tabDefs[nextIdx].id;
        settingsTab = nextTab;
        render();
        queueMicrotask(() => {
          document.getElementById(`settings-tab-${nextTab}`)?.focus();
        });
      }
    });
    tabBar.append(tBtn);
  });
  host.append(tabBar);

  const tabPanel = el('div', 'settings-tabpanel');
  tabPanel.id = `settings-panel-${settingsTab}`;
  tabPanel.setAttribute('role', 'tabpanel');
  tabPanel.setAttribute('aria-labelledby', `settings-tab-${settingsTab}`);
  host.append(tabPanel);
  const panelHost = tabPanel;

  // Build AI draft state (persisted across sub-tab switches)
  const catalog = resolveProviderCatalog(ai);
  const defaultProvider: AiProviderId = aiCfg.aiProvider || ai?.provider || 'gemini';
  const defaultEntry = getCatalogEntry(defaultProvider, ai);
  const defaultPresets = availableModelsFor(defaultProvider, ai);
  const defaultModel = aiCfg.aiModel || ai?.model || defaultPresets[0] || defaultEntry.defaultModel;
  const defaultIsCustom = defaultPresets.length === 0 || !defaultPresets.includes(defaultModel);
  const draft: SettingsAiDraft = settingsAiDraft ?? {
    provider: defaultProvider,
    model: defaultIsCustom ? '__custom__' : defaultModel,
    customModel: defaultIsCustom ? defaultModel : '',
    tier: aiCfg.aiBillingTier || ai?.tier || 'free',
    enabled: s.settings.aiEnabled,
    consent: s.settings.aiConsent,
    autoExtract: Boolean(aiCfg.aiAutoExtract),
  };

  if (settingsTab === 'ai') {
    const vaultCard = buildApiKeyVaultPanel(s);

    const consent = check('I consent to sending selected content to my configured AI provider for processing', draft.consent);
    const aiToggle = toggleCard(
      'Enable AI Agent',
      isAiLiveConfigured(s)
        ? 'An API key is configured securely server-side. Any free or paid provider key works; zero silent fallback.'
        : 'Requires explicit consent and your own verified AI key in your encrypted vault or server settings.',
      draft.enabled
    );
    const providerSel = select(
      'AI provider',
      catalog.map(entry => ({ value: entry.id, text: entry.label })),
      draft.provider
    );
    providerSel.input.setAttribute('aria-label', 'AI provider');
    const currentPresets = availableModelsFor(draft.provider, ai);
    const modelSel = select(
      'AI model',
      [
        ...currentPresets.map(m => ({ value: m, text: m })),
        { value: '__custom__', text: 'Custom model…' },
      ],
      draft.model
    );
    modelSel.input.setAttribute('aria-label', 'AI model');
    const customModel = field(
      'Custom model ID',
      'text',
      draft.customModel,
      false,
      'e.g. meta-llama/llama-3.3-70b-instruct:free'
    );
    customModel.wrap.hidden = draft.model !== '__custom__';

    const propsList = el('div', 'script-props-list');
    const propsSubtitle = el('p', 'xs muted');
    const customUrlNotice = el('div', 'alert warn custom-url-note');

    const renderPropsForSelection = (providerId: AiProviderId, tier: AiBillingTier) => {
      const entry = getCatalogEntry(providerId, ai);
      propsSubtitle.textContent = `For self-hosted deployments, you can also configure ${entry.label} keys in Cloudflare Worker Secrets or Apps Script Properties alongside the encrypted vault above. Keys are never stored in browser storage, Sheets, or exports.`;
      const showCustomNote = entry.id === 'custom' || Boolean(entry.requiresBaseUrl);
      customUrlNotice.hidden = !showCustomNote;
      if (showCustomNote) {
        const configuredText = ai?.customBaseUrlConfigured ? ' (currently configured server-side)' : '';
        customUrlNotice.textContent = `Custom OpenAI-compatible endpoints require server-side AI_BASE_URL (HTTPS only, SSRF-guarded against private/loopback/metadata IPs)${configuredText}.`;
      }
      propsList.replaceChildren();
      buildPropertySpecsFor(entry, tier).forEach(spec => {
        const row = el('div', 'script-prop-row');
        const info = el('div', 'script-prop-info');
        add(info, el('code', 'script-prop-name', spec.display), el('span', 'xs subtle', spec.description));
        const copyBtn = button('', () => {
          const done = () => {
            copyBtn.textContent = 'Copied';
            setTimeout(() => {
              copyBtn.replaceChildren(icon('copy', 12), el('span', '', 'Copy'));
            }, 1600);
          };
          copyTextSafe(spec.name, done, `Copy ${spec.name} manually.`);
        }, 'prop-copy-btn', `Copy ${spec.name}`);
        add(copyBtn, icon('copy', 12), el('span', '', 'Copy'));
        add(row, info, copyBtn);
        propsList.append(row);
      });
    };

    const syncDraft = () => {
      settingsAiDraft = {
        provider: providerSel.input.value as AiProviderId,
        model: modelSel.input.value,
        customModel: customModel.input.value,
        tier: tierSel.input.value as AiBillingTier,
        enabled: aiToggle.input.checked,
        consent: consent.input.checked,
        autoExtract: autoExtract.input.checked,
      };
    };

    const syncModelOptions = (provider: AiProviderId, preferred?: string) => {
      const models = availableModelsFor(provider, ai);
      modelSel.input.replaceChildren();
      models.forEach(m => {
        const opt = el('option', '', m);
        opt.value = m;
        modelSel.input.append(opt);
      });
      const customOpt = el('option', '', 'Custom model…');
      customOpt.value = '__custom__';
      modelSel.input.append(customOpt);
      if (models.length === 0) {
        modelSel.input.value = '__custom__';
        customModel.wrap.hidden = false;
        customModel.input.value = preferred ?? '';
      } else {
        const chosen = preferred && models.includes(preferred) ? preferred : models[0];
        modelSel.input.value = chosen;
        customModel.wrap.hidden = true;
        customModel.input.value = '';
      }
    };

    const tierSel = select(
      'Billing tier',
      [
        { value: 'free', text: 'Free tier (confirmed)' },
        { value: 'byok_payg', text: 'Personal BYOK pay-as-you-go' },
      ],
      draft.tier
    );
    tierSel.input.setAttribute('aria-label', 'Billing tier');

    const autoExtract = toggleCard(
      'Auto-extract tasks & deadlines on sync',
      'Optional & off by default. Reads Gmail and read-only Classroom only; calendar writes strictly require writable destinations.',
      draft.autoExtract
    );

    providerSel.input.addEventListener('change', () => {
      const pid = providerSel.input.value as AiProviderId;
      syncModelOptions(pid);
      renderPropsForSelection(pid, tierSel.input.value as AiBillingTier);
      syncDraft();
    });
    modelSel.input.addEventListener('change', () => {
      const useCustom = modelSel.input.value === '__custom__';
      customModel.wrap.hidden = !useCustom;
      if (useCustom) customModel.input.focus();
      syncDraft();
    });
    customModel.input.addEventListener('input', syncDraft);
    tierSel.input.addEventListener('change', () => {
      renderPropsForSelection(providerSel.input.value as AiProviderId, tierSel.input.value as AiBillingTier);
      syncDraft();
    });
    aiToggle.input.addEventListener('change', syncDraft);
    consent.input.addEventListener('change', syncDraft);
    autoExtract.input.addEventListener('change', syncDraft);

    const saveAiOnly = () => {
      if (aiToggle.input.checked && !consent.input.checked) {
        showError('Give explicit data-processing consent before enabling AI.');
        return;
      }
      const chosenModel = modelSel.input.value === '__custom__' ? customModel.input.value.trim() : modelSel.input.value;
      if (aiToggle.input.checked && !MODEL_ID_PATTERN.test(chosenModel)) {
        showError('Enter a valid model ID (letters, numbers, hyphens, underscores, slashes, dots, or colons).');
        return;
      }
      if (!aiToggle.input.checked && chosenModel && !MODEL_ID_PATTERN.test(chosenModel)) {
        showError('Enter a valid model ID or leave it blank while AI is disabled.');
        return;
      }
      const next: SettingsWithAi = {
        ...s.settings,
        aiEnabled: aiToggle.input.checked,
        aiConsent: consent.input.checked,
        aiProvider: providerSel.input.value as AiProviderId,
        ...(chosenModel ? { aiModel: chosenModel } : {}),
        aiBillingTier: tierSel.input.value as AiBillingTier,
        aiAutoExtract: autoExtract.input.checked,
      };
      settingsAiDraft = null;
      perform('settings.save', { settings: next }, undefined, 'Settings saved.');
    };

    const aiCard = el('section', 'panel ai-provider-card');
    aiCard.id = 'ai-provider-card';
    const aiHead = el('div', 'ai-card-head');
    const aiHeadLeft = el('div', 'ai-card-head-left');
    const aiTile = el('div', 'cat-tile agent-tile');
    aiTile.append(icon('key', 18));
    const aiHeadCopy = el('div');
    add(
      aiHeadCopy,
      el('p', 'eyebrow purple', 'Universal Multi-Provider BYOK'),
      el('h2', '', 'AI Agent Configuration')
    );
    add(aiHeadLeft, aiTile, aiHeadCopy);
    const statusInfo = agentStatusSummary(s);
    const aiBadge = badge(
      s.app.mode === 'demo' ? 'Demo simulation' : isAiLiveConfigured(s) ? 'Configured' : 'Setup required',
      statusInfo.tone
    );
    add(aiHead, aiHeadLeft, aiBadge);
    aiCard.append(aiHead);

    const configuredSet = new Set<AiProviderId>(ai?.configuredProviders ?? []);
    (ai?.providers ?? []).forEach(pv => {
      if (pv.configured) configuredSet.add(pv.id);
    });
    if (configuredSet.size === 0 && s.app.aiConfigured) {
      configuredSet.add(ai?.provider ?? draft.provider);
    }
    const configuredEntries = catalog.filter(entry => configuredSet.has(entry.id));
    const unconfiguredEntries = catalog.filter(entry => !configuredSet.has(entry.id));

    const providerChips = el('div', 'provider-status-row');
    providerChips.setAttribute('aria-label', 'Provider key status');
    if (configuredEntries.length > 0) {
      configuredEntries.forEach(entry => {
        const chip = badge(`${entry.shortLabel}: Configured`, 'teal');
        chip.classList.add('provider-status-chip');
        chip.dataset.provider = entry.id;
        providerChips.append(chip);
      });
    } else {
      providerChips.append(badge('No provider configured yet', 'amber'));
    }
    if (unconfiguredEntries.length > 0) {
      if (showAllProviderPills) {
        unconfiguredEntries.forEach(entry => {
          const chip = badge(`${entry.shortLabel}: Not configured`, '');
          chip.classList.add('provider-status-chip');
          chip.dataset.provider = entry.id;
          providerChips.append(chip);
        });
      }
      const toggleSummaryBtn = button(
        showAllProviderPills
          ? 'Hide other providers'
          : `+ ${unconfiguredEntries.length} other provider${unconfiguredEntries.length === 1 ? '' : 's'}`,
        () => {
          showAllProviderPills = !showAllProviderPills;
          render();
        },
        'provider-pills-summary',
        showAllProviderPills ? 'Hide unconfigured providers' : `Show ${unconfiguredEntries.length} other supported providers`,
        true
      );
      toggleSummaryBtn.setAttribute('aria-expanded', String(showAllProviderPills));
      providerChips.append(toggleSummaryBtn);
    }
    const roadmapPill = el('span', 'roadmap-pill', 'Managed Pay-As-You-Go (Coming soon)');
    roadmapPill.setAttribute('aria-disabled', 'true');
    providerChips.append(roadmapPill);
    aiCard.append(providerChips);

    const aiForm = el('form', 'form-stack');
    const aiGrid = el('div', 'ai-fields-grid');
    add(aiGrid, providerSel.wrap, modelSel.wrap);

    const billingNote = el(
      'p',
      'xs subtle ai-billing-note',
      'Any legit free or paid personal API key works — bring Gemini, OpenAI, Claude, Groq, OpenRouter, DeepSeek, Mistral, xAI, Together, Fireworks, or any HTTPS OpenAI-compatible endpoint. Zero silent paid fallback and zero checkout charges.'
    );

    // Self-hosted secret setup collapsed cleanly inside <details>
    const propsDetails = el('details', 'script-props-details');
    const propsSummary = el('summary', 'script-props-summary');
    add(
      propsSummary,
      el('span', '', 'Advanced: Self-hosted server environment keys'),
      icon('chevron', 13, 'script-props-chevron')
    );
    const propsBox = el('div', 'script-props-box');
    renderPropsForSelection(draft.provider, draft.tier);
    add(propsBox, propsSubtitle, customUrlNotice, propsList);
    add(propsDetails, propsSummary, propsBox);

    add(
      aiForm,
      aiToggle.wrap,
      consent.wrap,
      aiGrid,
      customModel.wrap,
      tierSel.wrap,
      billingNote,
      autoExtract.wrap,
      propsDetails,
      formSubmit(aiForm, 'Save AI settings', saveAiOnly, 'button primary')
    );
    aiCard.append(aiForm);

    panelHost.append(vaultCard, aiCard);
    if (focusAiSettings) {
      focusAiSettings = false;
      queueMicrotask(() => {
        aiCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
    return;
  }

  if (settingsTab === 'usage') {
    const usageCard = buildAiUsageCard(s);
    panelHost.append(usageCard);
    if (focusAiUsage) {
      focusAiUsage = false;
      queueMicrotask(() => {
        usageCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
    return;
  }

  if (settingsTab === 'session') {
    const sessionCard = el('section', 'panel session-card');
    sessionCard.id = 'settings-session-card';
    const initial = s.app.owner[0]?.toUpperCase() || 'O';
    const sessionHead = el('div', 'session-head');
    const ownerRow = el('div', 'sidebar-owner-row');
    const ownerMeta = el('div', 'owner-meta');
    add(
      ownerMeta,
      el('p', 'eyebrow', 'Signed-in Session'),
      el('h2', 'session-owner', s.app.owner),
      el('span', 'xs subtle', s.app.mode === 'demo' ? 'Demo mode · sample data only' : 'Authenticated private workspace · 30-day rolling session')
    );
    add(ownerRow, el('div', 'owner-avatar session-avatar', initial), ownerMeta);
    add(sessionHead, ownerRow, badge(s.app.mode === 'demo' ? 'Demo' : 'Active', s.app.mode === 'demo' ? 'amber' : 'teal'));

    const hostRow = el('div', 'session-host-row');
    add(
      hostRow,
      el('span', 'xs subtle', 'Connected server'),
      el('code', 'session-host-code', getConnectedServerHost())
    );

    const sessionActions = el('div', 'form-actions session-actions');
    if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
      const switchBtn = button(
        '',
        () => openSwitchServerDialog(),
        'button secondary',
        'Switch server',
        true
      );
      add(switchBtn, icon('server', 14), el('span', '', 'Switch server'));
      sessionActions.append(switchBtn);
    }
    const signOutBtn = button(
      '',
      () => {
        void signOutWorkspace();
      },
      'button danger',
      'Sign out',
      true
    );
    add(signOutBtn, icon('logout', 14), el('span', '', 'Sign out'));
    sessionActions.append(signOutBtn);

    const privacyNote = el(
      'p',
      'xs subtle',
      'Signing out clears your session token and cookies on this device. Your encrypted keys, tasks, and scheduled tasks remain safely stored on your server.'
    );
    add(sessionCard, sessionHead, hostRow, sessionActions, privacyNote);
    panelHost.append(sessionCard);
    return;
  }

  // settingsTab === 'workspace'
  const grid = el('div', 'columns');
  const p = panel('Preferences & safety', 'These settings follow your saved workspace.');
  const f = el('form', 'form-stack');
  const tzListId = ensureTimezoneDatalist();
  const tzRow = el('div', 'tz-input-row');
  const zone = field('Display time zone', 'text', s.settings.timeZone, true);
  zone.input.setAttribute('list', tzListId);
  const deviceTzBtn = button(
    'Use device timezone',
    () => {
      zone.input.value = getDeviceTimeZone();
    },
    'button secondary compact tz-device-btn',
    'Use device timezone',
    true
  );
  add(tzRow, zone.wrap, deviceTzBtn);

  const retention = field('Retention in days', 'number', String(s.settings.retentionDays), true);
  retention.input.min = '1';
  retention.input.max = '3650';
  const remindersCal = select(
    'Dedicated reminders calendar',
    [
      { value: '', text: 'None · reminders off' },
      ...s.calendars.filter(c => c.writable).map(c => ({ value: `${c.connectionId}|${c.id}`, text: `${c.summary} · ${accountName(c.connectionId)}` })),
    ],
    s.settings.remindersCalendar ? `${s.settings.remindersCalendar.connectionId}|${s.settings.remindersCalendar.calendarId}` : ''
  );
  const automation = toggleCard(
    'Enable calendar & task automation',
    'Scheduled background sync, scheduled tasks, and managed reconciliation. Off by default.',
    s.settings.automationEnabled
  );
  const strictQuarantine = toggleCard(
    'Strict quarantine reader (Dual-LLM)',
    'Summarizes untrusted emails and Classroom text with a tool-free reader before the assistant plans actions. Off by default.',
    Boolean((s.settings as SettingsWithAi).strictQuarantineReader)
  );
  strictQuarantine.input.dataset.testid = 'strict-quarantine-toggle';

  const saveWorkspaceSettings = () => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone.input.value }).format();
    } catch {
      showError('Enter a valid IANA time zone, such as Asia/Kolkata.');
      return;
    }
    const aiDraft = settingsAiDraft;
    const chosenModel = aiDraft
      ? aiDraft.model === '__custom__'
        ? aiDraft.customModel.trim()
        : aiDraft.model
      : aiCfg.aiModel;
    if (aiDraft && aiDraft.enabled && !aiDraft.consent) {
      showError('Give explicit data-processing consent before enabling AI.');
      return;
    }
    if (aiDraft && aiDraft.enabled && !MODEL_ID_PATTERN.test(chosenModel || '')) {
      showError('Enter a valid model ID (letters, numbers, hyphens, underscores, slashes, dots, or colons).');
      return;
    }
    const [remConn, remCal] = remindersCal.input.value.split('|');
    const next: SettingsWithAi = {
      ...s.settings,
      timeZone: zone.input.value,
      retentionDays: Number(retention.input.value),
      automationEnabled: automation.input.checked,
      strictQuarantineReader: strictQuarantine.input.checked,
      ...(aiDraft
        ? {
            aiEnabled: aiDraft.enabled,
            aiConsent: aiDraft.consent,
            aiProvider: aiDraft.provider,
            ...(chosenModel ? { aiModel: chosenModel } : {}),
            aiBillingTier: aiDraft.tier,
            aiAutoExtract: aiDraft.autoExtract,
          }
        : {}),
      remindersCalendar: remConn && remCal ? { connectionId: remConn, calendarId: remCal } : null,
    };
    settingsAiDraft = null;
    perform('settings.save', { settings: next }, undefined, 'Settings saved.');
  };

  add(
    f,
    tzRow,
    retention.wrap,
    remindersCal.wrap,
    automation.wrap,
    strictQuarantine.wrap,
    formSubmit(f, 'Save settings', saveWorkspaceSettings, 'button primary full')
  );
  p.append(f);

  const data = panel('Your data', 'Export app-owned records, or review an import before applying it. Account credentials are excluded.');
  data.append(
    button(
      'Export workspace',
      () =>
        perform(
          'export.create',
          {},
          value => {
            const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = el('a');
            a.href = url;
            a.download = `orbitdesk-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          },
          'Export prepared without account credentials.'
        ),
      'button secondary'
    )
  );
  const importForm = el('form', 'form-stack source-form');
  const json = area('Import bundle (JSON)', '', 6);
  const preview = el('div', 'import-preview');
  const actions = el('div', 'form-actions');
  actions.append(
    formSubmit(
      importForm,
      'Preview import',
      () => {
        let bundle: unknown;
        try {
          bundle = JSON.parse(json.input.value);
        } catch {
          showError('The import is not valid JSON.');
          return;
        }
        perform(
          'import.preview',
          { bundle },
          value => {
            importPreview = (value as { previewId?: string } | undefined)?.previewId || '';
            queueMicrotask(() => {
              const result = document.querySelector<HTMLElement>('.import-preview');
              if (!result) return;
              const shown: HTMLElement[] = [el('pre', 'preview-json', JSON.stringify(value, null, 2))];
              if (importPreview) {
                shown.push(
                  button(
                    'Apply reviewed import',
                    () =>
                      perform(
                        'import.apply',
                        { previewId: importPreview },
                        () => {
                          importPreview = '';
                        },
                        'Reviewed import applied. Verify imported tasks and routing decisions.'
                      ),
                    'button primary'
                  )
                );
              }
              result.replaceChildren(...shown);
            });
          },
          '',
          false
        );
      },
      'button secondary'
    )
  );
  add(importForm, json.wrap, actions);
  add(data, importForm, preview, el('p', 'xs subtle', 'Imports never authorize sends. Imported tasks may need review before automation.'));

  add(grid, p, data);
  panelHost.append(grid);

  const isLiveServer = s.app.mode !== 'demo';
  const checklistCard = renderSetupChecklistCard({
    serverConnected: isLiveServer && isBrowserOnline() && problemCode !== 'OFFLINE',
    encryptedStorageReady: isLiveServer && Boolean(s.app.storageReady) && s.app.setupRequired.length === 0,
    accountsLinkedCount: s.accounts.filter(a => a.status === 'active').length,
    aiKeyConfigured: isAiLiveConfigured(s),
    scheduledCronActive: Boolean(s.settings.automationEnabled),
    pushSupported: isPushSupported(),
    pushEnabled,
    pushBusy,
    deleteBusy,
    privacyPath: '/privacy',
    termsPath: '/terms',
    onTogglePush: handleTogglePush,
    onSendTestPush: handleSendTestPush,
    onDeleteAllData: handleDeleteAllData,
  });
  panelHost.append(checklistCard);

  const defaults = panel('Account routing defaults', 'A matching item override or rule takes priority. Each account default has one explicit destination.');
  const defStack = el('div', 'defaults-stack');
  s.accounts.forEach(account => {
    const df = el('form', 'defaults-row');
    const existing = s.settings.accountDefaults[account.id];
    const destination = select(
      `${account.email} default destination`,
      [
        { value: '', text: 'No default · keep for review' },
        ...s.calendars.filter(c => c.writable).map(c => ({ value: `${c.connectionId}|${c.id}`, text: c.summary })),
      ],
      existing?.destinations[0] ? `${existing.destinations[0].connectionId}|${existing.destinations[0].calendarId}` : ''
    );
    add(
      df,
      destination.wrap,
      formSubmit(
        df,
        'Save default',
        () => {
          const [connectionId, calendarId] = destination.input.value.split('|');
          const next = {
            ...s.settings,
            accountDefaults: {
              ...s.settings.accountDefaults,
              [account.id]: { mode: 'review' as const, destinations: connectionId && calendarId ? [{ connectionId, calendarId }] : [] },
            },
          };
          perform('settings.save', { settings: next }, undefined, 'Account routing default saved.');
        },
        'button secondary'
      )
    );
    defStack.append(df);
  });
  defaults.append(defStack);
  panelHost.append(defaults);
}

window.addEventListener('offline', () => {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  isOffline = true;
  reconnectedBanner = false;
  updateOfflineBannerSlot();
});

window.addEventListener('online', () => {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const wasOffline = isOffline;
  isOffline = false;
  if (wasOffline) {
    reconnectedBanner = true;
    reconnectTimer = window.setTimeout(() => {
      reconnectedBanner = false;
      reconnectTimer = null;
      updateOfflineBannerSlot();
    }, 4000);
  }
  updateOfflineBannerSlot();
});

window.addEventListener('hashchange', () => {
  const next = parseHashView(location.hash);
  if (next !== view) {
    closeOpenDialogs();
    view = next;
    drawerOpen = false;
    document.body.classList.toggle('drawer-open', false);
    render();
  }
});

document.addEventListener('keydown', e => {
  // Global ⌘K / Ctrl+K command palette shortcut
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
    if (!state) return;
    e.preventDefault();
    if (document.querySelector('dialog.cmdk-dialog[open]')) {
      closeOpenDialogs();
      return;
    }
    if (drawerOpen) {
      drawerOpen = false;
      document.body.classList.toggle('drawer-open', false);
      render();
    }
    triggerCommandPalette();
    return;
  }

  if (!drawerOpen || document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeDrawer(true);
    return;
  }
  if (e.key === 'Tab') {
    const drawer = document.getElementById('chat-drawer');
    if (!drawer) return;
    const focusables = Array.from(
      drawer.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
      )
    ).filter(node => node.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      if (!active || !drawer.contains(active) || active === first) {
        e.preventDefault();
        last.focus();
      }
    } else if (!active || !drawer.contains(active) || active === last) {
      e.preventDefault();
      first.focus();
    }
  }
});

try {
  getNativeBridge()?.setThemeMode?.(getTheme());
} catch {
  // ignore native bridge errors
}

bootWorkspace();

// Register PWA service worker ONLY on HTTPS / localhost web origins (never inside Apps Script iframe or file:// APK asset).
try {
  const isAppsScriptFrame = Boolean((window as unknown as { google?: { script?: { run?: unknown } } }).google?.script?.run) && !(window as unknown as { __orbitdeskEdge?: boolean }).__orbitdeskEdge;
  const secureOrigin = location.protocol === 'https:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  if (!isAppsScriptFrame && secureOrigin && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }
} catch {
  // ignore in restricted WebView environments
}
