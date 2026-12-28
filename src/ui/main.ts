import type {
  AgentPendingAction,
  AiCurrency,
  AiSpendAlert,
  ChatMessage,
  Conversation,
  Due,
  ReplyDraft,
  ScheduledRoutine,
  Task,
  UiState,
} from '../shared/contracts';
import { renderConfirmAgentActionBody } from './components/action-cards.js';
import {
  AGENT_STARTER_PROMPTS,
  MODEL_ID_PATTERN,
  type AiBillingTier,
  type AgentUsageMetaLike,
  type AiProviderId,
  type AiStatusLike,
  type AiUsageSummaryLike,
  type MessageWithAgent,
  type SettingsWithAi,
  type ToolTraceLike,
  agentStatusSummary,
  availableModelsFor,
  buildPropertySpecsFor,
  clampedPct,
  formatCapAmount,
  formatMilestoneText,
  formatPctLabel,
  formatSpendAmount,
  formatTokensCompact,
  getAiSettings,
  getAiStatus,
  getAiUsage,
  getCatalogEntry,
  getDemoPreviewUsage,
  isAiLiveConfigured,
  resolveProviderCatalog,
  shortModelLabel,
  tierLabel,
} from './components/ai-catalog.js';
import { openCommandPalette } from './components/command-palette.js';
import {
  closeActiveComposerOverlay,
  openAccountsPopover,
  openMobilePulseSheet,
  openPromptsPopover,
  renderAccountsPopoverTrigger,
} from './components/composer-popovers.js';
import {
  actionButton,
  actionIconBtn,
  add,
  area,
  badge,
  check,
  createModalErrorSlot,
  el,
  empty,
  ensureTimezoneDatalist,
  externalActionLink,
  field,
  formatCount,
  formatEventWindow,
  formSubmitWithBusy,
  getDeviceTimeZone,
  openModal,
  panel,
  safeLink,
  select,
  toggleCard,
} from './components/dom-helpers.js';
import { appendMarkdownContent, safeHttpsUrl } from './components/markdown.js';
import {
  buildUiCacheScopeKey,
  clearUiStateSnapshot,
  loadUiStateSnapshot,
  saveUiStateSnapshot,
} from './components/swr-cache.js';
import { buildChatUsagePill as renderChatUsagePill, createUsageRingSvg } from './components/usage-ring.js';
import {
  VOICE_INACTIVITY_TIMEOUT_MS,
  appendFormattedTranscript,
  formatVoiceTranscript,
} from './components/voice-format.js';
import { googleMark, icon, orbitMark, type IconName } from './icons.js';
import { call, getNativeBridge, safeUuid, streamAgent } from './rpc-client.js';
import {
  getZohoAccountRegion,
  isZohoAccount,
  openConnectDialog,
  renderAccountsView,
  showAuthorizationResult,
} from './views/accounts.js';
import { renderActivityView, renderRoutingView } from './views/activity-routing.js';
import {
  buildAiUsageCard as renderAiUsageCard,
  buildApiKeyVaultPanel as renderApiKeyVaultPanel,
} from './views/ai-usage-panel.js';
import { renderDashboardView } from './views/dashboard.js';
import { openConfirmReplyDialog, renderRepliesView } from './views/replies.js';
import {
  formatRoutineSchedule,
  getRoutinesList,
  openRoutineDialog,
  renderRoutinesView,
} from './views/routines.js';
import { renderSetupChecklistCard } from './views/setup-checklist.js';
import {
  categoryLabels,
  isReviewTask,
  isTaskOverdue,
  openTaskDialog,
  renderTasksView,
  taskDateKey,
} from './views/tasks.js';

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

function button(text: string, action: () => unknown, cls = 'button', aria?: string, allowWhileBusy = false): HTMLButtonElement {
  return actionButton(text, action, () => busy, cls, aria, allowWhileBusy);
}

function iconBtn(name: IconName, action: () => unknown, aria: string, cls = 'icon-button', size = 16, allowWhileBusy = false): HTMLButtonElement {
  return actionIconBtn(name, action, () => busy, aria, cls, size, allowWhileBusy);
}

