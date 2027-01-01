// Pending approval actions & confirmation lifecycle controller.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function, zero circular imports back to main.ts.

import type {
  AgentPendingAction,
  AiCurrency,
  AiSpendAlert,
  ConnectionView,
  Due,
  ReplyDraft,
  Task,
  UiState,
} from '../../shared/contracts.js';
import type { AppStore } from '../app/app-state.js';
import { formatWorkspaceDate } from '../app/app-state.js';
import { normalizeUiError } from '../app/ui-error.js';
import { renderConfirmAgentActionBody } from '../components/action-cards.js';
import {
  type MessageWithAgent,
  formatMilestoneText,
  formatSpendAmount,
  getAiUsage,
} from '../components/ai-catalog.js';
import {
  type PerformFn,
  type UiView,
  actionButton,
  add,
  badge,
  el,
  externalActionLink,
  formatEventWindow,
} from '../components/dom-helpers.js';
import { icon, type IconName } from '../icons.js';
import { categoryLabels, isTaskOverdue, taskDateKey } from './tasks.js';

export type ConfirmAgentActionItem = Extract<AgentPendingAction, { kind: 'confirm_agent_action' }>;

export interface PendingAttentionAction {
  action: ConfirmAgentActionItem;
  conversationId: string;
  effectiveStatus: 'pending' | 'failed';
}

export interface PendingAttentionSummary {
  pendingActions: PendingAttentionAction[];
  attentionDrafts: ReplyDraft[];
  reconnectAccounts: ConnectionView[];
}

export interface ApprovalControllerContext {
  store: AppStore;
  state: UiState;
  isBusy: () => boolean;
  perform: PerformFn;
  accountName: (id: string) => string;
  calendarName: (connectionId: string, id: string) => string;
  onConfirmReply: (draft: ReplyDraft) => void;
  onNavigate: (next: UiView) => void;
  onShowError: (message: string) => void;
  onShowToast: (message: string, tone?: 'success' | 'error' | 'info', glyph?: IconName) => void;
  onRerender: () => void;
}

export function formatAgentToolTitle(tool: string): string {
  if (tool === 'schedule_task_create') return 'Create scheduled routine';
  if (tool === 'calendar_upsert_event_live') return 'Save Calendar event';
  return (
    tool
      .split(/[_-]+/)
      .filter(Boolean)
      .map(part => part[0].toUpperCase() + part.slice(1))
      .join(' ') || 'Confirm action'
  );
}

export function resolveConfirmActionStatus(
  action: ConfirmAgentActionItem,
  store: AppStore
): {
  effectiveStatus: 'pending' | 'approved' | 'dismissed' | 'failed';
  isInFlight: boolean;
  isResolved: boolean;
} {
  const localState = store.drafts.confirmedAgentActions.get(action.id);
  const mappedServerStatus: 'pending' | 'approved' | 'dismissed' | 'failed' =
    action.status === 'executed'
      ? 'approved'
      : action.status === 'dismissed'
        ? 'dismissed'
        : action.status === 'failed'
          ? 'failed'
          : 'pending';
  const effectiveStatus: 'pending' | 'approved' | 'dismissed' | 'failed' =
    mappedServerStatus !== 'pending' ? mappedServerStatus : localState?.status || 'pending';
  const isInFlight = localState?.status === 'pending';
  const isResolved = effectiveStatus === 'approved' || effectiveStatus === 'dismissed';
  return { effectiveStatus, isInFlight, isResolved };
}

