// SSE agent streaming lifecycle + calm human-friendly progress step mapping.
// Keeps raw tool details expandable while presenting calm progress copy during streaming.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function.

import type { AgentPendingAction, Conversation, UiState } from '../../shared/contracts.js';
import type { AppStore } from '../app/app-state.js';
import { PENDING_NEW_CHAT_KEY } from '../app/app-state.js';
import { normalizeUiError } from '../app/ui-error.js';
import type { ToolTraceLike } from '../components/ai-catalog.js';
import { type PerformFn, add, badge, el } from '../components/dom-helpers.js';
import { appendMarkdownContent } from '../components/markdown.js';
import { call, streamAgent } from '../rpc-client.js';

export interface AgentStreamStep {
  tool: string;
  label: string;
  summary: string;
  status: ToolTraceLike['status'];
}

export interface AgentStreamServiceDeps {
  store: AppStore;
  isEdgeMode: () => boolean;
  isBrowserOnline: () => boolean;
  getAllowedConnectionIds: (conv: Conversation | undefined, s: UiState) => string[];
  deriveChatTitle: (prompt: string) => string;
  persistLiveStateSnapshot: (nextState: UiState | undefined) => void;
  handleUnauthenticated: (message: string) => void;
  renderPendingActionCard: (action: AgentPendingAction) => HTMLElement;
  perform: PerformFn;
  showError: (message: string) => void;
  showToast: (message: string, tone?: 'success' | 'error' | 'info') => void;
  render: () => void;
}

const TOOL_STEP_PATTERNS: Array<{ test: RegExp; label: string }> = [
  { test: /^(gmail|zoho)_create_draft/i, label: 'Preparing draft…' },
  { test: /^draft_create/i, label: 'Preparing draft…' },
  { test: /^(gmail|draft)_send/i, label: 'Preparing send approval…' },
  { test: /^gmail_/i, label: 'Checking Gmail…' },
  { test: /^zoho_/i, label: 'Checking Zoho Mail…' },
  { test: /^calendar_(upsert|create|update|delete|patch)/i, label: 'Preparing Calendar event…' },
  { test: /^calendar_/i, label: 'Checking Calendar…' },
  { test: /^classroom_/i, label: 'Checking Classroom…' },
  { test: /^tasks?_(create|update|complete|delete)/i, label: 'Updating Tasks…' },
  { test: /^tasks?_/i, label: 'Checking Tasks…' },
  { test: /^(drive|docs|sheets|slides)_/i, label: 'Checking Workspace files…' },
  { test: /^contacts_/i, label: 'Checking Contacts…' },
  { test: /^(schedule_task|routine)_/i, label: 'Preparing scheduled routine…' },
  { test: /^route_/i, label: 'Checking routing rules…' },
];

/**
 * Maps a raw backend tool identifier (e.g. `gmail_list_messages`, `calendar_list_events`,
 * `classroom_list_coursework`, `gmail_create_draft`) to a calm, human-friendly progress step.
 */
export function formatToolProgressStep(toolName: string): string {
  const clean = (toolName || '').trim();
  if (!clean) return 'Checking workspace…';
  for (const entry of TOOL_STEP_PATTERNS) {
    if (entry.test.test(clean)) return entry.label;
  }
  const readable = clean
    .replace(/_live$/i, '')
    .split(/[_-]+/)
    .filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1))
    .join(' ');
  return readable ? `Checking ${readable}…` : 'Checking workspace…';
}

