// WorkEnvoy frontend composition, bootstrap, and router shell.
// Domain state lives in src/ui/app/, SSE streaming in src/ui/services/, and views in src/ui/views/.
// Zero innerHTML/outerHTML/insertAdjacentHTML/document.write/eval/new Function.

import type {
  ChatMessage,
  ReplyDraft,
  ScheduledRoutine,
  Task,
  UiState,
} from '../shared/contracts';
import {
  PENDING_NEW_CHAT_KEY,
  VIEW_EYEBROWS,
  VIEW_HEADINGS,
  type SettingsTab,
  clearSwrBootCache,
  createAppStore,
  formatWorkspaceDate,
  getLastActorHint,
  latestSyncSummary,
  parseHashView,
  persistLiveStateSnapshot,
} from './app/app-state.js';
import {
  buildOfflineBannerElement,
  copyTextSafe as copyTextSafeBase,
  enhanceDialogAccessibility,
  normalizeUiError,
  renderAlertBanner,
  showToast,
  trapFocusKeydown,
} from './app/ui-error.js';
import { getAiStatus, getCatalogEntry, isAiLiveConfigured } from './components/ai-catalog.js';
import { openCommandPalette } from './components/command-palette.js';
import { closeActiveComposerOverlay, openMobilePulseSheet } from './components/composer-popovers.js';
import {
  type UiView,
  actionButton,
  actionIconBtn,
  add,
  badge,
  el,
  empty,
  openModal,
} from './components/dom-helpers.js';
import { buildUiCacheScopeKey, loadUiStateSnapshot } from './components/swr-cache.js';
import { icon, orbitMark, type IconName } from './icons.js';
import { call, getNativeBridge } from './rpc-client.js';
import {
  type AgentStreamServiceDeps,
  saveMessageEnsuringChat,
  stopActiveAgentRun,
  submitAgentRun,
} from './services/agent-stream.js';
import { openConnectDialog, renderAccountsView, showAuthorizationResult } from './views/accounts.js';
import { renderActivityView, renderRoutingView } from './views/activity-routing.js';
import {
  type ApprovalControllerContext,
  buildHavenPulseRail,
  collectPendingAttentionSummary,
  renderPendingActionCard,
  submitAgentActionConfirmation,
} from './views/approval-controller.js';
import {
  type NavigationChromeContext,
  buildDrawerElement,
  buildHavenLeftRail,
  buildHavenMobileNav,
  createVoiceController,
  deriveChatTitle,
  getAllowedConnectionIds,
  getChatDisplayTitle,
  isViewportMin,
  openDeleteChatDialog,
  openRenameChatDialog,
  renderChatView,
  syncComposerSendButtonInDom,
  timeOfDayGreeting,
  visibleConversations,
} from './views/chat-view.js';
import { renderDashboardView } from './views/dashboard.js';
import { openConfirmReplyDialog, renderRepliesView } from './views/replies.js';
import { getRoutinesList, openRoutineDialog, renderRoutinesView } from './views/routines.js';
import { renderAuthScreen, renderSettingsView, syncPushStatusFromEdge } from './views/settings-view.js';
import { isReviewTask, openTaskDialog, renderTasksView } from './views/tasks.js';

type View = UiView;
type ThemeMode = 'light' | 'dark';

const store = createAppStore(parseHashView(location.hash));
const root = document.getElementById('app')!;
let reconnectTimer: number | null = null;
let activeApprovalObserver: IntersectionObserver | null = null;
let lastDialogTrigger: HTMLElement | null = null;

const isBusy = () => store.notifications.busy;
const isBrowserOnline = () => !(typeof navigator !== 'undefined' && navigator.onLine === false) && !store.notifications.isOffline;
const isEdgeMode = () => {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as { __workenvoyEdge?: boolean; google?: { script?: { run?: unknown } } };
  return Boolean(w.__workenvoyEdge) || (!w.google?.script?.run && store.workspace?.app.mode === 'live');
};

const voice = createVoiceController({ isBrowserOnline, showToast });
const button = (text: string, action: () => unknown, cls = 'button', aria?: string, allowWhileBusy = false) =>
  actionButton(text, action, isBusy, cls, aria, allowWhileBusy);
const iconBtn = (name: IconName, action: () => unknown, aria: string, cls = 'icon-button', size = 16, allowWhileBusy = false) =>
  actionIconBtn(name, action, isBusy, aria, cls, size, allowWhileBusy);

const getTheme = (): ThemeMode => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
function applyTheme(mode: ThemeMode) {
  document.documentElement.dataset.theme = mode;
  try { localStorage.setItem('workenvoy_theme', mode); } catch { /* ignore */ }
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', mode === 'dark' ? '#111110' : '#FAF9F7');
  try { getNativeBridge()?.setThemeMode?.(mode); } catch { /* ignore */ }
}

function themeToggleBtn(cls = 'icon-button theme-toggle'): HTMLButtonElement {
  const isDark = getTheme() === 'dark';
  const btn = iconBtn(isDark ? 'sun' : 'moon', () => { applyTheme(isDark ? 'light' : 'dark'); render(); }, isDark ? 'Switch to light theme' : 'Switch to dark theme', cls, 16, true);
  btn.dataset.testid = 'theme-toggle';
  return btn;
}

const accountName = (id: string) => store.workspace?.accounts.find(a => a.id === id)?.email || 'Unavailable account';
const calendarName = (connectionId: string, id: string) =>
  store.workspace?.calendars.find(c => c.connectionId === connectionId && c.id === id)?.summary || id;