export function submitAgentActionConfirmation(
  ctx: Pick<ApprovalControllerContext, 'store' | 'perform' | 'onShowToast' | 'onRerender'>,
  action: ConfirmAgentActionItem,
  approve: boolean,
  allowCalendarWrite = false
): void {
  const { store } = ctx;
  const { isInFlight, isResolved } = resolveConfirmActionStatus(action, store);
  if (isInFlight || isResolved) return;

  store.setConfirmedAgentAction(action.id, { status: 'pending', allowCalendarWrite });
  ctx.onRerender();
  void ctx.perform(
    'agent.action.confirm',
    { id: action.id, approve, allowCalendarWrite },
    val => {
      const valObj = val && typeof val === 'object' ? (val as Record<string, unknown>) : undefined;
      const summaryText = typeof valObj?.summary === 'string' ? valObj.summary : undefined;
      store.setConfirmedAgentAction(action.id, {
        status: approve ? 'approved' : 'dismissed',
        allowCalendarWrite,
        ...(summaryText ? { note: summaryText } : {}),
      });
      store.clearPendingCalendarWriteOptIn(action.id);
      ctx.onShowToast(approve ? 'Action approved.' : 'Action dismissed.', approve ? 'success' : 'info');
    },
    approve ? 'Action approved.' : 'Action dismissed.',
    true,
    (errMsg, errCode) => {
      const uiErr = normalizeUiError({ code: errCode, message: errMsg || 'Could not confirm action.' });
      store.setConfirmedAgentAction(action.id, {
        status: 'failed',
        allowCalendarWrite,
        error: uiErr.message,
      });
      store.setError(uiErr);
      ctx.onShowToast(uiErr.message, 'error');
    }
  );
}

/**
 * Collects unresolved confirmation actions, drafts needing attention (failed/unknown/imported),
 * and accounts requiring reconnection for the Drafts view's attention banner.
 */
export function collectPendingAttentionSummary(
  state: UiState,
  store: AppStore
): PendingAttentionSummary {
  const seenActionIds = new Set<string>();
  const pendingActions: PendingAttentionAction[] = [];
  const messages = state.messages as MessageWithAgent[];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg.pendingActions?.length) continue;
    for (const act of msg.pendingActions) {
      if (act.kind !== 'confirm_agent_action' || seenActionIds.has(act.id)) continue;
      seenActionIds.add(act.id);
      const { effectiveStatus } = resolveConfirmActionStatus(act, store);
      if (effectiveStatus === 'pending' || effectiveStatus === 'failed') {
        pendingActions.push({
          action: act,
          conversationId: msg.conversationId,
          effectiveStatus,
        });
      }
    }
  }

  const attentionDrafts = state.drafts.filter(
    d => d.status === 'unknown' || d.status === 'failed' || Boolean(d.importedUnreviewed)
  );
  const reconnectAccounts = state.accounts.filter(
    a => a.status === 'reconnect' || a.status === 'blocked'
  );

  return { pendingActions, attentionDrafts, reconnectAccounts };
}

