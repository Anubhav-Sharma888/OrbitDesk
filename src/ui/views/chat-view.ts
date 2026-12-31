// Chat view rendering, message list, tool traces, voice dictation, and composer interactions.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function, zero circular imports back to main.ts.

import type {
  AgentPendingAction,
  AiCurrency,
  AiSpendAlert,
  Conversation,
  ScheduledRoutine,
  UiState,
} from '../../shared/contracts.js';
import type { AppStore } from '../app/app-state.js';
import { PENDING_NEW_CHAT_KEY } from '../app/app-state.js';
import {
  AGENT_STARTER_PROMPTS,
  type AiUsageSummaryLike,
  type MessageWithAgent,
  type ToolTraceLike,
  agentStatusSummary,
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
  shortModelLabel,
} from '../components/ai-catalog.js';
import {
  openAccountsPopover,
  openPromptsPopover,
  renderAccountsPopoverTrigger,
} from '../components/composer-popovers.js';
import {
  type PerformFn,
  type UiView,
  actionButton,
  actionIconBtn,
  add,
  area,
  badge,
  el,
  field,
  formatCount,
  formSubmitWithBusy,
} from '../components/dom-helpers.js';
import { appendMarkdownContent } from '../components/markdown.js';
import { buildChatUsagePill as renderChatUsagePill, createUsageRingSvg } from '../components/usage-ring.js';
import {
  VOICE_INACTIVITY_TIMEOUT_MS,
  appendFormattedTranscript,
  formatVoiceTranscript,
} from '../components/voice-format.js';
import { icon, orbitMark, type IconName } from '../icons.js';
import { call, getNativeBridge } from '../rpc-client.js';
import { buildStreamTraceChip } from '../services/agent-stream.js';
import { getZohoAccountRegion, isZohoAccount } from './accounts.js';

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

export interface VoiceController {
  isListening(): boolean;
  stop(noticeMessage?: string): void;
  start(
    ctor: SpeechRecognitionCtor,
    chatDraftKey: string,
    textarea: HTMLTextAreaElement,
    onDraftChange: (key: string, value: string) => void
  ): void;
}

export interface ChatViewContext {
  store: AppStore;
  state: UiState;
  voice: VoiceController;
  visibleConversations: Conversation[];
  getChatDisplayTitle: (conv: Conversation) => string;
  timeOfDayGreeting: () => string;
  isDesktop: boolean;
  isMobileCompact: boolean;
  showPulseRail: boolean;
  isBrowserOnline: () => boolean;
  isBusy: () => boolean;
  perform: PerformFn;
  providerLabel: (id?: string) => string;
  dateLabel: (iso: string) => string;
  copyTextSafe: (text: string, onSuccess: () => void, fallbackMsg: string) => void;
  renderPendingActionCard: (action: AgentPendingAction) => HTMLElement;
  onOpenMobilePulse: (s: UiState) => void;
  onJumpToAiSettings: () => void;
  onJumpToUsageSettings: () => void;
  onOpenRoutineDialog: (prefill: Partial<ScheduledRoutine>) => void;
  onNavigate: (next: UiView) => void;
  onAuthorizationResult: (value: unknown, hintedEmail?: string) => void;
  onSubmitAgentRun: (text: string, onDone?: () => void) => Promise<void> | void;
  onStopActiveAgentRun: () => void;
  onSaveMessage: (text: string, onDone?: () => void) => Promise<void> | void;
  onShowError: (message: string) => void;
  onShowToast: (message: string, tone?: 'success' | 'error' | 'info') => void;
  onSetApprovalObserver: (obs: IntersectionObserver | null) => void;
  onRerender: () => void;
}