const providerLabel = (id?: string) => getCatalogEntry(id, store.workspace ? getAiStatus(store.workspace) : undefined).shortLabel;
const dateLabel = (iso: string) => formatWorkspaceDate(iso, store.workspace?.settings.timeZone || 'UTC');
const copyTextSafe = (text: string, onSuccess: () => void, fallbackMsg: string) =>
  copyTextSafeBase(text, onSuccess, fallbackMsg, showError);

function modal(title: string, options: { blocking?: boolean } = {}): HTMLDialogElement {
  lastDialogTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dlg = openModal(title, isBusy, options);
  enhanceDialogAccessibility(dlg, lastDialogTrigger);
  return dlg;
}

function closeOpenDialogs() {
  closeActiveComposerOverlay();
  document.querySelectorAll('dialog[open]').forEach(dlg => {
    try { (dlg as HTMLDialogElement).close(); } catch { dlg.remove(); }
  });
}

function getConnectedServerHost(): string {
  const raw = getNativeBridge()?.getServerUrl?.() || location.origin;
  try { return new URL(raw).host || raw; } catch { return raw; }
}

function openExternalAuthUrl(url: string) {
  const nativeBridge = getNativeBridge();
  if (nativeBridge?.openAuth) { nativeBridge.openAuth(url); return; }
  location.href = url;
}

function openSwitchServerDialog(): void {
  store.bumpEpoch();
  store.setSwrSyncing(false);
  clearSwrBootCache();
  getNativeBridge()?.openServerDialog?.();
}

function updateOfflineBannerSlot() {
  const slot = document.getElementById('offline-banner-slot');
  if (slot) {
    const banner = buildOfflineBannerElement(store.notifications.isOffline, store.notifications.reconnectedBanner);
    if (banner) { slot.replaceChildren(banner); slot.hidden = false; }
    else { slot.replaceChildren(); slot.hidden = true; }
  }
  syncComposerSendButtonInDom(isBrowserOnline);
}

function renderAlerts() {
  renderAlertBanner(document.getElementById('alerts'), store.notifications, isBusy, () => store.clearFeedback());
}

function showError(message: string) {
  store.setError(normalizeUiError(message));
  renderAlerts();
}

function handleUnauthenticated(message: string) {
  store.bumpEpoch();
  store.setSwrSyncing(false);
  clearSwrBootCache();
  const nativeBridge = getNativeBridge();
  let hadNativeToken = false;
  try { hadNativeToken = Boolean(nativeBridge?.getSessionToken?.()); } catch { hadNativeToken = false; }
  const hadSession = Boolean(store.workspace) || hadNativeToken;
  if (hadNativeToken) { try { nativeBridge?.clearSession?.(); } catch { /* ignore */ } }
  store.setSessionExpired(hadSession);
  closeOpenDialogs();
  store.clearWorkspace();
  store.setError(normalizeUiError({ code: 'UNAUTHENTICATED', message }));
}

async function refreshStateInBackground(bootEpoch: number): Promise<void> {
  try {
    const response = await call('state.get', {});
    if (store.notifications.stateEpoch !== bootEpoch) { store.setSwrSyncing(false); render(); return; }
    store.setSwrSyncing(false);
    if (!response.ok) {
      const uiErr = normalizeUiError(response.error);
      if (uiErr.category === 'authentication') { handleUnauthenticated(uiErr.message); render(); return; }
      if (!store.workspace) store.setError(uiErr);
      render();
      return;
    }
    if (response.state) {
      store.applyWorkspace(response.state);
      store.setSessionExpired(false);
      persistLiveStateSnapshot(store.workspace);
    }
    render();
  } catch {
    if (store.notifications.stateEpoch === bootEpoch) { store.setSwrSyncing(false); render(); }
  }
}

function bootWorkspace(): void {
  const lastActor = getLastActorHint();
  const cached =
    loadUiStateSnapshot(buildUiCacheScopeKey(location.origin, lastActor)) ??
    (lastActor ? loadUiStateSnapshot(buildUiCacheScopeKey(location.origin, null)) : null);
  if (cached && cached.state.app.mode === 'live') {
    store.applyWorkspace(cached.state);
    store.setSwrSyncing(true);
    const bootEpoch = store.notifications.stateEpoch;
    render();
    void refreshStateInBackground(bootEpoch);
    return;
  }
  void perform('state.get');
}

function resetClientSessionAfterRemoval(): void {
  voice.stop();
  clearSwrBootCache();
  store.clearLocalChatMeta();
  try { getNativeBridge()?.clearSession?.(); } catch { /* ignore */ }
  store.resetForSignOut('UNAUTHENTICATED');
  document.body.classList.toggle('drawer-open', false);
  closeOpenDialogs();
  render();
}

async function signOutWorkspace() {
  voice.stop();
  store.bumpEpoch();
  store.setSwrSyncing(false);
  clearSwrBootCache();
  store.clearLocalChatMeta();
  const nativeBridge = getNativeBridge();
  store.setDrawerOpen(false);
  document.body.classList.toggle('drawer-open', false);
  closeOpenDialogs();
  let rpcOk = false;
  try { rpcOk = Boolean((await call('auth.logout', {}))?.ok); } catch { rpcOk = false; }
  if (nativeBridge?.signOut) {
    try { nativeBridge.signOut(); return; } catch { /* fall through */ }
  } else if (!rpcOk) {
    try { await fetch('/oauth/logout', { method: 'POST', credentials: 'same-origin' }); } catch { /* ignore */ }
  }
  store.resetForSignOut('UNAUTHENTICATED');
  render();
}