export function renderPendingActionCard(
  action: AgentPendingAction,
  ctx: ApprovalControllerContext
): HTMLElement {
  const { store } = ctx;

  if (action.kind === 'confirm_agent_action') {
    const isScheduleCreate = action.tool === 'schedule_task_create';
    const isCalendarTool = isScheduleCreate || action.tool.includes('calendar');
    const localState = store.drafts.confirmedAgentActions.get(action.id);
    const { effectiveStatus, isInFlight, isResolved } = resolveConfirmActionStatus(action, store);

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
      : Boolean(store.drafts.pendingCalendarWriteOptIn.get(action.id) ?? false);

    const submitConfirm = (approve: boolean) => {
      const allowCalendarWrite = Boolean(
        approve && isScheduleCreate && (store.drafts.pendingCalendarWriteOptIn.get(action.id) ?? false)
      );
      submitAgentActionConfirmation(ctx, action, approve, allowCalendarWrite);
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
                store.setPendingCalendarWriteOptIn(action.id, nextChecked);
              },
            },
          }
        : {}),
      resolveAccountLabel: id => ctx.accountName(id),
      resolveCalendarLabel: (connId, calId) => ctx.calendarName(connId, calId),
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
      el(
        'span',
        'approval-val break',
        action.calendarSummary || ctx.calendarName(action.connectionId, action.calendarId)
      )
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
    if (action.eventId && store.markCalendarEventToasted(toastKey)) {
      queueMicrotask(() => {
        ctx.onShowToast(`${verb} event: ${action.summary || 'Calendar event'}`, 'success', 'calendar');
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
      el('span', 'xs subtle', 'Read-only tracking — WorkEnvoy never submits coursework.'),
      turnInLink
    );
    card.append(foot);
    return card;
  }

  // confirm_send_draft
  const draft = ctx.state.drafts.find(d => d.id === action.draftId);
  const conn = draft ? ctx.state.accounts.find(a => a.id === draft.connectionId) : undefined;
  const prov = (conn?.provider ?? (draft?.connectionId.startsWith('m_') ? 'microsoft' : draft?.connectionId.startsWith('zoho') ? 'zoho' : 'google')).toLowerCase();
  const providerLabel =
    prov === 'microsoft' ? 'Outlook · M365' : prov === 'zoho' ? 'Zoho Mail' : 'Gmail';
  const providerTone =
    prov === 'microsoft' ? 'blue' : prov === 'zoho' ? 'iris' : 'teal';
  const cardTitle =
    prov === 'microsoft'
      ? 'Outlook draft ready for review'
      : prov === 'zoho'
        ? 'Zoho draft ready for review'
        : conn
          ? 'Gmail draft ready for review'
          : 'Email draft ready for review';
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
    draft?.status === 'sent' ? 'teal' : draft?.status === 'unknown' ? 'red' : 'amber';
  const card = el('div', 'approval-card');
  card.dataset.pendingApproval = locked ? 'false' : 'true';
  const head = el('div', 'approval-head');
  const tile = el('div', 'cat-tile sm approval-icon');
  tile.append(icon('shield', 15));
  const headCopy = el('div', 'approval-head-copy');
  add(
    headCopy,
    el('p', 'eyebrow amber', 'Human approval required'),
    el('h4', 'approval-title', cardTitle)
  );
  add(head, tile, headCopy, badge(statusLabel, statusTone));

  const meta = el('div', 'approval-meta');
  if (conn) {
    const fromRow = el('div', 'approval-row');
    fromRow.dataset.testid = 'approval-from-row';
    const fromVal = el('span', 'approval-val break approval-from-val');
    add(fromVal, el('span', '', conn.email), badge(providerLabel, providerTone));
    add(fromRow, el('span', 'approval-label', 'From'), fromVal);
    meta.append(fromRow);
  }
  const toRow = el('div', 'approval-row');
  add(
    toRow,
    el('span', 'approval-label', 'To'),
    el('span', 'approval-val break', action.to.join(', ') || 'No recipients')
  );
  const subjRow = el('div', 'approval-row');
  add(
    subjRow,
    el('span', 'approval-label', 'Subject'),
    el('span', 'approval-val break', action.subject || '(No subject)')
  );
  add(meta, toRow, subjRow);

  const preview = el(
    'p',
    'approval-preview prewrap',
    (draft?.body?.trim() || action.bodyPreview) || 'Empty draft body — review before sending.'
  );

  let refineBar: HTMLElement | null = null;
  if (!locked && draft && !draft.importedUnreviewed && (draft.body.trim() || draft.userContent.trim())) {
    const canRefine =
      ctx.state.app.mode === 'demo' ||
      (Boolean(ctx.state.settings.aiEnabled) &&
        Boolean(ctx.state.settings.aiConsent) &&
        Boolean(ctx.state.app.aiConfigured));
    refineBar = el('div', 'draft-refine-bar');
    refineBar.dataset.testid = 'draft-refine-bar';
    refineBar.setAttribute('aria-label', 'Quick draft refinements');
    const refineDefs: ReadonlyArray<{ style: 'shorter' | 'formal' | 'warmer' | 'bullets'; label: string }> = [
      { style: 'shorter', label: 'Shorter' },
      { style: 'formal', label: 'More formal' },
      { style: 'warmer', label: 'Warmer' },
      { style: 'bullets', label: 'Bullets' },
    ];
    for (const def of refineDefs) {
      const chip = actionButton(
        def.label,
        () => {
          const latestDraft = store.workspace?.drafts.find(d => d.id === action.draftId);
          if (!latestDraft) return;
          void ctx.perform(
            'draft.refine',
            { id: latestDraft.id, version: latestDraft.version, style: def.style },
            undefined,
            `Refined draft (${def.label.toLowerCase()}).`
          );
        },
        ctx.isBusy,
        'draft-refine-chip',
        undefined,
        false
      );
      chip.dataset.testid = `draft-refine-${def.style}`;
      chip.disabled = !canRefine;
      if (!canRefine) {
        chip.title = 'Enable AI and configure a key in Settings to refine drafts.';
      }
      refineBar.append(chip);
    }
  }

  const foot = el('div', 'approval-foot');
  const actionButtons = el('div', 'approval-actions');
  const gmailDraftLink = externalActionLink(
    'Open in Gmail Drafts',
    action.gmailDraftUrl || draft?.gmailDraftUrl,
    'button secondary action-link'
  );
  if (gmailDraftLink) actionButtons.append(gmailDraftLink);

  const approveBtn = actionButton(
    '',
    () => {
      const latestDraft = store.workspace?.drafts.find(d => d.id === action.draftId);
      if (!latestDraft) {
        ctx.onShowError('Draft not found in workspace. Open Drafts to refresh.');
        return;
      }
      if (['sent', 'pending', 'unknown'].includes(latestDraft.status)) {
        ctx.onShowError(`This draft is already ${latestDraft.status}.`);
        return;
      }
      if (latestDraft.importedUnreviewed) {
        ctx.onShowError('This imported draft must be reviewed in Drafts before sending.');
        return;
      }
      if (!latestDraft.userContent.trim() || !latestDraft.body.trim()) {
        ctx.onShowError('Draft content or body is empty. Open Drafts to complete it before sending.');
        return;
      }
      ctx.onConfirmReply(latestDraft);
    },
    ctx.isBusy,
    'button accent-send',
    'Approve & Send'
  );
  add(approveBtn, icon('shield', 14), el('span', '', 'Approve & Send'));
  approveBtn.disabled = locked;
  actionButtons.append(approveBtn);

  const editLink = actionButton(
    'Edit in Drafts',
    () => {
      store.selectDraft(action.draftId);
      store.setMobileDraftOpen(true);
      ctx.onNavigate('Replies');
    },
    ctx.isBusy,
    'text-button'
  );
  add(foot, editLink, actionButtons);

  if (refineBar) {
    add(card, head, meta, preview, refineBar, foot);
  } else {
    add(card, head, meta, preview, foot);
  }
  return card;
}