function formSubmit(form: HTMLFormElement, text: string, action: () => unknown, cls = 'button primary'): HTMLButtonElement {
  return formSubmitWithBusy(form, text, action, () => busy, cls);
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

function latestSyncSummary(s: UiState): { text: string; warn: boolean } {
  if (swrSyncing) return { text: 'Syncing…', warn: false };
  if (s.app.mode === 'demo') return { text: 'Sample orbit', warn: false };
  const timestamps = s.accounts.map(a => a.lastSync).filter((x): x is string => Boolean(x)).sort();
  const hasWarn = s.accounts.some(a => a.status === 'reconnect' || a.status === 'blocked');
  if (timestamps.length) return { text: `Orbit synced · ${dateLabel(timestamps[timestamps.length - 1])}`, warn: hasWarn };
  return { text: hasWarn ? 'Account needs reconnect' : 'Private orbit', warn: hasWarn };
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

function autoGrowComposer(ta: HTMLTextAreaElement) {
  ta.style.height = 'auto';
  const minH = isViewportMin(641) ? 44 : 38;
  const maxH = 180;
  const next = Math.min(maxH, Math.max(minH, ta.scrollHeight));
  ta.style.height = `${next}px`;
  ta.style.overflowY = ta.scrollHeight > maxH ? 'auto' : 'hidden';
}

function buildChatUsagePill(usage: AiUsageSummaryLike): HTMLButtonElement {
  return renderChatUsagePill(usage, jumpToUsageSettings, () => busy);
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

function openTaskInTasksView(taskId: string) {
  selectedTask = taskId;
  view = 'Tasks';
  location.hash = 'Tasks';
  render();
  if (window.innerWidth <= 640) window.scrollTo({ top: 0 });
}

function tasksCtx() {
  return {
    state: state!,
    taskFilter,
    selectedTask,
    onSetTaskFilter: (filter: string) => {
      taskFilter = filter;
    },
    onSetSelectedTask: (taskId: string) => {
      selectedTask = taskId;
    },
    onOpenTaskInTasksView: openTaskInTasksView,
    onRerender: () => render(),
    onShowError: showError,
    accountName,
    calendarName,
    dateLabel,
    isBusy: () => busy,
    perform,
  };
}

function dashboard(host: HTMLElement, syncInfo: { text: string; warn: boolean }) {
  renderDashboardView(host, syncInfo, {
    state: state!,
    selectedDay,
    onSetSelectedDay: (dayKey: string) => {
      selectedDay = dayKey;
    },
    onSetTaskFilter: (filter: string) => {
      taskFilter = filter;
    },
    onNavigate: (next: View) => navigate(next),
    onJumpToAiSettings: jumpToAiSettings,
    onBriefWithAi: (prompt: string) => {
      const s = state!;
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
    onOpenTaskInTasksView: openTaskInTasksView,
    onRerender: () => render(),
    greeting: timeOfDayGreeting(),
    calendarName,
    providerLabel,
    dateLabel,
    isBusy: () => busy,
    perform,
  });
}

function tasks(host: HTMLElement) {
  renderTasksView(host, tasksCtx());
}

function modal(title: string, options: { blocking?: boolean } = {}): HTMLDialogElement {
  return openModal(title, () => busy, options);
}

function taskDialog(task?: Task) {
  openTaskDialog(tasksCtx(), task);
}

function renderRichText(text: string): HTMLElement {
  const rootDiv = el('div', 'rich-text');
  appendMarkdownContent(rootDiv, text);
  return rootDiv;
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

function repliesCtx() {
  return {
    state: state!,
    selectedDraft,
    mobileDraftOpen,
    createDraftFormOpen,
    onSetSelectedDraft: (id: string) => {
      selectedDraft = id;
    },
    onSetMobileDraftOpen: (open: boolean) => {
      mobileDraftOpen = open;
    },
    onSetCreateDraftFormOpen: (open: boolean) => {
      createDraftFormOpen = open;
    },
    onRerender: () => render(),
    onTriggerSync: triggerSync,
    onDraftWithAi: (seedPrompt: string) => {
      composerDrafts.set(PENDING_NEW_CHAT_KEY, seedPrompt);
      createQuickConversation();
    },
    onSetNotice: (message: string) => {
      notice = message;
    },
    onSetProblem: (message: string) => {
      problem = message;
    },
    onShowError: showError,
    onShowToast: (message: string) => showToast(message),
    accountName,
    isBusy: () => busy,
    perform,
  };
}

function replies(host: HTMLElement) {
  renderRepliesView(host, repliesCtx());
}

function confirmReply(draft: ReplyDraft) {
  openConfirmReplyDialog(repliesCtx(), draft);
}

function accountsCtx() {
  return {
    state: state!,
    selectedZohoRegion,
    onSelectZohoRegion: (region: string) => {
      selectedZohoRegion = region;
    },
    isBusy: () => busy,
    perform,
    accountName,
    dateLabel,
    showError,
    copyTextSafe,
  };
}

function accounts(host: HTMLElement) {
  renderAccountsView(host, accountsCtx());
}

function authorizationResult(value: unknown, hintedEmail?: string) {
  showAuthorizationResult(accountsCtx(), value, hintedEmail);
}

function connectDialog(preset?: { email?: string; capabilities?: readonly string[]; workflow?: 'manual' | 'agent' }) {
  openConnectDialog(accountsCtx(), preset);
}

function routinesCtx() {
  return {
    state: state!,
    isBusy: () => busy,
    perform,
    accountName,
    dateLabel,
    onOpenWorkspaceSettings: () => {
      settingsTab = 'workspace';
      navigate('Settings');
    },
    onOpenChatThread: (conversationId: string) => {
      selectedChat = conversationId;
      preferNewChat = false;
      navigate('Chat');
    },
    onSetNoticeAction: (action: { label: string; run: () => void } | null) => {
      noticeAction = action;
    },
  };
}

function routinesView(host: HTMLElement) {
  renderRoutinesView(host, routinesCtx());
}

function routineDialog(existing?: ScheduledRoutine, prefill?: Partial<ScheduledRoutine>) {
  openRoutineDialog(routinesCtx(), existing, prefill);
}

function aiUsageCtx() {
  return {
    state: state!,
    isBusy: () => busy,
    perform,
    providerLabel,
  };
}

function buildApiKeyVaultPanel(_s: UiState): HTMLElement {
  return renderApiKeyVaultPanel(aiUsageCtx());
}

function buildAiUsageCard(_s: UiState): HTMLElement {
  return renderAiUsageCard(aiUsageCtx());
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