async function perform(
  type: string,
  payload: Record<string, unknown> = {},
  success?: (value: unknown) => void,
  message = '',
  rerender = true,
  onError?: (errorMessage: string, code: string) => void
) {
  if (store.notifications.busy) return;
  store.setBusy(true);
  store.bumpEpoch();
  store.setSwrSyncing(false);
  store.clearFeedback();
  document.body.classList.add('working');
  try {
    const response = await call(type, payload);
    if (response.state) store.applyWorkspace(response.state);
    if (!response.ok) {
      const uiErr = normalizeUiError(response.error);
      if (uiErr.category === 'authentication') { handleUnauthenticated(uiErr.message); return; }
      if (onError) onError(uiErr.message, uiErr.code);
      else store.setError(uiErr);
      return;
    }
    store.setSessionExpired(false);
    if (response.state) persistLiveStateSnapshot(store.workspace);
    if (message) store.setNotice(message, store.notifications.noticeAction);
    success?.(response.value);
  } catch (error) {
    const uiErr = normalizeUiError(error);
    if (onError) onError(uiErr.message, uiErr.code);
    else store.setError(uiErr);
  } finally {
    store.setBusy(false);
    document.body.classList.remove('working');
    if (rerender) render();
    else renderAlerts();
  }
}

function openDrawer() {
  closeActiveComposerOverlay();
  store.setDrawerOpen(true);
  document.body.classList.toggle('drawer-open', true);
  render();
  queueMicrotask(() => document.querySelector<HTMLElement>('#chat-drawer [aria-label="Close menu"]')?.focus());
}

function closeDrawer(restoreFocus = false) {
  store.setDrawerOpen(false);
  document.body.classList.toggle('drawer-open', false);
  render();
  if (restoreFocus) queueMicrotask(() => document.querySelector<HTMLElement>('[aria-label="Open menu"]')?.focus());
}

function navigate(next: View, resetTask = true) {
  closeOpenDialogs();
  store.setView(next, { resetTask });
  store.clearFeedback();
  location.hash = next === 'Chat' ? '' : next;
  document.body.classList.toggle('drawer-open', false);
  render();
  window.scrollTo({ top: 0 });
}

const jumpToAiSettings = () => { store.setSettingsTab('ai', 'ai'); navigate('Settings'); };
const jumpToUsageSettings = () => { store.setSettingsTab('usage', 'usage'); navigate('Settings'); };
const createQuickConversation = () => { store.setDrawerOpen(false); closeOpenDialogs(); store.startNewChat(); navigate('Chat'); };
const triggerSync = () => void perform('sync.now', {}, undefined, store.workspace?.app.mode === 'demo' ? 'Demo sync complete. Sample data only.' : 'Sync requested.');
const openTaskInTasksView = (taskId: string) => { store.setSelectedTask(taskId); navigate('Tasks', false); };

function approvalCtx(): ApprovalControllerContext {
  return {
    store,
    state: store.workspace!,
    isBusy,
    perform,
    accountName,
    calendarName,
    onConfirmReply: confirmReply,
    onNavigate: navigate,
    onShowError: showError,
    onShowToast: showToast,
    onRerender: () => render(),
  };
}

function agentStreamDeps(): AgentStreamServiceDeps {
  return {
    store,
    isEdgeMode,
    isBrowserOnline,
    getAllowedConnectionIds: (conv, s) => getAllowedConnectionIds(conv, s, store.chat.accountOverrides),
    deriveChatTitle,
    persistLiveStateSnapshot,
    handleUnauthenticated,
    renderPendingActionCard: act => renderPendingActionCard(act, approvalCtx()),
    perform,
    showError,
    showToast,
    render,
  };
}

const threadDialogDeps = () => ({ store, isBusy, openModal: modal, persistLiveStateSnapshot, showToast, render });

function triggerCommandPalette(): void {
  const s = store.workspace;
  if (!s) return;
  closeActiveComposerOverlay();
  openCommandPalette({
    state: { ...s, conversations: visibleConversations(store, s).map(c => ({ ...c, title: getChatDisplayTitle(store, c) })) },
    activeView: store.navigation.view === 'Settings' && store.navigation.settingsTab === 'usage' ? 'Settings:usage' : store.navigation.view,
    isDark: getTheme() === 'dark',
    onNavigate: target => navigate(target as View),
    onSelectChat: id => { store.selectChat(id, { scrollToBottom: true }); navigate('Chat'); },
    onNewChat: createQuickConversation,
    onToggleTheme: () => { applyTheme(getTheme() === 'dark' ? 'light' : 'dark'); render(); },
    onOpenDraft: draftId => { store.selectDraft(draftId); store.setMobileDraftOpen(true); navigate('Replies'); },
    onRunRoutine: routineId => {
      const r = getRoutinesList(s).find(item => item.id === routineId);
      if (!r) { navigate('Routines'); return; }
      navigate('Routines');
      void perform(
        'routine.runNow',
        { id: r.id },
        value => {
          const val = value as { routine?: ScheduledRoutine; message?: ChatMessage } | undefined;
          const convId = val?.routine?.conversationId || val?.message?.conversationId;
          if (convId) {
            store.selectChat(convId);
            store.setNotice(`Ran "${r.title}". Review results in Ask AI.`, {
              label: 'Open in Ask AI',
              run: () => { store.selectChat(convId); navigate('Chat'); },
            });
          }
        },
        `Ran "${r.title}". Review results in Ask AI.`
      );
    },
    onOpenSettingsTab: tab => {
      const nextTab = (tab as SettingsTab) || 'usage';
      store.setSettingsTab(nextTab, nextTab === 'usage' ? 'usage' : undefined);
      navigate('Settings');
    },
  });
}