export function normalizeStreamTrace(raw: Record<string, unknown>, idx: number): ToolTraceLike {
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

export function toAgentStreamStep(trace: ToolTraceLike): AgentStreamStep {
  return {
    tool: trace.tool,
    label: formatToolProgressStep(trace.tool),
    summary: trace.summary,
    status: trace.status,
  };
}

/**
 * Renders a single calm progress step with expandable raw tool details.
 */
export function buildStreamTraceChip(trace: ToolTraceLike): HTMLElement {
  const step = toAgentStreamStep(trace);
  const tone = trace.status === 'error' ? 'red' : trace.status === 'needs_confirmation' ? 'amber' : 'teal';
  const details = el('details', `stream-step-item status-${trace.status}`);
  const summary = el('summary', 'stream-step-summary');
  const humanText = step.summary
    ? `${step.label.replace(/…$/, '')} · ${step.summary}`
    : step.label;
  const chip = badge(humanText, `${tone} stream-trace-badge`);
  chip.title = `${trace.tool}${trace.summary ? ` · ${trace.summary}` : ''}`;
  summary.append(chip);

  const rawBody = el('div', 'stream-step-raw');
  const toolLine = el('div', 'stream-step-raw-tool', trace.tool);
  let argsJson = '{}';
  try {
    argsJson = JSON.stringify(trace.args ?? {}, null, 2);
  } catch {
    argsJson = '{}';
  }
  add(rawBody, toolLine, el('pre', 'trace-args', argsJson));
  add(details, summary, rawBody);
  return details;
}

export function stopActiveAgentRun(deps: Pick<AgentStreamServiceDeps, 'store' | 'showToast' | 'render'>): void {
  const { store } = deps;
  if (!store.agent.running) return;
  const ctrl = store.agent.abortController;
  if (ctrl) {
    store.agent.abortController = null;
    ctrl.abort();
    return;
  }
  store.finishAgentRun();
  deps.showToast('Stopped generating.', 'info');
  deps.render();
}

export async function submitAgentRun(
  deps: AgentStreamServiceDeps,
  text: string,
  onDone?: () => void
): Promise<void> {
  const { store } = deps;
  const trimmed = text.trim();
  const state = store.workspace;
  if (!trimmed || store.agent.running || !state) return;
  if (!deps.isBrowserOnline()) {
    deps.showToast('Offline — reconnect to ask AI.', 'error');
    return;
  }

  store.chat.pendingScrollToBottom = true;
  let convId = store.chat.selectedChatId;
  if (!convId) {
    store.startAgentRun(trimmed, false, null);
    deps.render();
    try {
      const pendingAllowed = deps.getAllowedConnectionIds(undefined, state);
      const createdRes = await call('conversation.create', { title: deps.deriveChatTitle(trimmed) });
      if (!createdRes.ok) {
        const uiErr = normalizeUiError(createdRes.error);
        if (uiErr.category === 'authentication') {
          deps.handleUnauthenticated(uiErr.message);
        } else {
          store.setError(uiErr);
          deps.showError(uiErr.message);
        }
        store.finishAgentRun();
        deps.render();
        return;
      }
      if (createdRes.state) {
        store.bumpEpoch();
        store.applyWorkspace(createdRes.state);
        deps.persistLiveStateSnapshot(store.workspace);
      }
      const createdId = (createdRes.value as { id?: string } | undefined)?.id || '';
      if (!createdId) {
        deps.showError('Could not start a new chat.');
        store.finishAgentRun();
        deps.render();
        return;
      }
      convId = createdId;
      store.selectChat(createdId);
      if (Object.prototype.hasOwnProperty.call(store.chat.accountOverrides, PENDING_NEW_CHAT_KEY)) {
        store.setChatAccountOverride(createdId, pendingAllowed);
        store.deleteChatAccountOverride(PENDING_NEW_CHAT_KEY);
      }
      store.setComposerDraft(PENDING_NEW_CHAT_KEY, '');
    } catch (err) {
      const uiErr = normalizeUiError(err);
      store.setError(uiErr);
      deps.showError(uiErr.message);
      store.finishAgentRun();
      deps.render();
      return;
    }
  }

  const latestState = store.workspace;
  if (!latestState) return;
  const activeConv = latestState.conversations.find(c => c.id === convId);
  const allowedConnectionIds = deps.getAllowedConnectionIds(activeConv, latestState);
  const payload = { conversationId: convId, text: trimmed, allowedConnectionIds };

  if (deps.isEdgeMode()) {
    const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
    store.startAgentRun(trimmed, true, abortCtrl);
    store.clearFeedback();
    deps.render();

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
      const currentText = store.agent.streamText;
      if (!currentText) {
        textEl.replaceChildren();
        textEl.hidden = true;
        lastRenderedStreamText = '';
        return;
      }
      if (textEl.hidden) textEl.hidden = false;
      textEl.classList.add('is-streaming');
      if (lastRenderedStreamText !== currentText) {
        const scratch = document.createElement('div');
        appendMarkdownContent(scratch, currentText);
        textEl.replaceChildren(...Array.from(scratch.childNodes));
        lastRenderedStreamText = currentText;
      }
      const label = document.getElementById('agent-stream-label');
      if (label && label.textContent !== 'Writing response…') {
        label.textContent = 'Writing response…';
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
            const normalized = normalizeStreamTrace(
              rawTrace as Record<string, unknown>,
              store.agent.streamTraces.length
            );
            const calmLabel = formatToolProgressStep(normalized.tool);
            store.pushAgentStreamTrace(normalized, calmLabel);
            const traceWrap = document.getElementById('agent-stream-traces');
            if (traceWrap) {
              traceWrap.hidden = false;
              traceWrap.append(buildStreamTraceChip(normalized));
              const label = document.getElementById('agent-stream-label');
              if (label && !store.agent.streamText) {
                label.textContent = calmLabel;
              }
              scrollIfNearBottom();
            }
          },
          onDelta: delta => {
            if (!delta) return;
            store.appendAgentStreamText(delta);
            scheduleDeltaFlush();
          },
          onRoundReset: () => {
            cancelPendingDeltaRaf();
            store.resetAgentStreamRound('Writing final response…');
            lastRenderedStreamText = '';
            firstDeltaPainted = false;
            const textEl = document.getElementById('agent-stream-bubble-text');
            if (textEl) {
              textEl.replaceChildren();
              textEl.hidden = true;
            }
            const label = document.getElementById('agent-stream-label');
            if (label) {
              label.textContent = 'Writing final response…';
            }
          },
          onUsage: rawUsage => {
            if (rawUsage && typeof rawUsage === 'object') {
              const u = rawUsage as Record<string, unknown>;
              store.setAgentStreamUsage({
                promptTokens: typeof u.promptTokens === 'number' ? u.promptTokens : 0,
                completionTokens: typeof u.completionTokens === 'number' ? u.completionTokens : 0,
                totalTokens: typeof u.totalTokens === 'number' ? u.totalTokens : 0,
                ...(typeof u.thoughtsTokens === 'number' ? { thoughtsTokens: u.thoughtsTokens } : {}),
              });
            }
          },
          onPendingAction: rawAction => {
            if (!rawAction || typeof rawAction !== 'object') return;
            cancelPendingDeltaRaf();
            if (store.agent.streamText) flushDeltaToDom();
            const act = rawAction as AgentPendingAction;
            store.pushAgentStreamAction(act);
            const actWrap = document.getElementById('agent-stream-actions');
            if (actWrap) {
              actWrap.hidden = false;
              actWrap.append(deps.renderPendingActionCard(act));
              scrollIfNearBottom();
            }
          },
          onDone: () => {
            cancelPendingDeltaRaf();
            if (store.agent.streamText) flushDeltaToDom();
            const textEl = document.getElementById('agent-stream-bubble-text');
            textEl?.classList.remove('is-streaming');
          },
        },
        abortCtrl ? { signal: abortCtrl.signal } : {}
      );
      cancelPendingDeltaRaf();

      if (!streamRes.ok) {
        if (streamRes.state) store.applyWorkspace(streamRes.state);
        const uiErr = normalizeUiError(streamRes.error);
        if (uiErr.code === 'ABORTED') {
          deps.showToast('Stopped generating.', 'info');
          return;
        }
        if (uiErr.category === 'authentication') {
          deps.handleUnauthenticated(uiErr.message);
          return;
        }
        store.setError(uiErr);
        deps.showToast(uiErr.message, 'error');
        return;
      }

      if (streamRes.state) {
        store.bumpEpoch();
        store.applyWorkspace(streamRes.state);
        deps.persistLiveStateSnapshot(store.workspace);
      } else {
        const refreshed = await call('state.get').catch(() => null);
        if (refreshed && refreshed.ok && refreshed.state) {
          store.bumpEpoch();
          store.applyWorkspace(refreshed.state);
          deps.persistLiveStateSnapshot(store.workspace);
        }
      }
      const updatedConv = store.workspace?.conversations.find(c => c.id === convId);
      if (updatedConv && Array.isArray(updatedConv.allowedConnectionIds)) {
        store.deleteChatAccountOverride(convId);
      }
      onDone?.();
    } catch (err) {
      cancelPendingDeltaRaf();
      const uiErr = normalizeUiError(err);
      if (uiErr.code === 'ABORTED') {
        deps.showToast('Stopped generating.', 'info');
        return;
      }
      store.setError(uiErr);
      deps.showToast(uiErr.message, 'error');
    } finally {
      cancelPendingDeltaRaf();
      store.finishAgentRun();
      store.chat.pendingScrollToBottom = true;
      deps.render();
    }
    return;
  }

  // Non-Edge (Apps Script / Demo) synchronous RPC path
  store.startAgentRun(trimmed, false, null);
  deps.render();
  const runPromise = deps.perform(
    'agent.run',
    payload,
    () => {
      const updatedConv = store.workspace?.conversations.find(c => c.id === convId);
      if (updatedConv && Array.isArray(updatedConv.allowedConnectionIds)) {
        store.deleteChatAccountOverride(convId);
      }
      store.finishAgentRun();
      store.chat.pendingScrollToBottom = true;
      onDone?.();
    },
    '',
    false
  );
  await Promise.resolve(runPromise).finally(() => {
    store.finishAgentRun();
    store.chat.pendingScrollToBottom = true;
    deps.render();
  });
}