export function isViewportMin(widthPx: number): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(min-width: ${widthPx}px)`).matches;
  }
  return window.innerWidth >= widthPx;
}

export function autoGrowComposer(ta: HTMLTextAreaElement): void {
  ta.style.height = 'auto';
  const minH = isViewportMin(641) ? 44 : 38;
  const maxH = 180;
  const next = Math.min(maxH, Math.max(minH, ta.scrollHeight));
  ta.style.height = `${next}px`;
  ta.style.overflowY = ta.scrollHeight > maxH ? 'auto' : 'hidden';
}

export function syncComposerSendButtonInDom(isBrowserOnline: () => boolean): void {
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

export function createVoiceController(deps: {
  isBrowserOnline: () => boolean;
  showToast: (message: string, tone?: 'success' | 'error' | 'info') => void;
}): VoiceController {
  let activeRecognition: SpeechRecognitionLike | null = null;
  let voiceListening = false;
  let voiceUserWantsListening = false;
  let voiceInactivityTimer: number | null = null;
  let voiceRestartTimer: number | null = null;
  let voiceSessionChatId = '';
  let voiceSessionTextarea: HTMLTextAreaElement | null = null;
  let onDraftChangeCb: ((key: string, value: string) => void) | null = null;

  const clearVoiceTimers = () => {
    if (voiceInactivityTimer !== null) {
      window.clearTimeout(voiceInactivityTimer);
      voiceInactivityTimer = null;
    }
    if (voiceRestartTimer !== null) {
      window.clearTimeout(voiceRestartTimer);
      voiceRestartTimer = null;
    }
  };

  const syncVisual = () => {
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
  };

  const stop = (noticeMessage?: string) => {
    voiceUserWantsListening = false;
    clearVoiceTimers();
    const rec = activeRecognition;
    activeRecognition = null;
    voiceListening = false;
    voiceSessionTextarea = null;
    syncVisual();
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
    if (noticeMessage) deps.showToast(noticeMessage);
  };

  const resetInactivityTimer = () => {
    if (voiceInactivityTimer !== null) {
      window.clearTimeout(voiceInactivityTimer);
      voiceInactivityTimer = null;
    }
    if (!voiceUserWantsListening) return;
    voiceInactivityTimer = window.setTimeout(() => {
      stop('Voice input turned off after 10s of silence.');
    }, VOICE_INACTIVITY_TIMEOUT_MS);
  };

  const launch = (SpeechRec: SpeechRecognitionCtor) => {
    if (!voiceUserWantsListening) return;
    try {
      const rec = new SpeechRec();
      rec.lang =
        typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US';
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
        if (sawActivity) resetInactivityTimer();
        if (!chunks.length) return;
        const liveTa =
          voiceSessionTextarea && voiceSessionTextarea.isConnected
            ? voiceSessionTextarea
            : document.querySelector<HTMLTextAreaElement>(
                '[data-focus-key="chat-composer-textarea"]'
              );
        if (!liveTa) return;
        const rawAdded = chunks.join(' ');
        const formatted = formatVoiceTranscript(rawAdded, liveTa.value);
        if (!formatted) return;
        liveTa.value = appendFormattedTranscript(liveTa.value, formatted);
        onDraftChangeCb?.(voiceSessionChatId, liveTa.value);
        autoGrowComposer(liveTa);
        syncComposerSendButtonInDom(deps.isBrowserOnline);
      };
      rec.onerror = (event: SpeechRecognitionErrorEventLike) => {
        const code = event?.error || '';
        if (code === 'no-speech' && voiceUserWantsListening) return;
        if (code === 'aborted' && !voiceUserWantsListening) return;
        stop(
          code && code !== 'aborted'
            ? code === 'not-allowed' || code === 'service-not-allowed'
              ? 'Microphone permission was denied.'
              : `Voice dictation stopped (${code}).`
            : undefined
        );
      };
      rec.onend = () => {
        if (activeRecognition === rec) activeRecognition = null;
        if (!voiceUserWantsListening) {
          voiceListening = false;
          syncVisual();
          return;
        }
        if (voiceRestartTimer !== null) window.clearTimeout(voiceRestartTimer);
        voiceRestartTimer = window.setTimeout(() => {
          voiceRestartTimer = null;
          if (voiceUserWantsListening) launch(SpeechRec);
        }, 150);
      };
      activeRecognition = rec;
      voiceListening = true;
      syncVisual();
      rec.start();
    } catch {
      stop('Voice dictation could not start on this device.');
    }
  };

  return {
    isListening: () => voiceListening || voiceUserWantsListening,
    stop,
    start(ctor, chatDraftKey, textarea, onDraftChange) {
      voiceUserWantsListening = true;
      voiceSessionChatId = chatDraftKey;
      voiceSessionTextarea = textarea;
      onDraftChangeCb = onDraftChange;
      resetInactivityTimer();
      launch(ctor);
    },
  };
}

export function getAllowedConnectionIds(
  conv: Conversation | undefined,
  s: UiState,
  overrides: Record<string, string[]>
): string[] {
  const activeIds = s.accounts.filter(a => a.status === 'active' && !a.paused).map(a => a.id);
  const activeSet = new Set(activeIds);
  const overrideKey = conv?.id || PENDING_NEW_CHAT_KEY;
  if (Object.prototype.hasOwnProperty.call(overrides, overrideKey)) {
    return overrides[overrideKey].filter(id => activeSet.has(id));
  }
  if (conv && Array.isArray(conv.allowedConnectionIds)) {
    return conv.allowedConnectionIds.filter(id => activeSet.has(id));
  }
  return activeIds;
}

export function renderRichText(text: string): HTMLElement {
  const rootDiv = el('div', 'rich-text');
  appendMarkdownContent(rootDiv, text);
  return rootDiv;
}

export function renderToolTrace(trace: ToolTraceLike): HTMLElement {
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

export function renderToolTraceGroup(traces: ToolTraceLike[]): HTMLElement {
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

export function renderChatView(host: HTMLElement, ctx: ChatViewContext): void {
  const { store, state: s } = ctx;
  const btn = (
    text: string,
    action: () => unknown,
    cls = 'button',
    aria?: string,
    allowWhileBusy = false
  ) => actionButton(text, action, ctx.isBusy, cls, aria, allowWhileBusy);

  const ai = getAiStatus(s);
  const aiCfg = getAiSettings(s);
  const statusInfo = agentStatusSummary(s);
  const hasConfiguredProvider = Boolean(
    ai && Array.isArray(ai.configuredProviders) && ai.configuredProviders.length > 0
  );
  const showActivateBanner =
    s.app.mode === 'live' && hasConfiguredProvider && (!s.settings.aiEnabled || !s.settings.aiConsent);
  const showSetupBanner =
    s.app.mode === 'live' && !hasConfiguredProvider && !isAiLiveConfigured(s);

  const visibleChats = ctx.visibleConversations;
  if (store.chat.selectedChatId && !visibleChats.find(c => c.id === store.chat.selectedChatId)) {
    store.chat.selectedChatId = store.chat.preferNewChat ? '' : visibleChats[0]?.id || '';
  } else if (!store.chat.selectedChatId && !store.chat.preferNewChat) {
    store.chat.selectedChatId = visibleChats[0]?.id || '';
  }
  const selectedChat = store.chat.selectedChatId;
  const activeConversation = selectedChat ? visibleChats.find(c => c.id === selectedChat) : undefined;
  const items = s.messages.filter(m => m.conversationId === selectedChat) as MessageWithAgent[];
  const isEmptyChat = !items.length && !store.agent.running;

  const activeProvider = ai?.provider || aiCfg.aiProvider || 'gemini';
  const activeModel = ai?.model || aiCfg.aiModel || getCatalogEntry(activeProvider, ai).defaultModel || '';

  const main = el('section', isEmptyChat ? 'chat-shell is-empty' : 'chat-shell');

  // Minimal agent context header
  const agentHead = el('div', 'agent-header');
  const headLeft = el('div', 'agent-header-left');
  const botTile = el('div', 'cat-tile sm agent-tile');
  botTile.append(icon('bot', 16));
  const headCopy = el('div', 'agent-header-copy');
  add(
    headCopy,
    el('p', 'eyebrow', 'WorkEnvoy Agent'),
    el(
      'h2',
      'agent-conv-title',
      activeConversation ? ctx.getChatDisplayTitle(activeConversation) : 'New chat'
    )
  );
  add(headLeft, botTile, headCopy);

  const headRight = el('div', 'agent-header-right');
  const aiUsage = getAiUsage(s);
  const activeAlerts = Array.isArray(aiUsage?.activeSpendAlerts)
    ? aiUsage.activeSpendAlerts.filter(a => !a.dismissed)
    : [];
  const pendingDraftsCount = s.drafts.filter(d => d.status === 'draft').length;
  const openTasksCount = s.tasks.filter(t => t.status === 'open').length;

  if (!ctx.showPulseRail && (pendingDraftsCount > 0 || openTasksCount > 0 || activeAlerts.length > 0)) {
    const pulseCount = pendingDraftsCount + openTasksCount;
    const pulseWarn = pendingDraftsCount > 0 || activeAlerts.length > 0;
    const pulseBtn = btn(
      '',
      () => ctx.onOpenMobilePulse(s),
      `agent-compact-pill${pulseWarn ? ' is-warn' : ''}`,
      undefined,
      true
    );
    pulseBtn.title = `Open Today Pulse (${pendingDraftsCount} pending drafts, ${openTasksCount} open tasks)`;
    pulseBtn.dataset.testid = 'mobile-pulse-trigger';
    add(
      pulseBtn,
      icon('bell', 13),
      el('span', '', pulseCount > 0 ? `Pulse · ${pulseCount}` : 'Pulse')
    );
    headRight.append(pulseBtn);
  }

  if (ctx.isMobileCompact) {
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
    const compactPill = btn(
      '',
      () => {
        if (s.app.mode === 'live' && !isAiLiveConfigured(s)) {
          ctx.onJumpToAiSettings();
        } else {
          ctx.onJumpToUsageSettings();
        }
      },
      `agent-compact-pill${isWarn ? ' is-warn' : ''}`,
      undefined,
      true
    );
    compactPill.title = `Model and usage: ${pillText}. Open usage and caps.`;
    compactPill.dataset.testid = 'agent-compact-pill';
    add(compactPill, el('span', `agent-dot dot-${statusInfo.dot}`), el('span', '', pillText));
    headRight.append(compactPill);
  } else {
    if (aiUsage) {
      headRight.append(renderChatUsagePill(aiUsage as AiUsageSummaryLike, ctx.onJumpToUsageSettings, ctx.isBusy));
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

  if (activeAlerts.length > 0) {
    const latestAlert: AiSpendAlert = activeAlerts[activeAlerts.length - 1];
    const alertCur: AiCurrency = latestAlert.currency === 'USD' ? 'USD' : 'INR';
    const alertFx =
      Number.isFinite(latestAlert.inrPerUsd) && latestAlert.inrPerUsd > 0 ? latestAlert.inrPerUsd : 85;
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
      btn('Usage & Caps', ctx.onJumpToUsageSettings, 'button secondary compact', 'Open Usage and Caps settings', true),
      btn(
        'Dismiss',
        () =>
          ctx.perform(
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

  if (showActivateBanner) {
    const activateBanner = el('div', 'ai-activate-banner');
    activateBanner.dataset.testid = 'ai-activate-banner';
    const bTile = el('div', 'cat-tile sm agent-tile');
    bTile.append(icon('spark', 15));
    const bCopy = el('div', 'ai-activate-copy');
    add(
      bCopy,
      el('strong', 'ai-activate-title', 'AI key ready to activate'),
      el('p', 'xs muted', 'Turn on WorkEnvoy Agent with consent to send selected context to your configured provider.')
    );
    const enableBtn = btn(
      'Enable WorkEnvoy Agent',
      () =>
        ctx.perform(
          'settings.save',
          { settings: { ...s.settings, aiEnabled: true, aiConsent: true } },
          undefined,
          'WorkEnvoy Agent enabled.'
        ),
      'button primary'
    );
    add(activateBanner, bTile, bCopy, enableBtn);
    main.append(activateBanner);
  } else if (showSetupBanner) {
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
    const jumpBtn = btn('Configure AI Provider →', ctx.onJumpToAiSettings, 'button secondary');
    add(setupBanner, bTile, bCopy, jumpBtn);
    main.append(setupBanner);
  }

  const messagesWrap = el('div', 'chat-messages-wrap');
  const messages = el('div', 'messages chat-messages');
  messages.setAttribute('aria-label', 'Chat messages');
  messages.setAttribute('aria-live', 'polite');
  messages.setAttribute('aria-relevant', 'additions');
  if (isEmptyChat) {
    const intro = el('div', 'agent-empty');
    add(
      intro,
      el(
        'p',
        'eyebrow quiet-date',
        new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })
      ),
      el('h3', 'quiet-greeting', ctx.timeOfDayGreeting()),
      el(
        'p',
        'muted',
        'Ask across your emails, Classroom assignments, and Calendar — drafts always wait for your approval.'
      )
    );
    messages.append(intro);
  }

  items.forEach((m, idx) => {
    const bubble = el('article', `message ${m.role}`);
    bubble.dataset.role = m.role;
    add(bubble, m.role === 'assistant' ? renderRichText(m.text) : el('p', 'prewrap', m.text));

    if (m.toolTraces?.length) {
      bubble.append(renderToolTraceGroup(m.toolTraces));
    }

    if (m.pendingActions?.length) {
      const actWrap = el('div', 'approval-list');
      m.pendingActions.forEach(act => {
        actWrap.append(ctx.renderPendingActionCard(act));
      });
      bubble.append(actWrap);
    }

    const footer = el('div', 'message-footer');
    const footerMeta = el('div', 'message-footer-meta');
    const metaParts: Node[] = [];
    if (m.role === 'assistant' && m.agentMeta) {
      const modelDiffers =
        (m.agentMeta.provider && m.agentMeta.provider !== activeProvider) ||
        (m.agentMeta.model && activeModel && m.agentMeta.model !== activeModel);
      if (modelDiffers) {
        metaParts.push(el('span', '', `${ctx.providerLabel(m.agentMeta.provider)} · ${m.agentMeta.model}`));
      }
      const totalTokens = m.agentMeta.usage?.totalTokens;
      if (typeof totalTokens === 'number' && Number.isFinite(totalTokens) && totalTokens > 0) {
        metaParts.push(el('span', '', `${formatTokensCompact(totalTokens)} tok`));
      }
    }
    metaParts.push(el('time', '', ctx.dateLabel(m.createdAt)));
    metaParts.forEach((part, pIdx) => {
      if (pIdx > 0) footerMeta.append(el('span', 'message-footer-sep', '·'));
      footerMeta.append(part);
    });

    const footerActions = el('div', 'message-footer-actions');
    const copyBtn = btn(
      '',
      () => {
        ctx.copyTextSafe(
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
    const scheduleBtn = btn(
      '',
      () => {
        const cleanPrompt = sourcePromptText.trim().slice(0, 1500);
        const suggestedTitle = (
          cleanPrompt.split('\n')[0] ||
          (activeConversation ? ctx.getChatDisplayTitle(activeConversation) : 'Scheduled task')
        ).slice(0, 60);
        ctx.onOpenRoutineDialog({
          title: suggestedTitle,
          prompt: cleanPrompt,
          allowedConnectionIds: getAllowedConnectionIds(activeConversation, s, store.chat.accountOverrides),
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

  if (store.agent.running && store.agent.pendingText) {
    const optimistic = el('article', 'message user');
    add(optimistic, el('p', 'prewrap', store.agent.pendingText));
    messages.append(optimistic);

    if (store.agent.streamActive) {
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
        store.agent.streamText
          ? 'Writing response…'
          : store.agent.currentStepLabel || 'Thinking…'
      );
      label.id = 'agent-stream-label';
      add(statusRow, dots, label);

      const traceWrap = el('div', 'stream-trace-strip');
      traceWrap.id = 'agent-stream-traces';
      traceWrap.dataset.testid = 'agent-stream-traces';
      traceWrap.setAttribute('aria-label', 'Live tool activity');
      traceWrap.hidden = store.agent.streamTraces.length === 0;
      store.agent.streamTraces.forEach(tr => traceWrap.append(buildStreamTraceChip(tr)));

      const textEl = el('div', 'rich-text stream-delta-text is-streaming');
      textEl.id = 'agent-stream-bubble-text';
      textEl.setAttribute('aria-live', 'polite');
      textEl.hidden = !store.agent.streamText;
      if (store.agent.streamText) {
        appendMarkdownContent(textEl, store.agent.streamText);
      }

      const actionsWrap = el('div', 'approval-list');
      actionsWrap.id = 'agent-stream-actions';
      actionsWrap.hidden = store.agent.streamActions.length === 0;
      store.agent.streamActions.forEach(act => actionsWrap.append(ctx.renderPendingActionCard(act)));

      add(streaming, statusRow, traceWrap, textEl, actionsWrap);
      messages.append(streaming);
    } else {
      const thinking = el('article', 'message assistant thinking-bubble');
      thinking.setAttribute('role', 'status');
      thinking.setAttribute('aria-live', 'polite');
      const dots = el('span', 'thinking-dots');
      dots.setAttribute('aria-hidden', 'true');
      add(dots, el('span'), el('span'), el('span'));
      add(thinking, dots, el('span', 'thinking-label', 'Thinking…'));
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
      ctx.onSetApprovalObserver(obs);
    } else {
      messages.addEventListener('scroll', checkViaGeometry, { passive: true });
      queueMicrotask(checkViaGeometry);
    }

    messagesWrap.append(jumpPill);
  }

  main.append(messagesWrap);

  // Composer Dock
  const dock = el('div', 'chat-composer-dock');
  const draftKey = selectedChat || PENDING_NEW_CHAT_KEY;
  const agentUnavailable =
    (s.app.mode === 'live' && !isAiLiveConfigured(s)) ||
    (s.app.mode === 'live' && showActivateBanner);
  const hasConversationTurns = items.length >= 2;
  const activeAccounts = s.accounts.filter(a => a.status === 'active' && !a.paused);
  const allowedIdsList = getAllowedConnectionIds(activeConversation, s, store.chat.accountOverrides);
  const allowedIds = new Set(allowedIdsList);

  if (!hasConversationTurns) {
    const startersWrap = el('div', 'starter-chips-wrap');
    const starters = el('div', 'starter-chips');
    starters.setAttribute('aria-label', 'Starter prompts');
    AGENT_STARTER_PROMPTS.forEach(prompt => {
      const chip = btn(
        '',
        () => {
          if (agentUnavailable) {
            if (!showActivateBanner) ctx.onJumpToAiSettings();
            return;
          }
          void ctx.onSubmitAgentRun(prompt);
        },
        'starter-chip',
        prompt
      );
      add(chip, icon('spark', 13, 'chip-icon'), el('span', '', prompt));
      chip.disabled = store.agent.running || agentUnavailable || !ctx.isBrowserOnline();
      starters.append(chip);
    });
    startersWrap.append(starters);
    dock.append(startersWrap);
  }

  if (ctx.isDesktop) {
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
      const chip = btn(
        '',
        () => {
          const cur = getAllowedConnectionIds(activeConversation, s, store.chat.accountOverrides);
          const next = cur.includes(a.id) ? cur.filter(id => id !== a.id) : [...cur, a.id];
          store.setChatAccountOverride(activeConversation?.id || PENDING_NEW_CHAT_KEY, next);
          ctx.onRerender();
        },
        `access-chip ${enabled ? 'active' : 'off'}${isZoho ? ' has-zoho' : ''}`,
        undefined,
        true
      );
      chip.dataset.accountId = a.id;
      chip.dataset.acctIdx = String(idx % 6);
      chip.setAttribute('aria-pressed', String(enabled));
      chip.title = `${a.email}${isZoho ? ' · ZOHO · Draft-only' : ''} (${
        enabled ? 'allowed in this chat' : 'excluded from this chat'
      })`;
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
    pinned.append(btn('+ Add', () => ctx.onNavigate('Accounts'), 'access-chip add-chip', undefined, true));
    add(accessBar, barLabel, scrollWrap, pinned);
    dock.append(accessBar);
  }

  const form = el('form', 'chat-compose');
  const savedDraftText = store.chat.composerDrafts.get(draftKey) ?? '';
  const text = area(
    'Message',
    savedDraftText,
    2,
    'Ask WorkEnvoy to summarize emails, route deadlines, or draft a reply…'
  );
  text.input.required = true;
  text.input.dataset.focusKey = 'chat-composer-textarea';
  text.input.setAttribute('aria-label', 'Ask WorkEnvoy');
  const chatIdForDraft = draftKey;

  const triggerSubmit = () => {
    if (store.agent.running) {
      ctx.onStopActiveAgentRun();
      return;
    }
    if (!text.input.value.trim()) return;
    if (!ctx.isBrowserOnline()) {
      ctx.onShowToast('Offline — reconnect to ask AI.', 'error');
      return;
    }
    ctx.voice.stop();
    if (agentUnavailable) {
      ctx.onShowError(
        showActivateBanner
          ? 'Tap Enable WorkEnvoy Agent above to activate the agent, or tap Save message.'
          : 'Configure your own AI API key in Settings → AI & Keys to run live AI, or tap Save message.'
      );
      return;
    }
    const toSend = text.input.value;
    store.setComposerDraft(chatIdForDraft, '');
    void ctx.onSubmitAgentRun(toSend, () => {
      text.input.value = '';
      autoGrowComposer(text.input);
      syncComposerSendButtonInDom(ctx.isBrowserOnline);
    });
  };

  text.input.addEventListener('input', () => {
    autoGrowComposer(text.input);
    store.setComposerDraft(chatIdForDraft, text.input.value);
    syncComposerSendButtonInDom(ctx.isBrowserOnline);
  });
  queueMicrotask(() => {
    autoGrowComposer(text.input);
    syncComposerSendButtonInDom(ctx.isBrowserOnline);
  });
  text.input.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && text.input.value.trim()) {
      e.preventDefault();
      if (agentUnavailable) {
        const toSave = text.input.value;
        void ctx.onSaveMessage(toSave, () => {
          store.setComposerDraft(chatIdForDraft, '');
          text.input.value = '';
          autoGrowComposer(text.input);
          syncComposerSendButtonInDom(ctx.isBrowserOnline);
        });
        return;
      }
      triggerSubmit();
    }
  });

  const toolbar = el('div', 'compose-toolbar');
  const toolbarLeft = el('div', 'compose-toolbar-left');
  const toolbarRight = el('div', 'compose-toolbar-right');

  const accountsTrigger = renderAccountsPopoverTrigger({
    accounts: s.accounts,
    allowedIds: allowedIdsList,
    disabled: store.agent.running,
    onOpen: anchorEl => {
      let changed = false;
      const overrideKey = activeConversation?.id || PENDING_NEW_CHAT_KEY;
      openAccountsPopover({
        anchorEl,
        accounts: s.accounts,
        allowedIds: getAllowedConnectionIds(activeConversation, s, store.chat.accountOverrides),
        onToggleAccount: (accountId, nextAllowed) => {
          const cur = getAllowedConnectionIds(activeConversation, s, store.chat.accountOverrides);
          const next = nextAllowed
            ? cur.includes(accountId)
              ? cur
              : [...cur, accountId]
            : cur.filter(id => id !== accountId);
          store.setChatAccountOverride(overrideKey, next);
          changed = true;
          const labelSpan = anchorEl.querySelector<HTMLElement>('.compose-accounts-label');
          if (labelSpan) labelSpan.textContent = `Accounts (${next.length}) ▾`;
          const popBadge = document.querySelector<HTMLElement>(
            '[data-testid="accounts-popover"] .badge.teal'
          );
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
        onAddAccount: () => ctx.onNavigate('Accounts'),
        onReconnectAccount: acct => {
          if (isZohoAccount(acct)) {
            location.href = `/oauth/zoho/link?region=${encodeURIComponent(getZohoAccountRegion(acct))}`;
          } else {
            void ctx.perform(
              'account.connect',
              { email: acct.email, capabilities: acct.capabilities, workflow: 'manual' },
              value => ctx.onAuthorizationResult(value, acct.email)
            );
          }
        },
        onClose: () => {
          if (changed) ctx.onRerender();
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
    promptsTrigger.disabled = store.agent.running || agentUnavailable || !ctx.isBrowserOnline();
    add(promptsTrigger, icon('spark', 13), el('span', '', 'Prompts'));
    promptsTrigger.addEventListener('click', () => {
      openPromptsPopover({
        anchorEl: promptsTrigger,
        prompts: AGENT_STARTER_PROMPTS,
        disabled: store.agent.running || agentUnavailable || !ctx.isBrowserOnline(),
        onSelectPrompt: prompt => {
          if (agentUnavailable) {
            if (!showActivateBanner) ctx.onJumpToAiSettings();
            return;
          }
          void ctx.onSubmitAgentRun(prompt);
        },
      });
    });
    toolbarLeft.append(promptsTrigger);
  }

  const offlinePill = el('span', 'compose-offline-pill', 'Offline');
  offlinePill.dataset.testid = 'compose-offline-pill';
  offlinePill.hidden = ctx.isBrowserOnline();
  toolbarRight.append(offlinePill);

  const showSaveMessageBtn = s.app.mode === 'demo' || agentUnavailable;
  if (showSaveMessageBtn) {
    const saveOnly = btn(
      'Save message',
      () => {
        const msg = text.input.value.trim();
        if (!msg) {
          ctx.onShowError('Enter a message first.');
          return;
        }
        void ctx.onSaveMessage(msg, () => {
          store.setComposerDraft(chatIdForDraft, '');
          text.input.value = '';
          autoGrowComposer(text.input);
          syncComposerSendButtonInDom(ctx.isBrowserOnline);
        });
      },
      agentUnavailable ? 'button primary compact' : 'button secondary compact'
    );
    saveOnly.disabled = store.agent.running;
    toolbarRight.append(saveOnly);
  }

  const SpeechRec = getSpeechRecognitionCtor();
  let listeningPill: HTMLButtonElement | null = null;
  const listening = ctx.voice.isListening();
  if (SpeechRec) {
    listeningPill = el('button', 'voice-listening-pill');
    listeningPill.type = 'button';
    listeningPill.dataset.testid = 'voice-listening-pill';
    listeningPill.hidden = !listening;
    listeningPill.style.alignSelf = 'flex-start';
    listeningPill.setAttribute('aria-label', 'Listening — tap to stop voice dictation');
    add(listeningPill, el('span', 'voice-listening-dot'), el('span', '', 'Listening… tap to stop'));
    listeningPill.addEventListener('click', () => ctx.voice.stop());

    const micBtn = el('button', listening ? 'voice-mic-btn is-listening' : 'voice-mic-btn');
    micBtn.type = 'button';
    micBtn.dataset.testid = 'voice-mic-btn';
    micBtn.setAttribute('aria-pressed', String(listening));
    micBtn.setAttribute('aria-label', listening ? 'Stop voice dictation' : 'Dictate message with voice');
    micBtn.title = listening ? 'Stop voice dictation' : 'Dictate message with voice';
    micBtn.disabled = store.agent.running;
    micBtn.append(micIconSvg(16));
    micBtn.addEventListener('click', () => {
      if (ctx.voice.isListening()) {
        ctx.voice.stop();
        return;
      }
      ctx.voice.start(SpeechRec, chatIdForDraft, text.input, (k, val) => {
        store.setComposerDraft(k, val);
      });
    });
    toolbarRight.append(micBtn);
  }

  form.addEventListener('submit', e => {
    e.preventDefault();
    triggerSubmit();
  });

  const sendBtn = el('button', store.agent.running ? 'compose-send-btn is-stop' : 'compose-send-btn');
  sendBtn.dataset.testid = 'compose-send-btn';
  sendBtn.dataset.agentUnavailable = agentUnavailable ? 'true' : 'false';
  if (store.agent.running) {
    sendBtn.type = 'button';
    sendBtn.setAttribute('aria-label', 'Stop generating');
    sendBtn.title = 'Stop generating';
    sendBtn.disabled = false;
    sendBtn.append(icon('stop', 15));
    sendBtn.addEventListener('click', () => ctx.onStopActiveAgentRun());
  } else {
    sendBtn.type = 'submit';
    sendBtn.setAttribute('aria-label', 'Ask AI Agent');
    const hasText = Boolean(savedDraftText.trim());
    const online = ctx.isBrowserOnline();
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

  main.append(dock);
  host.append(main);
}

export function sortConversationsNewestFirst(list: Conversation[]): Conversation[] {
  return [...list].sort((a, b) =>
    (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '')
  );
}

export function getChatDisplayTitle(store: AppStore, conv: Conversation): string {
  return store.chat.localTitleOverrides[conv.id]?.trim() || conv.title || 'Untitled chat';
}

export function visibleConversations(store: AppStore, s: UiState): Conversation[] {
  store.loadLocalChatMeta(s.app.owner);
  return sortConversationsNewestFirst(s.conversations).filter(
    c => !store.chat.hiddenChatIds.has(c.id)
  );
}

export function deriveChatTitle(prompt: string): string {
  const firstLine = prompt.split('\n').map(l => l.trim()).find(Boolean) || '';
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'New chat';
  return collapsed.length > 48 ? `${collapsed.slice(0, 45).trimEnd()}…` : collapsed;
}

export function timeOfDayGreeting(hour = new Date().getHours()): string {
  if (hour >= 5 && hour < 12) return 'Good morning.';
  if (hour >= 12 && hour < 17) return 'Good afternoon.';
  if (hour >= 17) return 'Good evening.';
  return 'Working late.';
}

export interface ChatThreadDialogDeps {
  store: AppStore;
  isBusy: () => boolean;
  openModal: (title: string) => HTMLDialogElement;
  persistLiveStateSnapshot: (nextState: UiState | undefined) => void;
  showToast: (message: string, tone?: 'success' | 'error' | 'info') => void;
  render: () => void;
}

export function openRenameChatDialog(conv: Conversation, deps: ChatThreadDialogDeps): void {
  const { store } = deps;
  const d = deps.openModal('Rename chat');
  const form = el('form', 'form-stack');
  const titleField = field(
    'Chat title',
    'text',
    getChatDisplayTitle(store, conv),
    true,
    'e.g. Midterm study plan'
  );
  titleField.input.maxLength = 120;
  const actions = el('div', 'modal-actions');
  add(
    actions,
    actionButton('Cancel', () => d.close(), deps.isBusy, 'button secondary', undefined, true),
    formSubmitWithBusy(
      form,
      'Save title',
      () => {
        const nextTitle = titleField.input.value.trim();
        if (!nextTitle) {
          deps.showToast('Enter a chat title.', 'error');
          return;
        }
        store.renameLocalChat(conv.id, nextTitle);
        d.close();
        void call('conversation.rename', { id: conv.id, title: nextTitle })
          .then(res => {
            if (res.ok && res.state) {
              store.applyWorkspace(res.state);
              deps.persistLiveStateSnapshot(store.workspace);
            }
          })
          .catch(() => {});
        deps.showToast('Chat renamed.', 'success');
        deps.render();
      },
      deps.isBusy
    )
  );
  add(form, titleField.wrap, actions);
  d.append(form);
  titleField.input.focus();
  titleField.input.select();
}

export function openDeleteChatDialog(conv: Conversation, deps: ChatThreadDialogDeps): void {
  const { store } = deps;
  const d = deps.openModal('Delete this chat?');
  const acts = el('div', 'modal-actions');
  add(
    acts,
    actionButton('Cancel', () => d.close(), deps.isBusy, 'button secondary', undefined, true),
    actionButton(
      'Delete chat',
      () => {
        store.hideLocalChat(conv.id);
        d.close();
        void call('conversation.delete', { id: conv.id })
          .then(res => {
            if (res.ok && res.state) {
              store.applyWorkspace(res.state);
              deps.persistLiveStateSnapshot(store.workspace);
              deps.render();
            }
          })
          .catch(() => {});
        deps.showToast('Chat deleted.', 'success');
        deps.render();
      },
      deps.isBusy,
      'button danger',
      undefined,
      true
    )
  );
  add(
    d,
    el('p', '', getChatDisplayTitle(store, conv)),
    el('p', 'muted', 'This thread will be removed from your recent chats list.'),
    acts
  );
}

export interface NavigationChromeContext {
  store: AppStore;
  state: UiState;
  reviewCount: number;
  draftCount: number;
  enabledRoutineCount: number;
  isBusy: () => boolean;
  themeToggleBtn: (cls: string) => HTMLButtonElement;
  onNavigate: (next: UiView) => void;
  onJumpToUsageSettings: () => void;
  onCreateQuickConversation: () => void;
  onCloseDrawer: (restoreFocus?: boolean) => void;
  onRenameChat: (conv: Conversation) => void;
  onDeleteChat: (conv: Conversation) => void;
  onSwitchServer: () => void;
  onSignOut: () => Promise<void> | void;
}

export function buildHavenLeftRail(ctx: NavigationChromeContext): HTMLElement {
  const { store, state: s, reviewCount, draftCount, enabledRoutineCount } = ctx;
  const nativeBridge = getNativeBridge();
  const view = store.navigation.view;
  const settingsTab = store.navigation.settingsTab;
  const initial = s.app.owner[0]?.toUpperCase() || 'O';
  const btn = (text: string, action: () => unknown, cls = 'button', aria?: string, allowWhileBusy = false) =>
    actionButton(text, action, ctx.isBusy, cls, aria, allowWhileBusy);
  const icoBtn = (name: IconName, action: () => unknown, aria: string, cls = 'icon-button', size = 16) =>
    actionIconBtn(name, action, ctx.isBusy, aria, cls, size, true);

  const rail = el('aside', 'haven-rail');
  rail.setAttribute('aria-label', 'Workspace sidebar');

  const brandLockup = el('div', 'haven-rail-brand');
  const brandBadge = el('span', 'brand-orb');
  brandBadge.append(orbitMark(22));
  const brandCopy = el('div', 'haven-rail-brand-copy');
  add(brandCopy, el('span', 'brand-name', 'WorkEnvoy'), el('span', 'haven-rail-brand-sub', 'Personal Workspace'));
  add(brandLockup, brandBadge, brandCopy);

  const mkItem = (label: string, glyph: IconName, active: boolean, onClick: () => void, count = 0, tone = 'teal', subtle = false) => {
    const b = btn('', onClick, `haven-rail-item${subtle ? ' is-subtle' : ''}${active ? ' active' : ''}`, undefined, true);
    b.append(icon(glyph, subtle ? 15 : 16), el('span', 'haven-rail-item-label', label));
    if (count > 0) {
      const c = badge(String(count), tone);
      c.setAttribute('aria-hidden', 'true');
      b.append(c);
    }
    if (active) b.setAttribute('aria-current', 'page');
    return b;
  };

  const primarySection = el('div', 'haven-rail-section');
  const nav = el('nav', 'haven-rail-nav');
  nav.setAttribute('aria-label', 'Primary navigation');
  add(
    nav,
    mkItem('Today', 'dashboard', view === 'Dashboard', () => ctx.onNavigate('Dashboard')),
    mkItem('Ask AI', 'spark', view === 'Chat', () => ctx.onNavigate('Chat')),
    mkItem('Drafts', 'replies', view === 'Replies', () => ctx.onNavigate('Replies'), draftCount, 'coral'),
    mkItem('Schedule', 'clock', view === 'Routines', () => ctx.onNavigate('Routines'), enabledRoutineCount, 'teal'),
    mkItem('Accounts', 'accounts', view === 'Accounts', () => ctx.onNavigate('Accounts'))
  );
  primarySection.append(nav);

  const secondarySection = el('div', 'haven-rail-section');
  const secondaryNav = el('nav', 'haven-rail-nav');
  secondaryNav.setAttribute('aria-label', 'Workspace tools');
  add(
    secondaryNav,
    mkItem('Task Triage', 'tasks', view === 'Tasks', () => ctx.onNavigate('Tasks'), reviewCount, 'amber', true),
    mkItem('Routing Rules', 'routing', view === 'Routing', () => ctx.onNavigate('Routing'), 0, 'teal', true),
    mkItem('Activity Log', 'activity', view === 'Activity', () => ctx.onNavigate('Activity'), 0, 'teal', true),
    mkItem('Usage & Caps', 'shield', view === 'Settings' && settingsTab === 'usage', ctx.onJumpToUsageSettings, 0, 'teal', true)
  );
  add(secondarySection, el('p', 'eyebrow', 'More'), secondaryNav);

  const recentChats = visibleConversations(store, s).slice(0, 8);
  const chatsSection = el('div', 'haven-rail-section');
  const chatsList = el('div', 'haven-rail-chats');
  if (recentChats.length) {
    recentChats.forEach(c => {
      const displayTitle = getChatDisplayTitle(store, c);
      const isCurrent = view === 'Chat' && c.id === store.chat.selectedChatId;
      const row = el('div', `chat-thread-row ${isCurrent ? 'active' : ''}`.trim());
      const selectBtn = btn(
        displayTitle,
        () => {
          store.selectChat(c.id, { scrollToBottom: true });
          ctx.onNavigate('Chat');
        },
        `haven-rail-chat-item ${isCurrent ? 'active' : ''}`,
        undefined,
        true
      );
      const rowActions = el('div', 'chat-row-actions');
      add(
        rowActions,
        icoBtn('edit', () => ctx.onRenameChat(c), `Rename ${displayTitle}`, 'chat-row-action-btn', 13),
        icoBtn('trash', () => ctx.onDeleteChat(c), `Delete ${displayTitle}`, 'chat-row-action-btn is-danger', 13)
      );
      add(row, selectBtn, rowActions);
      chatsList.append(row);
    });
  } else {
    chatsList.append(el('p', 'xs subtle', 'No chats yet.'));
  }
  add(chatsSection, el('p', 'eyebrow', 'Recent chats'), chatsList);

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
      const stateTag = a.status === 'reconnect' || a.status === 'blocked' ? 'Fix' : a.paused ? 'Paused' : !hasWrite ? 'RO' : '';
      add(row, dot, el('span', 'haven-rail-account-email', a.label || a.email));
      if (stateTag) row.append(el('span', 'xs subtle', stateTag));
      acctsBox.append(row);
    });
  } else {
    acctsBox.append(add(el('div', 'haven-rail-account-row'), el('span', 'xs subtle', 'No accounts connected yet')));
  }
  add(acctsSection, el('p', 'eyebrow', 'Connected Accounts'), acctsBox);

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
        aiUsage.weeklyCapEnabled && aiUsage.weeklyCapAmount != null
          ? `${spent} / ${formatCapAmount(aiUsage.weeklyCapAmount, cur)} wk`
          : `${spent} wk`;
      anchorSub = aiUsage.weeklyCapReached ? 'Cap reached · Tap to review' : 'API budget';
    } else {
      anchorTitle = s.app.mode === 'demo' && !getAiUsage(s) ? 'Daily usage (Demo)' : 'Daily usage';
      anchorVal = `${formatCount(aiUsage.requestsToday)} / ${formatCount(aiUsage.dailyRequestLimit)} req`;
      anchorSub = s.app.mode === 'demo' && !getAiUsage(s) ? 'Sample preview telemetry' : 'Free tier request count';
    }
  }
  const spendAnchor = btn('', ctx.onJumpToUsageSettings, isWarn ? 'haven-spend-anchor is-warn' : 'haven-spend-anchor', undefined, true);
  spendAnchor.title = `AI usage: ${anchorVal}. Open Usage and Caps.`;
  const ringWrap = el('span', 'haven-spend-ring');
  add(ringWrap, createUsageRingSvg(ringPct, 44, 3.4, isWarn), el('span', 'haven-spend-ring-val', formatPctLabel(ringPct)));
  const spendCopy = el('span', 'haven-spend-copy');
  add(spendCopy, el('span', 'haven-spend-title', anchorTitle), el('span', 'haven-spend-val', anchorVal), el('span', 'haven-spend-sub', anchorSub));
  add(spendAnchor, ringWrap, spendCopy);

  const footer = el('div', 'haven-rail-footer');
  const ownerRow = el('div', 'haven-rail-owner');
  const ownerEmail = el('span', 'haven-rail-owner-email', s.app.owner);
  ownerEmail.title = s.app.owner;
  add(ownerRow, el('div', 'owner-avatar', initial), ownerEmail);

  const footActions = el('div', 'haven-rail-footer-actions');
  footActions.append(
    ctx.themeToggleBtn('haven-rail-icon-btn theme-toggle'),
    icoBtn('settings', () => ctx.onNavigate('Settings'), 'Settings', 'haven-rail-icon-btn', 16)
  );
  if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
    footActions.append(icoBtn('server', () => ctx.onSwitchServer(), 'Switch server', 'haven-rail-icon-btn', 16));
  }
  footActions.append(icoBtn('logout', () => void ctx.onSignOut(), 'Sign out', 'haven-rail-icon-btn is-danger', 16));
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

export function buildHavenMobileNav(
  activeView: UiView,
  draftCount: number,
  isBusy: () => boolean,
  onNavigate: (next: UiView) => void
): HTMLElement {
  const nav = el('nav', 'haven-mobile-nav');
  nav.setAttribute('aria-label', 'Quick navigation');
  const tabs: { target: UiView; label: string; glyph: IconName; badgeCount?: number }[] = [
    { target: 'Dashboard', label: 'Today', glyph: 'dashboard' },
    { target: 'Chat', label: 'Ask AI', glyph: 'spark' },
    { target: 'Replies', label: 'Drafts', glyph: 'replies', badgeCount: draftCount },
    { target: 'Routines', label: 'Schedule', glyph: 'clock' },
    { target: 'Accounts', label: 'Accounts', glyph: 'accounts' },
  ];
  tabs.forEach(tab => {
    const active = activeView === tab.target;
    const count = tab.badgeCount || 0;
    const b = actionButton(
      '',
      () => onNavigate(tab.target),
      isBusy,
      `haven-mobile-nav-item ${active ? 'active' : ''}`,
      undefined,
      true
    );
    if (count > 0) b.title = `${tab.label} (${count} pending)`;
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

export function buildDrawerElement(ctx: NavigationChromeContext): HTMLElement {
  const { store, state: s, reviewCount } = ctx;
  const nativeBridge = getNativeBridge();
  const initial = s.app.owner[0]?.toUpperCase() || 'O';
  const isChatView = store.navigation.view === 'Chat';
  const btn = (text: string, action: () => unknown, cls = 'button', aria?: string, allowWhileBusy = false) =>
    actionButton(text, action, ctx.isBusy, cls, aria, allowWhileBusy);
  const icoBtn = (name: IconName, action: () => unknown, aria: string, cls = 'icon-button', size = 16) =>
    actionIconBtn(name, action, ctx.isBusy, aria, cls, size, true);

  const backdrop = el('div', 'drawer-backdrop');
  backdrop.addEventListener('click', e => {
    if (e.target === backdrop) ctx.onCloseDrawer(true);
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
  add(dBrand, dOrb, el('span', 'brand-name', 'WorkEnvoy'));
  add(dHead, dBrand, icoBtn('close', () => ctx.onCloseDrawer(true), 'Close menu', 'icon-button', 16));

  const newChatDrawerBtn = btn(
    '+ New chat',
    () => {
      ctx.onCloseDrawer(false);
      ctx.onCreateQuickConversation();
    },
    'button primary full drawer-new-btn'
  );

  const searchWrap = el('div', 'drawer-search-wrap');
  const searchGlyph = el('span', 'drawer-search-icon');
  searchGlyph.setAttribute('aria-hidden', 'true');
  searchGlyph.append(icon('search', 14));
  const searchInput = el('input', 'drawer-search-input');
  searchInput.type = 'search';
  searchInput.autocomplete = 'off';
  searchInput.placeholder = 'Search recent chats…';
  searchInput.value = store.navigation.drawerSearchQuery;
  searchInput.dataset.testid = 'drawer-search-input';
  searchInput.setAttribute('aria-label', 'Search recent chats');
  const searchClear = icoBtn(
    'close',
    () => {
      store.setDrawerSearchQuery('');
      searchInput.value = '';
      searchClear.hidden = true;
      populateDrawerChats('');
      searchInput.focus();
    },
    'Clear chat search',
    'drawer-search-clear',
    12
  );
  searchClear.hidden = !store.navigation.drawerSearchQuery;
  add(searchWrap, searchGlyph, searchInput, searchClear);

  const drawerBody = el('div', 'drawer-body');
  const convSection = el('div', 'drawer-section');
  convSection.append(el('p', 'eyebrow drawer-eyebrow', 'Recent chats'));
  const convList = el('div', 'drawer-conv-list');
  const allVisibleChats = visibleConversations(store, s);

  const populateDrawerChats = (query: string) => {
    convList.replaceChildren();
    const q = query.trim().toLowerCase();
    const filtered = q
      ? allVisibleChats.filter(c => getChatDisplayTitle(store, c).toLowerCase().includes(q))
      : allVisibleChats;
    filtered.forEach(c => {
      const displayTitle = getChatDisplayTitle(store, c);
      const isCurrent = isChatView && c.id === store.chat.selectedChatId;
      const row = el('div', 'drawer-conv-row');
      const itemBtn = btn(
        displayTitle,
        () => {
          store.selectChat(c.id, { scrollToBottom: true });
          ctx.onNavigate('Chat');
        },
        `drawer-conv-item ${isCurrent ? 'active' : ''}`,
        undefined,
        true
      );
      const actions = el('div', 'chat-row-actions');
      add(
        actions,
        icoBtn('edit', () => ctx.onRenameChat(c), `Rename ${displayTitle}`, 'chat-row-action-btn', 13),
        icoBtn('trash', () => ctx.onDeleteChat(c), `Delete ${displayTitle}`, 'chat-row-action-btn is-danger', 13)
      );
      add(row, itemBtn, actions);
      convList.append(row);
    });
    if (!filtered.length) convList.append(el('p', 'xs subtle', q ? 'No matching chats.' : 'No chats yet.'));
  };

  populateDrawerChats(store.navigation.drawerSearchQuery);
  searchInput.addEventListener('input', () => {
    store.setDrawerSearchQuery(searchInput.value);
    searchClear.hidden = !searchInput.value;
    populateDrawerChats(searchInput.value);
  });
  convSection.append(convList);

  const secondaryNav = el('nav', 'drawer-nav');
  secondaryNav.setAttribute('aria-label', 'Secondary views');
  secondaryNav.append(el('p', 'eyebrow drawer-eyebrow', 'More views'));
  const mkDrawerNavBtn = (label: string, glyph: IconName, active: boolean, onClick: () => void, count = 0, tone = 'amber') => {
    const b = btn('', onClick, `nav-item ${active ? 'active' : ''}`, undefined, true);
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
    mkDrawerNavBtn('Task Triage', 'tasks', store.navigation.view === 'Tasks', () => ctx.onNavigate('Tasks'), reviewCount, 'amber'),
    mkDrawerNavBtn('Routing Rules', 'routing', store.navigation.view === 'Routing', () => ctx.onNavigate('Routing')),
    mkDrawerNavBtn('Activity Log', 'activity', store.navigation.view === 'Activity', () => ctx.onNavigate('Activity')),
    mkDrawerNavBtn(
      'Usage & Caps',
      'shield',
      store.navigation.view === 'Settings' && store.navigation.settingsTab === 'usage',
      () => {
        ctx.onCloseDrawer(false);
        ctx.onJumpToUsageSettings();
      }
    )
  );
  if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
    secondaryNav.append(
      mkDrawerNavBtn('Switch server', 'server', false, () => {
        ctx.onCloseDrawer(false);
        ctx.onSwitchServer();
      })
    );
  }
  add(drawerBody, convSection, secondaryNav);

  const drawerFoot = el('div', 'drawer-foot');
  const footOwner = el('div', 'drawer-foot-owner');
  const footEmail = el('span', 'drawer-foot-email', s.app.owner);
  footEmail.title = s.app.owner;
  add(footOwner, el('div', 'owner-avatar', initial), footEmail);
  const footActions = el('div', 'drawer-foot-actions');
  add(
    footActions,
    ctx.themeToggleBtn('drawer-foot-btn theme-toggle'),
    icoBtn('settings', () => ctx.onNavigate('Settings'), 'Settings', 'drawer-foot-btn', 16),
    icoBtn('logout', () => void ctx.onSignOut(), 'Sign out', 'drawer-foot-btn drawer-signout-btn', 16)
  );
  add(drawerFoot, footOwner, footActions);

  add(drawer, dHead, newChatDrawerBtn, searchWrap, drawerBody, drawerFoot);
  backdrop.append(drawer);
  return backdrop;
}