function openMobilePulseForState(s: UiState): void {
  openMobilePulseSheet({
    state: s,
    onOpenDraft: draftId => { store.selectDraft(draftId); store.setMobileDraftOpen(true); navigate('Replies'); },
    onApproveDraft: draft => {
      const latest = store.workspace?.drafts.find(d => d.id === draft.id);
      if (!latest) return;
      if (latest.importedUnreviewed) { showToast('Review this imported draft in Drafts before sending.', 'error'); return; }
      if (!latest.userContent.trim() || !latest.body.trim()) { showToast('Add reply content in Drafts before sending.', 'error'); return; }
      confirmReply(latest);
    },
    onOpenTask: taskId => openTaskInTasksView(taskId),
    onNavigate: target => navigate(target as View),
    onDismissSpendAlert: alertId => void perform('ai.usage.alerts.dismiss', alertId ? { alertId } : {}, undefined, 'Spend alert dismissed.'),
  });
}

function buildBootSkeleton(): HTMLElement {
  const wrap = el('div', 'main');
  wrap.setAttribute('aria-busy', 'true');
  wrap.setAttribute('aria-label', 'Loading WorkEnvoy workspace');
  const stack = el('div', 'skeleton-stack');
  stack.dataset.testid = 'boot-skeleton';
  for (let i = 0; i < 3; i += 1) {
    const card = el('div', 'skeleton-card');
    if (i === 0) add(card, el('div', 'skeleton-line is-title'), el('div', 'skeleton-line is-med'), el('div', 'skeleton-line is-pill'));
    else add(card, el('div', 'skeleton-line is-short'), el('div', 'skeleton-line is-long'), el('div', 'skeleton-line is-med'));
    stack.append(card);
  }
  wrap.append(stack);
  return wrap;
}

function buildTopbar(s: UiState, isDesktop: boolean, activeHeading: string): HTMLElement {
  const view = store.navigation.view;
  const topbar = el('header', 'app-topbar');
  const topLeft = el('div', 'app-topbar-left');
  const menuBtn = iconBtn('menu', openDrawer, 'Open menu', 'topbar-icon-btn topbar-menu-btn', 18, true);
  menuBtn.setAttribute('aria-expanded', String(store.navigation.drawerOpen));
  menuBtn.setAttribute('aria-controls', 'chat-drawer');
  const brandBtn = button('', () => navigate('Chat'), 'topbar-brand', undefined, true);
  const orb = el('span', 'topbar-orb');
  orb.append(orbitMark(18));
  add(brandBtn, orb, el('span', 'topbar-brand-name', 'WorkEnvoy'));
  const desktopContextLabel = el(isDesktop ? 'h1' : 'span', 'app-topbar-desktop-label app-topbar-title', activeHeading);
  const offlineSub = el('span', 'app-topbar-subtitle', 'Cached');
  offlineSub.dataset.offlineSub = 'true';
  offlineSub.hidden = isBrowserOnline();
  add(topLeft, menuBtn, brandBtn, desktopContextLabel, isDesktop ? offlineSub : false);

  const topRight = el('div', 'app-topbar-right');
  if (store.notifications.swrSyncing) {
    const syncingBadge = el('span', 'badge swr-sync-badge');
    syncingBadge.dataset.testid = 'swr-syncing-indicator';
    syncingBadge.setAttribute('role', 'status');
    syncingBadge.setAttribute('aria-live', 'polite');
    add(syncingBadge, el('span', 'swr-sync-dot'), el('span', 'swr-sync-label', 'Syncing…'));
    topRight.append(syncingBadge);
  }
  if (!isDesktop) {
    const newChatBtn = button('', createQuickConversation, 'topbar-new-btn', 'New chat');
    add(newChatBtn, icon('plus', 14), el('span', 'topbar-new-label', 'New'));
    add(topRight, newChatBtn, themeToggleBtn('topbar-icon-btn theme-toggle topbar-theme-btn'), iconBtn('settings', () => navigate('Settings'), 'Settings', 'topbar-icon-btn topbar-settings-btn', 16, true));
  } else {
    if (view !== 'Chat' && view !== 'Settings') topRight.append(iconBtn('sync', triggerSync, 'Sync now', 'topbar-icon-btn', 15));
    const cmdkBtn = button('', triggerCommandPalette, 'cmdk-trigger', undefined, true);
    cmdkBtn.title = 'Open command palette (⌘K)';
    cmdkBtn.dataset.testid = 'cmdk-trigger';
    add(cmdkBtn, icon('search', 14), el('span', '', 'Search…'), el('kbd', 'cmdk-trigger-kbd', '⌘K'));
    topRight.append(cmdkBtn);

    if (view === 'Chat') topRight.append(add(button('', createQuickConversation, 'button primary app-topbar-cta'), icon('plus', 14), el('span', '', 'New chat')));
    else if (view === 'Dashboard' || view === 'Tasks') topRight.append(add(button('', () => taskDialog(), 'button primary app-topbar-cta'), icon('plus', 14), el('span', '', 'Quick task')));
    else if (view === 'Routines') topRight.append(add(button('', () => routineDialog(), 'button primary app-topbar-cta'), icon('plus', 14), el('span', '', 'New routine')));
    else if (view === 'Accounts') topRight.append(add(button('', () => connectDialog(), 'button primary app-topbar-cta'), icon('plus', 14), el('span', '', 'Connect account')));
    else if (view === 'Replies') {
      const hasGmailSources = s.sources.some(x => x.type === 'gmail');
      const cta = button(
        '',
        () => {
          if (hasGmailSources) {
            store.setCreateDraftFormOpen(!store.drafts.createDraftFormOpen);
            store.setMobileDraftOpen(false);
            render();
          } else {
            store.setComposerDraft(PENDING_NEW_CHAT_KEY, 'Draft a reply to my latest email');
            createQuickConversation();
          }
        },
        'button primary app-topbar-cta'
      );
      add(cta, icon(hasGmailSources ? 'plus' : 'spark', 14), el('span', '', hasGmailSources ? 'New draft' : 'Draft with Ask AI'));
      topRight.append(cta);
    }
  }
  add(topbar, topLeft, topRight);
  return topbar;
}