export interface PulseRailContext {
  store: AppStore;
  state: UiState;
  isBusy: () => boolean;
  perform: PerformFn;
  onNavigate: (next: UiView) => void;
  onOpenTask: (taskId: string) => void;
  onConfirmReply: (draft: ReplyDraft) => void;
  onJumpToUsageSettings: () => void;
  onShowError: (message: string) => void;
}

function agendaToneForTask(t: Task): { cls: string; tag: string } {
  if (t.kind === 'classroom' || t.sourceRefs.some(r => r.type === 'classroom')) {
    return { cls: 'is-classroom', tag: 'Classroom RO' };
  }
  if (t.sourceRefs.some(r => r.type === 'gmail')) return { cls: 'is-gmail', tag: 'Gmail' };
  if (t.category === 'meeting' || t.category === 'interview' || t.category === 'exam' || t.linkedEvent) {
    return { cls: 'is-calendar', tag: categoryLabels[t.category || 'meeting'] };
  }
  return { cls: 'is-ai', tag: t.category ? categoryLabels[t.category] : 'Task' };
}

function shortDueLabel(due: Due | undefined, timeZone: string): string {
  if (!due || due.kind === 'unknown') return 'No date';
  if (due.kind === 'date') {
    const dt = new Date(`${due.date}T12:00:00Z`);
    if (Number.isNaN(dt.getTime())) return due.date;
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(dt);
  }
  return formatWorkspaceDate(due.at, timeZone);
}

