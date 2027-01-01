// Strict typed frontend state store organized by clean domain slices.
// Zero external dependencies, zero Redux boilerplate, zero circular imports.

import type { AgentPendingAction, UiState } from '../../shared/contracts.js';
import type {
  AgentUsageMetaLike,
  AiBillingTier,
  AiProviderId,
  ToolTraceLike,
} from '../components/ai-catalog.js';
import type { UiView } from '../components/dom-helpers.js';
import {
  buildUiCacheScopeKey,
  clearUiStateSnapshot,
  saveUiStateSnapshot,
} from '../components/swr-cache.js';
import type { UiError } from './ui-error.js';

export const UI_VIEWS: UiView[] = [
  'Dashboard',
  'Tasks',
  'Chat',
  'Replies',
  'Routines',
  'Accounts',
  'Routing',
  'Activity',
  'Settings',
];

export const VIEW_EYEBROWS: Record<UiView, string> = {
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

export const VIEW_HEADINGS: Record<UiView, string> = {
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

export function parseHashView(rawHash: string): UiView {
  const clean = rawHash.replace(/^#/, '');
  if (clean === 'ScheduledTasks') return 'Routines';
  return UI_VIEWS.includes(clean as UiView) ? (clean as UiView) : 'Chat';
}

export const LAST_ACTOR_STORAGE_KEY = 'workenvoy_last_actor';

export function getLastActorHint(): string | null {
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

export function persistLiveStateSnapshot(nextState: UiState | undefined): void {
  if (!nextState || nextState.app.mode !== 'live') return;
  try {
    const trimmed = nextState.app.owner.trim().toLowerCase();
    if (typeof localStorage !== 'undefined' && trimmed && trimmed !== 'demo' && trimmed !== 'anonymous') {
      localStorage.setItem(LAST_ACTOR_STORAGE_KEY, trimmed);
    }
  } catch {
    // ignore
  }
  if (typeof location !== 'undefined') {
    saveUiStateSnapshot(buildUiCacheScopeKey(location.origin, nextState.app.owner), nextState);
  }
}

export function clearSwrBootCache(): void {
  clearUiStateSnapshot();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(LAST_ACTOR_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

export function formatWorkspaceDate(iso: string, timeZone = 'UTC'): string {
  const dt = new Date(iso);
  return Number.isNaN(dt.getTime())
    ? iso
    : new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: timeZone || 'UTC',
      }).format(dt);
}

export function latestSyncSummary(s: UiState, swrSyncing: boolean): { text: string; warn: boolean } {
  if (swrSyncing) return { text: 'Syncing…', warn: false };
  if (s.app.mode === 'demo') return { text: 'Sample orbit', warn: false };
  const timestamps = s.accounts.map(a => a.lastSync).filter((x): x is string => Boolean(x)).sort();
  const hasWarn = s.accounts.some(a => a.status === 'reconnect' || a.status === 'blocked');
  if (timestamps.length) {
    return {
      text: `Orbit synced · ${formatWorkspaceDate(timestamps[timestamps.length - 1], s.settings.timeZone)}`,
      warn: hasWarn,
    };
  }
  return { text: hasWarn ? 'Account needs reconnect' : 'Private orbit', warn: hasWarn };
}

export type SettingsTab = 'ai' | 'memory' | 'usage' | 'workspace' | 'session';

export interface SettingsAiDraft {
  provider: AiProviderId;
  model: string;
  customModel: string;
  tier: AiBillingTier;
  enabled: boolean;
  consent: boolean;
  autoExtract: boolean;
}

export interface NoticeAction {
  label: string;
  run: () => void;
}

export interface ConfirmedActionState {
  status: 'pending' | 'approved' | 'dismissed' | 'failed';
  allowCalendarWrite?: boolean;
  note?: string;
  error?: string;
}

export interface NavigationSlice {
  view: UiView;
  settingsTab: SettingsTab;
  drawerOpen: boolean;
  drawerSearchQuery: string;
  focusAiSettings: boolean;
  focusAiUsage: boolean;
}

export interface ChatSlice {
  selectedChatId: string;
  preferNewChat: boolean;
  starterPromptsOpen: boolean;
  lastRenderedChatId: string;
  pendingScrollToBottom: boolean;
  accountOverrides: Record<string, string[]>;
  composerDrafts: Map<string, string>;
  localTitleOverrides: Record<string, string>;
  hiddenChatIds: Set<string>;
  loadedMetaOwner: string;
}

export interface AccountsSlice {
  selectedZohoRegion: string;
  taskFilter: string;
  selectedTask: string;
  selectedDay: string;
  selectedRule: string;
  signInLoginHint: string;
}

export interface DraftsSlice {
  selectedDraftId: string;
  mobileDraftOpen: boolean;
  createDraftFormOpen: boolean;
  toastedCalendarEvents: Set<string>;
  confirmedAgentActions: Map<string, ConfirmedActionState>;
  pendingCalendarWriteOptIn: Map<string, boolean>;
}

export interface AgentSlice {
  running: boolean;
  streamActive: boolean;
  pendingText: string;
  streamText: string;
  streamTraces: ToolTraceLike[];
  streamActions: AgentPendingAction[];
  streamUsage: AgentUsageMetaLike | null;
  currentStepLabel: string;
  abortController: AbortController | null;
}

export interface SettingsSlice {
  aiDraft: SettingsAiDraft | null;
  showAllProviderPills: boolean;
  memoryScope: string;
  importPreviewId: string;
  pushEnabled: boolean;
  pushBusy: boolean;
  deleteBusy: boolean;
  pushStatusSyncedForMode: string;
  cachedVapidPublicKey: string;
}

export interface NotificationsSlice {
  notice: string;
  noticeAction: NoticeAction | null;
  problem: string;
  problemCode: string;
  lastError: UiError | null;
  busy: boolean;
  swrSyncing: boolean;
  stateEpoch: number;
  sessionExpired: boolean;
  isOffline: boolean;
  reconnectedBanner: boolean;
}

export interface AppStateSnapshot {
  workspace: UiState | undefined;
  navigation: Readonly<NavigationSlice>;
  chat: Readonly<ChatSlice>;
  accounts: Readonly<AccountsSlice>;
  drafts: Readonly<DraftsSlice>;
  agent: Readonly<AgentSlice>;
  settings: Readonly<SettingsSlice>;
  notifications: Readonly<NotificationsSlice>;
}

export type AppStoreListener = (slice: keyof AppStateSnapshot) => void;

export const PENDING_NEW_CHAT_KEY = '__new_chat__';
export const PUSH_ENABLED_STORAGE_KEY = 'workenvoy_push_enabled';
const CHAT_META_STORAGE_KEY_PREFIX = 'workenvoy_chat_meta_v1:';

function readInitialPushEnabled(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(PUSH_ENABLED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function readInitialOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export class AppStore {
  private _workspace: UiState | undefined = undefined;
  private readonly _listeners = new Set<AppStoreListener>();

  readonly navigation: NavigationSlice;
  readonly chat: ChatSlice;
  readonly accounts: AccountsSlice;
  readonly drafts: DraftsSlice;
  readonly agent: AgentSlice;
  readonly settings: SettingsSlice;
  readonly notifications: NotificationsSlice;

  constructor(initialView: UiView = 'Chat') {
    this.navigation = {
      view: initialView,
      settingsTab: 'ai',
      drawerOpen: false,
      drawerSearchQuery: '',
      focusAiSettings: false,
      focusAiUsage: false,
    };
    this.chat = {
      selectedChatId: '',
      preferNewChat: true,
      starterPromptsOpen: false,
      lastRenderedChatId: '',
      pendingScrollToBottom: false,
      accountOverrides: {},
      composerDrafts: new Map(),
      localTitleOverrides: {},
      hiddenChatIds: new Set(),
      loadedMetaOwner: '',
    };
    this.accounts = {
      selectedZohoRegion: 'zoho.in',
      taskFilter: 'open',
      selectedTask: '',
      selectedDay: '',
      selectedRule: '',
      signInLoginHint: '',
    };
    this.drafts = {
      selectedDraftId: '',
      mobileDraftOpen: false,
      createDraftFormOpen: false,
      toastedCalendarEvents: new Set(),
      confirmedAgentActions: new Map(),
      pendingCalendarWriteOptIn: new Map(),
    };
    this.agent = {
      running: false,
      streamActive: false,
      pendingText: '',
      streamText: '',
      streamTraces: [],
      streamActions: [],
      streamUsage: null,
      currentStepLabel: '',
      abortController: null,
    };
    this.settings = {
      aiDraft: null,
      showAllProviderPills: false,
      memoryScope: 'global',
      importPreviewId: '',
      pushEnabled: readInitialPushEnabled(),
      pushBusy: false,
      deleteBusy: false,
      pushStatusSyncedForMode: '',
      cachedVapidPublicKey: '',
    };
    this.notifications = {
      notice: '',
      noticeAction: null,
      problem: '',
      problemCode: '',
      lastError: null,
      busy: false,
      swrSyncing: false,
      stateEpoch: 0,
      sessionExpired: false,
      isOffline: readInitialOffline(),
      reconnectedBanner: false,
    };
  }

  get workspace(): UiState | undefined {
    return this._workspace;
  }

  subscribe(listener: AppStoreListener): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  private emit(slice: keyof AppStateSnapshot): void {
    this._listeners.forEach(fn => {
      try {
        fn(slice);
      } catch {
        // isolate subscriber errors
      }
    });
  }

  getSnapshot(): AppStateSnapshot {
    return {
      workspace: this._workspace,
      navigation: { ...this.navigation },
      chat: {
        ...this.chat,
        accountOverrides: { ...this.chat.accountOverrides },
        composerDrafts: new Map(this.chat.composerDrafts),
        localTitleOverrides: { ...this.chat.localTitleOverrides },
        hiddenChatIds: new Set(this.chat.hiddenChatIds),
      },
      accounts: { ...this.accounts },
      drafts: {
        ...this.drafts,
        toastedCalendarEvents: new Set(this.drafts.toastedCalendarEvents),
        confirmedAgentActions: new Map(this.drafts.confirmedAgentActions),
        pendingCalendarWriteOptIn: new Map(this.drafts.pendingCalendarWriteOptIn),
      },
      agent: {
        ...this.agent,
        streamTraces: [...this.agent.streamTraces],
        streamActions: [...this.agent.streamActions],
      },
      settings: {
        ...this.settings,
        aiDraft: this.settings.aiDraft ? { ...this.settings.aiDraft } : null,
      },
      notifications: { ...this.notifications },
    };
  }

  // --- Workspace slice ---
  applyWorkspace(incoming: UiState | undefined): void {
    if (!incoming || typeof incoming !== 'object') return;
    if (
      this._workspace &&
      (!incoming.app ||
        !incoming.settings ||
        !Array.isArray(incoming.accounts) ||
        !Array.isArray(incoming.tasks) ||
        !Array.isArray(incoming.conversations) ||
        !Array.isArray(incoming.messages) ||
        !Array.isArray(incoming.drafts))
    ) {
      this._workspace = { ...this._workspace, ...incoming };
    } else {
      this._workspace = incoming;
    }
    this.emit('workspace');
  }

  clearWorkspace(): void {
    this._workspace = undefined;
    this.emit('workspace');
  }

  // --- Navigation slice ---
  setView(next: UiView, options: { resetTask?: boolean } = {}): void {
    this.navigation.view = next;
    this.navigation.drawerOpen = false;
    this.navigation.drawerSearchQuery = '';
    if (next !== 'Replies') {
      this.drafts.mobileDraftOpen = false;
      this.drafts.createDraftFormOpen = false;
    }
    if (options.resetTask !== false) {
      this.accounts.selectedTask = '';
    }
    this.emit('navigation');
  }

  setSettingsTab(tab: SettingsTab, focus?: 'ai' | 'usage'): void {
    this.navigation.settingsTab = tab;
    if (focus === 'ai') this.navigation.focusAiSettings = true;
    if (focus === 'usage') this.navigation.focusAiUsage = true;
    this.emit('navigation');
  }

  clearSettingsFocusFlags(): void {
    this.navigation.focusAiSettings = false;
    this.navigation.focusAiUsage = false;
    this.emit('navigation');
  }

  setDrawerOpen(open: boolean): void {
    this.navigation.drawerOpen = open;
    if (!open) this.navigation.drawerSearchQuery = '';
    this.emit('navigation');
  }

  setDrawerSearchQuery(query: string): void {
    this.navigation.drawerSearchQuery = query;
    this.emit('navigation');
  }

  // --- Chat slice ---
  selectChat(id: string, options: { scrollToBottom?: boolean } = {}): void {
    this.chat.selectedChatId = id;
    this.chat.preferNewChat = !id;
    this.chat.starterPromptsOpen = false;
    if (options.scrollToBottom) {
      this.chat.pendingScrollToBottom = true;
    }
    this.emit('chat');
  }

  startNewChat(): void {
    this.chat.selectedChatId = '';
    this.chat.preferNewChat = true;
    this.chat.starterPromptsOpen = false;
    this.emit('chat');
  }

  setChatScrollState(lastRenderedChatId: string, pendingScrollToBottom: boolean): void {
    this.chat.lastRenderedChatId = lastRenderedChatId;
    this.chat.pendingScrollToBottom = pendingScrollToBottom;
    this.emit('chat');
  }

  setChatAccountOverride(conversationKey: string, connectionIds: string[]): void {
    this.chat.accountOverrides[conversationKey] = [...connectionIds];
    this.emit('chat');
  }

  deleteChatAccountOverride(conversationKey: string): void {
    delete this.chat.accountOverrides[conversationKey];
    this.emit('chat');
  }

  setComposerDraft(key: string, text: string): void {
    if (text) {
      this.chat.composerDrafts.set(key, text);
    } else {
      this.chat.composerDrafts.delete(key);
    }
    this.emit('chat');
  }

  clearComposerDrafts(): void {
    this.chat.composerDrafts.clear();
    this.emit('chat');
  }

  loadLocalChatMeta(owner: string): void {
    const key = owner.trim().toLowerCase();
    if (!key || this.chat.loadedMetaOwner === key) return;
    this.chat.loadedMetaOwner = key;
    this.chat.localTitleOverrides = {};
    this.chat.hiddenChatIds = new Set();
    try {
      if (typeof localStorage === 'undefined') return;
      const raw = localStorage.getItem(`${CHAT_META_STORAGE_KEY_PREFIX}${key}`);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { titles?: Record<string, string>; hidden?: string[] };
      if (parsed.titles && typeof parsed.titles === 'object') {
        this.chat.localTitleOverrides = { ...parsed.titles };
      }
      if (Array.isArray(parsed.hidden)) {
        this.chat.hiddenChatIds = new Set(parsed.hidden.filter((x): x is string => typeof x === 'string'));
      }
    } catch {
      // ignore storage errors
    }
    this.emit('chat');
  }

  private persistLocalChatMeta(owner?: string): void {
    const key = (owner || this._workspace?.app.owner || '').trim().toLowerCase();
    if (!key) return;
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(
        `${CHAT_META_STORAGE_KEY_PREFIX}${key}`,
        JSON.stringify({
          titles: this.chat.localTitleOverrides,
          hidden: Array.from(this.chat.hiddenChatIds),
        })
      );
    } catch {
      // ignore storage errors
    }
  }

  renameLocalChat(id: string, title: string): void {
    this.chat.localTitleOverrides[id] = title;
    this.persistLocalChatMeta();
    this.emit('chat');
  }

  hideLocalChat(id: string): void {
    this.chat.hiddenChatIds.add(id);
    delete this.chat.localTitleOverrides[id];
    this.chat.composerDrafts.delete(id);
    delete this.chat.accountOverrides[id];
    if (this.chat.selectedChatId === id) {
      this.chat.selectedChatId = '';
      this.chat.preferNewChat = true;
    }
    this.persistLocalChatMeta();
    this.emit('chat');
  }

  clearLocalChatMeta(): void {
    const key = (this.chat.loadedMetaOwner || this._workspace?.app.owner || '').trim().toLowerCase();
    this.chat.loadedMetaOwner = '';
    this.chat.localTitleOverrides = {};
    this.chat.hiddenChatIds = new Set();
    try {
      if (typeof localStorage !== 'undefined') {
        if (key) localStorage.removeItem(`${CHAT_META_STORAGE_KEY_PREFIX}${key}`);
        for (let i = localStorage.length - 1; i >= 0; i -= 1) {
          const k = localStorage.key(i);
          if (k && k.startsWith(CHAT_META_STORAGE_KEY_PREFIX)) {
            localStorage.removeItem(k);
          }
        }
      }
    } catch {
      // ignore storage errors
    }
    this.emit('chat');
  }

  // --- Accounts & Triage slice ---
  setSelectedZohoRegion(region: string): void {
    this.accounts.selectedZohoRegion = region;
    this.emit('accounts');
  }

  setTaskFilter(filter: string): void {
    this.accounts.taskFilter = filter;
    this.emit('accounts');
  }

  setSelectedTask(taskId: string): void {
    this.accounts.selectedTask = taskId;
    this.emit('accounts');
  }

  setSelectedDay(day: string): void {
    this.accounts.selectedDay = day;
    this.emit('accounts');
  }

  setSelectedRule(ruleId: string): void {
    this.accounts.selectedRule = ruleId;
    this.emit('accounts');
  }

  setSignInLoginHint(hint: string): void {
    this.accounts.signInLoginHint = hint;
    this.emit('accounts');
  }

  // --- Drafts & Approvals slice ---
  selectDraft(id: string): void {
    this.drafts.selectedDraftId = id;
    this.emit('drafts');
  }

  setMobileDraftOpen(open: boolean): void {
    this.drafts.mobileDraftOpen = open;
    this.emit('drafts');
  }

  setCreateDraftFormOpen(open: boolean): void {
    this.drafts.createDraftFormOpen = open;
    this.emit('drafts');
  }

  markCalendarEventToasted(key: string): boolean {
    if (this.drafts.toastedCalendarEvents.has(key)) return false;
    this.drafts.toastedCalendarEvents.add(key);
    this.emit('drafts');
    return true;
  }

  setConfirmedAgentAction(actionId: string, state: ConfirmedActionState): void {
    this.drafts.confirmedAgentActions.set(actionId, state);
    this.emit('drafts');
  }

  setPendingCalendarWriteOptIn(actionId: string, allow: boolean): void {
    this.drafts.pendingCalendarWriteOptIn.set(actionId, allow);
    this.emit('drafts');
  }

  clearPendingCalendarWriteOptIn(actionId: string): void {
    this.drafts.pendingCalendarWriteOptIn.delete(actionId);
    this.emit('drafts');
  }

  // --- Agent slice ---
  startAgentRun(pendingText: string, streamActive = false, abortController: AbortController | null = null): void {
    this.agent.running = true;
    this.agent.streamActive = streamActive;
    this.agent.pendingText = pendingText;
    this.agent.streamText = '';
    this.agent.streamTraces = [];
    this.agent.streamActions = [];
    this.agent.streamUsage = null;
    this.agent.currentStepLabel = 'Thinking…';
    this.agent.abortController = abortController;
    this.emit('agent');
  }

  appendAgentStreamText(delta: string): void {
    this.agent.streamText += delta;
    this.agent.currentStepLabel = 'Writing response…';
    this.emit('agent');
  }

  resetAgentStreamRound(stepLabel = 'Writing final response…'): void {
    this.agent.streamText = '';
    this.agent.currentStepLabel = stepLabel;
    this.emit('agent');
  }

  pushAgentStreamTrace(trace: ToolTraceLike, stepLabel?: string): void {
    this.agent.streamTraces.push(trace);
    if (stepLabel && !this.agent.streamText) {
      this.agent.currentStepLabel = stepLabel;
    }
    this.emit('agent');
  }

  pushAgentStreamAction(action: AgentPendingAction): void {
    this.agent.streamActions.push(action);
    this.emit('agent');
  }

  setAgentStreamUsage(usage: AgentUsageMetaLike | null): void {
    this.agent.streamUsage = usage;
    this.emit('agent');
  }

  finishAgentRun(): void {
    this.agent.abortController = null;
    this.agent.running = false;
    this.agent.streamActive = false;
    this.agent.pendingText = '';
    this.agent.streamText = '';
    this.agent.streamTraces = [];
    this.agent.streamActions = [];
    this.agent.streamUsage = null;
    this.agent.currentStepLabel = '';
    this.emit('agent');
  }

  // --- Settings slice ---
  setSettingsAiDraft(draft: SettingsAiDraft | null): void {
    this.settings.aiDraft = draft;
    this.emit('settings');
  }

  setShowAllProviderPills(show: boolean): void {
    this.settings.showAllProviderPills = show;
    this.emit('settings');
  }

  setMemoryScope(scope: string): void {
    this.settings.memoryScope = scope || 'global';
    this.emit('settings');
  }

  setImportPreviewId(previewId: string): void {
    this.settings.importPreviewId = previewId;
    this.emit('settings');
  }

  persistPushEnabled(enabled: boolean): void {
    this.settings.pushEnabled = enabled;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(PUSH_ENABLED_STORAGE_KEY, enabled ? 'true' : 'false');
      }
    } catch {
      // ignore storage errors
    }
    this.emit('settings');
  }

  setPushBusy(busy: boolean): void {
    this.settings.pushBusy = busy;
    this.emit('settings');
  }

  setDeleteBusy(busy: boolean): void {
    this.settings.deleteBusy = busy;
    this.emit('settings');
  }

  setPushSyncMetadata(syncedForMode: string, vapidPublicKey?: string): void {
    this.settings.pushStatusSyncedForMode = syncedForMode;
    if (vapidPublicKey !== undefined) {
      this.settings.cachedVapidPublicKey = vapidPublicKey;
    }
    this.emit('settings');
  }

  // --- Notifications slice ---
  setNotice(message: string, action: NoticeAction | null = null): void {
    this.notifications.notice = message;
    this.notifications.noticeAction = action;
    if (message) {
      this.notifications.problem = '';
      this.notifications.problemCode = '';
      this.notifications.lastError = null;
    }
    this.emit('notifications');
  }

  setError(error: UiError | string, code = ''): void {
    if (typeof error === 'string') {
      this.notifications.problem = error;
      this.notifications.problemCode = code;
      this.notifications.lastError = null;
    } else {
      this.notifications.problem = error.message;
      this.notifications.problemCode = error.code;
      this.notifications.lastError = error;
    }
    this.notifications.notice = '';
    this.notifications.noticeAction = null;
    this.emit('notifications');
  }

  clearFeedback(): void {
    this.notifications.notice = '';
    this.notifications.noticeAction = null;
    this.notifications.problem = '';
    this.notifications.problemCode = '';
    this.notifications.lastError = null;
    this.emit('notifications');
  }

  setBusy(busy: boolean): void {
    this.notifications.busy = busy;
    this.emit('notifications');
  }

  setSwrSyncing(syncing: boolean): void {
    this.notifications.swrSyncing = syncing;
    this.emit('notifications');
  }

  bumpEpoch(): number {
    this.notifications.stateEpoch += 1;
    this.emit('notifications');
    return this.notifications.stateEpoch;
  }

  setSessionExpired(expired: boolean): void {
    this.notifications.sessionExpired = expired;
    this.emit('notifications');
  }

  setOfflineState(isOffline: boolean, reconnectedBanner = false): void {
    this.notifications.isOffline = isOffline;
    this.notifications.reconnectedBanner = reconnectedBanner;
    this.emit('notifications');
  }

  // Full sign-out / delete-account reset
  resetForSignOut(problemCode = 'UNAUTHENTICATED'): void {
    this.bumpEpoch();
    this.notifications.swrSyncing = false;
    this._workspace = undefined;
    this.notifications.sessionExpired = false;
    this.notifications.problem = '';
    this.notifications.problemCode = problemCode;
    this.notifications.lastError = null;
    this.notifications.notice = '';
    this.notifications.noticeAction = null;
    this.chat.selectedChatId = '';
    this.chat.preferNewChat = true;
    this.chat.composerDrafts.clear();
    this.accounts.signInLoginHint = '';
    this.settings.aiDraft = null;
    this.navigation.drawerOpen = false;
    this.navigation.drawerSearchQuery = '';
    this.emit('workspace');
    this.emit('notifications');
    this.emit('chat');
    this.emit('navigation');
  }
}

export function createAppStore(initialView: UiView = 'Chat'): AppStore {
  return new AppStore(initialView);
}