function renderActiveView(content: HTMLElement, s: UiState, syncInfo: { text: string; warn: boolean }, isDesktop: boolean, showPulseRail: boolean): void {
  switch (store.navigation.view) {
    case 'Dashboard':
      renderDashboardView(content, syncInfo, {
        state: s,
        selectedDay: store.accounts.selectedDay,
        onSetSelectedDay: dayKey => store.setSelectedDay(dayKey),
        onSetTaskFilter: filter => store.setTaskFilter(filter),
        onNavigate: next => navigate(next),
        onJumpToAiSettings: jumpToAiSettings,
        onBriefWithAi: prompt => {
          const aiReady = s.app.mode === 'demo' || (isAiLiveConfigured(s) && s.settings.aiEnabled && s.settings.aiConsent);
          store.startNewChat();
          if (aiReady && isBrowserOnline()) { navigate('Chat'); void submitAgentRun(agentStreamDeps(), prompt); }
          else { store.setComposerDraft(PENDING_NEW_CHAT_KEY, prompt); navigate('Chat'); }
        },
        onOpenTaskInTasksView: openTaskInTasksView,
        onRerender: () => render(),
        greeting: timeOfDayGreeting(),
        calendarName,
        providerLabel,
        dateLabel,
        isBusy,
        perform,
      });
      break;
    case 'Tasks':
      renderTasksView(content, tasksCtx());
      break;
    case 'Chat':
      renderChatView(content, {
        store,
        state: s,
        voice,
        visibleConversations: visibleConversations(store, s),
        getChatDisplayTitle: c => getChatDisplayTitle(store, c),
        timeOfDayGreeting,
        isDesktop,
        isMobileCompact: !isViewportMin(641),
        showPulseRail,
        isBrowserOnline,
        isBusy,
        perform,
        providerLabel,
        dateLabel,
        copyTextSafe,
        renderPendingActionCard: act => renderPendingActionCard(act, approvalCtx()),
        onOpenMobilePulse: openMobilePulseForState,
        onJumpToAiSettings: jumpToAiSettings,
        onJumpToUsageSettings: jumpToUsageSettings,
        onOpenRoutineDialog: prefill => routineDialog(undefined, prefill),
        onNavigate: navigate,
        onAuthorizationResult: authorizationResult,
        onSubmitAgentRun: (text, onDone) => submitAgentRun(agentStreamDeps(), text, onDone),
        onStopActiveAgentRun: () => stopActiveAgentRun({ store, showToast, render }),
        onSaveMessage: (text, onDone) => saveMessageEnsuringChat(agentStreamDeps(), text, onDone),
        onShowError: showError,
        onShowToast: showToast,
        onSetApprovalObserver: obs => { activeApprovalObserver = obs; },
        onRerender: () => render(),
      });
      break;
    case 'Replies':
      renderRepliesView(content, repliesCtx());
      break;
    case 'Routines':
      renderRoutinesView(content, routinesCtx());
      break;
    case 'Accounts':
      renderAccountsView(content, accountsCtx());
      break;
    case 'Routing':
      renderRoutingView(content, {
        state: s,
        selectedRule: store.accounts.selectedRule,
        onSelectRule: ruleId => { store.setSelectedRule(ruleId); render(); },
        isBusy,
        perform,
        showError,
      });
      break;
    case 'Activity':
      renderActivityView(content, { state: s, formatDate: dateLabel });
      break;
    case 'Settings':
      renderSettingsView(content, {
        store,
        state: s,
        isEdgeMode,
        isBrowserOnline,
        isBusy,
        perform,
        accountName,
        providerLabel,
        getConnectedServerHost,
        copyTextSafe,
        onSwitchServer: openSwitchServerDialog,
        onSignOut: signOutWorkspace,
        onAfterDeleteAllData: resetClientSessionAfterRemoval,
        onShowError: showError,
        onShowToast: showToast,
        onRerender: () => render(),
      });
      break;
  }
}