export function buildHavenPulseRail(ctx: PulseRailContext): HTMLElement {
  const { store, state: s } = ctx;
  const btn = (
    text: string,
    action: () => unknown,
    cls = 'button',
    aria?: string,
    allowWhileBusy = false
  ) => actionButton(text, action, ctx.isBusy, cls, aria, allowWhileBusy);

  const rail = el('aside', 'haven-pulse-rail');
  rail.setAttribute('aria-label', 'Today pulse');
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

  const scheduleCard = el('section', 'haven-pulse-card');
  const schedHead = el('div', 'haven-pulse-card-head');
  add(schedHead, el('p', 'eyebrow', 'Upcoming Schedule'), btn('All', () => ctx.onNavigate('Tasks'), 'text-button', undefined, true));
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
      const item = btn(
        '',
        () => ctx.onOpenTask(t.id),
        `haven-agenda-block ${cls}${overdue ? ' is-overdue' : ''}`,
        undefined,
        true
      );
      item.title = `Open task ${t.title}`;
      const metaRow = el('div', 'haven-agenda-meta-row');
      metaRow.append(
        el('span', 'haven-agenda-meta', `${tag} · ${shortDueLabel(t.plannedDue || t.officialDue, s.settings.timeZone)}`)
      );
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

  const unsentDrafts = s.drafts.filter(d => d.status === 'draft');
  const featuredDraft =
    unsentDrafts.find(d => !d.importedUnreviewed && d.userContent.trim() && d.body.trim()) ||
    unsentDrafts[0];
  if (featuredDraft) {
    const activeThreadDraftIds = new Set<string>();
    if (store.navigation.view === 'Chat') {
      if (store.chat.selectedChatId) {
        (s.messages as MessageWithAgent[])
          .filter(m => m.conversationId === store.chat.selectedChatId)
          .forEach(m =>
            (m.pendingActions ?? []).forEach(act => {
              if (act.kind === 'confirm_send_draft') activeThreadDraftIds.add(act.draftId);
            })
          );
      }
      store.agent.streamActions.forEach(act => {
        if (act.kind === 'confirm_send_draft') activeThreadDraftIds.add(act.draftId);
      });
    }
    const isReviewingInChat = activeThreadDraftIds.has(featuredDraft.id);
    const canApprove =
      !featuredDraft.importedUnreviewed &&
      Boolean(featuredDraft.userContent.trim()) &&
      Boolean(featuredDraft.body.trim());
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
      const approveBtn = btn(
        'Approve & Send',
        () => {
          const latest = store.workspace?.drafts.find(d => d.id === featuredDraft.id);
          if (!latest) return;
          if (latest.importedUnreviewed) {
            ctx.onShowError('Review this imported draft in Drafts before sending.');
            return;
          }
          if (!latest.userContent.trim() || !latest.body.trim()) {
            ctx.onShowError('Add reply content in Drafts before sending.');
            return;
          }
          ctx.onConfirmReply(latest);
        },
        'button accent-send compact',
        'Approve & Send'
      );
      approveBtn.disabled = !canApprove;
      acts.append(approveBtn);
    }
    acts.append(
      btn(
        isReviewingInChat ? 'Edit in Drafts' : 'Edit',
        () => {
          store.selectDraft(featuredDraft.id);
          store.setMobileDraftOpen(true);
          ctx.onNavigate('Replies');
        },
        'button secondary compact',
        undefined,
        true
      )
    );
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

  const aiUsage = getAiUsage(s);
  const activeAlerts = Array.isArray(aiUsage?.activeSpendAlerts)
    ? aiUsage.activeSpendAlerts.filter(a => !a.dismissed)
    : [];
  if (activeAlerts.length > 0) {
    const latestAlert: AiSpendAlert = activeAlerts[activeAlerts.length - 1];
    const alertCur: AiCurrency = latestAlert.currency === 'USD' ? 'USD' : 'INR';
    const alertFx = Number.isFinite(latestAlert.inrPerUsd) && latestAlert.inrPerUsd > 0 ? latestAlert.inrPerUsd : 85;
    const milestoneCard = el(
      'section',
      aiUsage?.weeklyCapReached ? 'haven-pulse-card is-alert is-cap' : 'haven-pulse-card is-alert'
    );
    const mHead = el('div', 'haven-pulse-card-head');
    add(
      mHead,
      badge('Spend milestone', aiUsage?.weeklyCapReached ? 'coral' : 'purple'),
      el('span', 'xs subtle', latestAlert.weekKey)
    );
    const msg = `Paid API spend crossed ${formatMilestoneText(latestAlert.milestoneUsd, alertCur, alertFx)} · Weekly total ${formatSpendAmount(latestAlert.spendUsd, alertCur, alertFx)}.`;
    const mActs = el('div', 'haven-pulse-actions');
    add(
      mActs,
      btn('View caps', ctx.onJumpToUsageSettings, 'button secondary compact', undefined, true),
      btn(
        'Dismiss',
        () =>
          ctx.perform(
            'ai.usage.alerts.dismiss',
            activeAlerts.length === 1 ? { alertId: latestAlert.id } : {},
            undefined,
            'Spend alert dismissed.'
          ),
        'button secondary compact'
      )
    );
    add(milestoneCard, mHead, el('p', 'xs', msg), mActs);
    rail.append(milestoneCard);
  }
  return rail;
}