export async function saveMessageEnsuringChat(
  deps: Pick<
    AgentStreamServiceDeps,
    | 'store'
    | 'deriveChatTitle'
    | 'persistLiveStateSnapshot'
    | 'handleUnauthenticated'
    | 'perform'
    | 'showError'
    | 'render'
  >,
  text: string,
  onDone?: () => void
): Promise<void> {
  const { store } = deps;
  const trimmed = text.trim();
  if (!trimmed || !store.workspace) return;
  store.chat.pendingScrollToBottom = true;
  let convId = store.chat.selectedChatId;
  if (!convId) {
    try {
      const createdRes = await call('conversation.create', { title: deps.deriveChatTitle(trimmed) });
      if (!createdRes.ok) {
        const uiErr = normalizeUiError(createdRes.error);
        if (uiErr.category === 'authentication') {
          deps.handleUnauthenticated(uiErr.message);
        } else {
          store.setError(uiErr);
          deps.showError(uiErr.message);
        }
        deps.render();
        return;
      }
      if (createdRes.state) {
        store.bumpEpoch();
        store.applyWorkspace(createdRes.state);
        deps.persistLiveStateSnapshot(store.workspace);
      }
      const createdId = (createdRes.value as { id?: string } | undefined)?.id || '';
      if (!createdId) {
        deps.showError('Could not start a new chat.');
        deps.render();
        return;
      }
      convId = createdId;
      store.selectChat(createdId);
      store.setComposerDraft(PENDING_NEW_CHAT_KEY, '');
    } catch (err) {
      const uiErr = normalizeUiError(err);
      store.setError(uiErr);
      deps.showError(uiErr.message);
      deps.render();
      return;
    }
  }
  await Promise.resolve(
    deps.perform('message.append', { conversationId: convId, text: trimmed }, onDone, 'Message saved.')
  );
}