function render() {
  if (activeApprovalObserver) { activeApprovalObserver.disconnect(); activeApprovalObserver = null; }
  const s = store.workspace;
  document.body.classList.toggle('drawer-open', Boolean(s && store.navigation.drawerOpen));

  if (!s) {
    if (store.notifications.problemCode === 'UNAUTHENTICATED') {
      renderAuthScreen(root, {
        store,
        serverHost: getConnectedServerHost(),
        themeToggleBtn,
        onOpenAuthUrl: openExternalAuthUrl,
        onSwitchServer: openSwitchServerDialog,
        isBusy,
      });
      updateOfflineBannerSlot();
      return;
    }
    if (store.notifications.problem) {
      root.replaceChildren(empty('Workspace unavailable', store.notifications.problem, 'alert'));
      const wrap = el('div', 'empty');
      wrap.style.paddingTop = '0';
      const tryActs = el('div', 'form-actions');
      tryActs.style.justifyContent = 'center';
      tryActs.append(button('Try again', () => perform('state.get'), 'button primary', undefined, true));
      if (getNativeBridge()?.isNative?.() && getNativeBridge()?.openServerDialog) {
        tryActs.append(button('Switch server', () => openSwitchServerDialog(), 'button secondary', undefined, true));
      }
      wrap.append(tryActs);
      root.append(wrap);
      return;
    }
    root.replaceChildren(buildBootSkeleton());
    return;
  }

  store.loadLocalChatMeta(s.app.owner);
  const view = store.navigation.view;
  const reviewCount = s.tasks.filter(isReviewTask).length;
  const draftCount = s.drafts.filter(d => d.status === 'draft').length;
  const enabledRoutineCount = getRoutinesList(s).filter(r => r.enabled).length;
  const syncInfo = latestSyncSummary(s, store.notifications.swrSyncing);
  const isChatView = view === 'Chat';
  const isDesktop = isViewportMin(1024);
  const showPulseRail = isViewportMin(1280) && (view === 'Chat' || view === 'Dashboard');
  const activeHeading = view === 'Settings' && store.navigation.settingsTab === 'usage' ? 'Usage & Caps' : VIEW_HEADINGS[view];

  // Preserve scroll & focus state across re-render
  const savedAccountScrollLeft = root.querySelector<HTMLElement>('.account-access-scroll')?.scrollLeft ?? 0;
  const savedStarterScrollLeft = root.querySelector<HTMLElement>('.starter-chips')?.scrollLeft ?? 0;
  const savedRailScrollTop = root.querySelector<HTMLElement>('.haven-rail-scroll')?.scrollTop ?? 0;
  const savedPulseScrollTop = root.querySelector<HTMLElement>('.haven-pulse-rail')?.scrollTop ?? 0;
  const prevChatScroller = root.querySelector<HTMLElement>('.chat-messages');
  const savedChatScrollTop = prevChatScroller?.scrollTop ?? 0;
  const prevChatWasNearBottom = prevChatScroller ? prevChatScroller.scrollHeight - prevChatScroller.scrollTop - prevChatScroller.clientHeight < 64 : true;
  const sameChatAsLast = isChatView && store.chat.lastRenderedChatId === store.chat.selectedChatId;

  const prevActive = document.activeElement as HTMLElement | null;
  let savedFocusKey = '';
  let savedSelStart: number | null = null;
  let savedSelEnd: number | null = null;
  if (prevActive && root.contains(prevActive)) {
    savedFocusKey = prevActive.dataset.focusKey || (prevActive.id ? `#${prevActive.id}` : '');
    if (prevActive instanceof HTMLTextAreaElement || prevActive instanceof HTMLInputElement) {
      try { savedSelStart = prevActive.selectionStart; savedSelEnd = prevActive.selectionEnd; } catch { /* ignore */ }
    }
  }

  root.replaceChildren();
  const shell = el('div', isChatView ? 'shell is-chat' : 'shell');
  const layout = el('div', showPulseRail ? 'haven-layout has-pulse-rail' : 'haven-layout');
  const center = el('div', 'haven-main-col');
  const main = el('main', isChatView ? 'main main-chat' : 'main');

  if (!isChatView && !(view === 'Replies' && store.drafts.mobileDraftOpen)) {
    const viewHead = el('header', 'view-header is-topbar-deduped');
    const viewHeadTitle = el('div', 'view-header-title');
    add(viewHeadTitle, el('p', 'eyebrow', VIEW_EYEBROWS[view]), el('h1', '', activeHeading));
    const actions = el('div', 'top-actions');
    if (view !== 'Settings') {
      const pill = el('span', 'sync-pill');
      add(pill, el('span', `sync-dot ${syncInfo.warn ? 'amber' : ''}`), el('span', '', syncInfo.text));
      add(actions, pill, button('Sync now', triggerSync, 'button secondary'));
      if (view === 'Dashboard') actions.append(add(button('', () => taskDialog(), 'button primary'), icon('plus', 15), el('span', '', 'Quick task')));
    }
    add(viewHead, viewHeadTitle, actions);
    main.append(viewHead);
  }

  const hasNativeDemoBar = Boolean(getNativeBridge()?.isNative?.() && s.app.mode === 'demo');
  if (s.app.mode === 'demo' && !hasNativeDemoBar) {
    main.append(add(el('div', isChatView ? 'demo-banner compact' : 'demo-banner'), badge('DEMO', 'amber'), el('span', '', 'Demo workspace · Sample data only. No connected Google accounts or live sends.')));
  } else if (s.app.mode !== 'demo' && (!s.app.storageReady || s.app.setupRequired.length)) {
    main.append(add(el('div', isChatView ? 'demo-banner compact' : 'demo-banner'), badge('SETUP', 'amber'), el('span', '', s.app.setupRequired.length ? s.app.setupRequired.join(' · ') : 'Application storage is not configured yet')));
  }

  const alerts = el('div');
  alerts.id = 'alerts';
  const content = el('div', isChatView ? 'view-content chat-view-content' : 'view-content');
  add(main, alerts, content);
  renderActiveView(content, s, syncInfo, isDesktop, showPulseRail);

  const navChromeCtx: NavigationChromeContext = {
    store,
    state: s,
    reviewCount,
    draftCount,
    enabledRoutineCount,
    isBusy,
    themeToggleBtn,
    onNavigate: navigate,
    onJumpToUsageSettings: jumpToUsageSettings,
    onCreateQuickConversation: createQuickConversation,
    onCloseDrawer: closeDrawer,
    onRenameChat: c => openRenameChatDialog(c, threadDialogDeps()),
    onDeleteChat: c => openDeleteChatDialog(c, threadDialogDeps()),
    onSwitchServer: openSwitchServerDialog,
    onSignOut: signOutWorkspace,
  };

  add(center, buildTopbar(s, isDesktop, activeHeading), main);
  add(
    layout,
    isDesktop ? buildHavenLeftRail(navChromeCtx) : false,
    center,
    showPulseRail
      ? buildHavenPulseRail({
          store,
          state: s,
          isBusy,
          perform,
          onNavigate: navigate,
          onOpenTask: openTaskInTasksView,
          onConfirmReply: confirmReply,
          onJumpToUsageSettings: jumpToUsageSettings,
          onShowError: showError,
        })
      : false
  );
  const offlineSlot = el('div');
  offlineSlot.id = 'offline-banner-slot';
  offlineSlot.hidden = true;
  const mobileNavSkirt = !isDesktop ? el('div', 'haven-mobile-nav-skirt') : false;
  if (mobileNavSkirt) mobileNavSkirt.setAttribute('aria-hidden', 'true');
  add(shell, offlineSlot, layout, mobileNavSkirt, !isDesktop ? buildHavenMobileNav(view, draftCount, isBusy, navigate) : false);
  if (store.navigation.drawerOpen) shell.append(buildDrawerElement(navChromeCtx));
  root.append(shell);

  // Restore scroll offsets & focus
  const restoreScroll = (sel: string, val: number, prop: 'scrollLeft' | 'scrollTop') => {
    const node = root.querySelector<HTMLElement>(sel);
    if (node && val > 0) node[prop] = val;
  };
  restoreScroll('.account-access-scroll', savedAccountScrollLeft, 'scrollLeft');
  restoreScroll('.starter-chips', savedStarterScrollLeft, 'scrollLeft');
  restoreScroll('.haven-rail-scroll', savedRailScrollTop, 'scrollTop');
  restoreScroll('.haven-pulse-rail', savedPulseScrollTop, 'scrollTop');

  if (isChatView) {
    const nextChatScroller = root.querySelector<HTMLElement>('.chat-messages');
    const shouldScrollBottom = store.chat.pendingScrollToBottom || !sameChatAsLast || prevChatWasNearBottom;
    store.setChatScrollState(store.chat.selectedChatId, false);
    if (nextChatScroller) queueMicrotask(() => { nextChatScroller.scrollTop = shouldScrollBottom ? nextChatScroller.scrollHeight : savedChatScrollTop; });
  } else {
    store.setChatScrollState('', store.chat.pendingScrollToBottom);
  }

  updateOfflineBannerSlot();
  renderAlerts();
  void syncPushStatusFromEdge(store, s, isEdgeMode, isBrowserOnline, render);

  if (savedFocusKey && !store.navigation.drawerOpen) {
    const target = savedFocusKey.startsWith('#') ? document.getElementById(savedFocusKey.slice(1)) : root.querySelector<HTMLElement>(`[data-focus-key="${savedFocusKey}"]`);
    if (target) {
      target.focus({ preventScroll: true });
      if ((target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) && savedSelStart !== null && savedSelEnd !== null) {
        try { target.setSelectionRange(savedSelStart, savedSelEnd); } catch { /* ignore */ }
      }
    }
  }
}

const tasksCtx = () => ({
  state: store.workspace!,
  taskFilter: store.accounts.taskFilter,
  selectedTask: store.accounts.selectedTask,
  onSetTaskFilter: (filter: string) => store.setTaskFilter(filter),
  onSetSelectedTask: (taskId: string) => store.setSelectedTask(taskId),
  onOpenTaskInTasksView: openTaskInTasksView,
  onRerender: () => render(),
  onShowError: showError,
  accountName,
  calendarName,
  dateLabel,
  isBusy,
  perform,
});
const taskDialog = (task?: Task) => openTaskDialog(tasksCtx(), task);

const repliesCtx = () => {
  const s = store.workspace!;
  return {
    state: s,
    selectedDraft: store.drafts.selectedDraftId,
    mobileDraftOpen: store.drafts.mobileDraftOpen,
    createDraftFormOpen: store.drafts.createDraftFormOpen,
    pendingAttention: collectPendingAttentionSummary(s, store),
    onSetSelectedDraft: (id: string) => store.selectDraft(id),
    onSetMobileDraftOpen: (open: boolean) => store.setMobileDraftOpen(open),
    onSetCreateDraftFormOpen: (open: boolean) => store.setCreateDraftFormOpen(open),
    onRerender: () => render(),
    onTriggerSync: triggerSync,
    onDraftWithAi: (seedPrompt: string) => { store.setComposerDraft(PENDING_NEW_CHAT_KEY, seedPrompt); createQuickConversation(); },
    onApproveAgentAction: (action: Parameters<typeof submitAgentActionConfirmation>[1]) =>
      submitAgentActionConfirmation(approvalCtx(), action, true, false),
    onDismissAgentAction: (action: Parameters<typeof submitAgentActionConfirmation>[1]) =>
      submitAgentActionConfirmation(approvalCtx(), action, false, false),
    onOpenChatConversation: (conversationId: string) => { store.selectChat(conversationId, { scrollToBottom: true }); navigate('Chat'); },
    onOpenAccounts: () => navigate('Accounts'),
    onSetNotice: (message: string) => store.setNotice(message),
    onSetProblem: (message: string) => store.setError(normalizeUiError(message)),
    onShowError: showError,
    onShowToast: (message: string) => showToast(message),
    accountName,
    isBusy,
    perform,
  };
};
const confirmReply = (draft: ReplyDraft) => openConfirmReplyDialog(repliesCtx(), draft);

const accountsCtx = () => ({
  state: store.workspace!,
  selectedZohoRegion: store.accounts.selectedZohoRegion,
  onSelectZohoRegion: (region: string) => store.setSelectedZohoRegion(region),
  isBusy,
  perform,
  accountName,
  dateLabel,
  showError,
  copyTextSafe,
});
const authorizationResult = (value: unknown, hintedEmail?: string) => showAuthorizationResult(accountsCtx(), value, hintedEmail);
const connectDialog = (preset?: { email?: string; capabilities?: readonly string[]; workflow?: 'manual' | 'agent' }) =>
  openConnectDialog(accountsCtx(), preset);

const routinesCtx = () => ({
  state: store.workspace!,
  isBusy,
  perform,
  accountName,
  dateLabel,
  onOpenWorkspaceSettings: () => { store.setSettingsTab('workspace'); navigate('Settings'); },
  onOpenChatThread: (conversationId: string) => { store.selectChat(conversationId); navigate('Chat'); },
  onSetNoticeAction: (action: { label: string; run: () => void } | null) => store.setNotice(store.notifications.notice, action),
});
const routineDialog = (existing?: ScheduledRoutine, prefill?: Partial<ScheduledRoutine>) => openRoutineDialog(routinesCtx(), existing, prefill);

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const onBreakpointChange = () => { if (store.workspace) render(); };
  ['(min-width: 641px)', '(max-width: 860px)', '(min-width: 1024px)', '(min-width: 1280px)'].forEach(q =>
    window.matchMedia(q).addEventListener?.('change', onBreakpointChange)
  );
}

window.addEventListener('offline', () => {
  if (reconnectTimer !== null) { window.clearTimeout(reconnectTimer); reconnectTimer = null; }
  store.setOfflineState(true, false);
  updateOfflineBannerSlot();
});

window.addEventListener('online', () => {
  if (reconnectTimer !== null) { window.clearTimeout(reconnectTimer); reconnectTimer = null; }
  const wasOffline = store.notifications.isOffline;
  store.setOfflineState(false, wasOffline);
  if (wasOffline) {
    reconnectTimer = window.setTimeout(() => { store.setOfflineState(false, false); reconnectTimer = null; updateOfflineBannerSlot(); }, 4000);
  }
  updateOfflineBannerSlot();
});

window.addEventListener('hashchange', () => {
  const next = parseHashView(location.hash);
  if (next !== store.navigation.view) {
    closeOpenDialogs();
    store.setView(next, { resetTask: false });
    document.body.classList.toggle('drawer-open', false);
    render();
  }
});

const observedDialogs = new WeakSet<HTMLDialogElement>();
if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
  new MutationObserver(() => {
    document.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach(dlg => {
      if (observedDialogs.has(dlg)) return;
      observedDialogs.add(dlg);
      enhanceDialogAccessibility(dlg, lastDialogTrigger);
    });
  }).observe(document.body, { childList: true });
}

document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
    if (!store.workspace) return;
    e.preventDefault();
    if (document.querySelector('dialog.cmdk-dialog[open]')) { closeOpenDialogs(); return; }
    if (store.navigation.drawerOpen) { store.setDrawerOpen(false); document.body.classList.toggle('drawer-open', false); render(); }
    triggerCommandPalette();
    return;
  }
  const openDialog = document.querySelector<HTMLDialogElement>('dialog[open]');
  if (openDialog) {
    if (e.key === 'Escape') { e.preventDefault(); openDialog.close(); return; }
    trapFocusKeydown(e, openDialog);
    return;
  }
  if (!store.navigation.drawerOpen) return;
  if (e.key === 'Escape') { e.preventDefault(); closeDrawer(true); return; }
  const drawer = document.getElementById('chat-drawer');
  if (drawer) trapFocusKeydown(e, drawer);
});

try { getNativeBridge()?.setThemeMode?.(getTheme()); } catch { /* ignore */ }
bootWorkspace();

try {
  const isAppsScriptFrame =
    Boolean((window as unknown as { google?: { script?: { run?: unknown } } }).google?.script?.run) &&
    !(window as unknown as { __workenvoyEdge?: boolean }).__workenvoyEdge;
  const secureOrigin = location.protocol === 'https:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  if (!isAppsScriptFrame && secureOrigin && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
  }
} catch { /* ignore */ }
