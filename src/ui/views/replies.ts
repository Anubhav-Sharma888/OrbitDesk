// Pure DOM builders for the Reply Drafts view and exact-version send confirmation modal.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function, zero circular imports back to main.ts.

import type { ReplyDraft, UiState } from '../../shared/contracts.js';
import {
  type PerformFn,
  actionButton,
  add,
  area,
  badge,
  check,
  el,
  empty,
  field,
  formSubmitWithBusy,
  openModal,
  panel,
  safeLink,
  select,
} from '../components/dom-helpers.js';
import { icon } from '../icons.js';
import {
  type ConfirmAgentActionItem,
  type PendingAttentionSummary,
  formatAgentToolTitle,
} from './approval-controller.js';

export interface RepliesViewContext {
  state: UiState;
  selectedDraft: string;
  mobileDraftOpen: boolean;
  createDraftFormOpen: boolean;
  pendingAttention?: PendingAttentionSummary;
  onSetSelectedDraft: (id: string) => void;
  onSetMobileDraftOpen: (open: boolean) => void;
  onSetCreateDraftFormOpen: (open: boolean) => void;
  onRerender: () => void;
  onTriggerSync: () => void;
  onDraftWithAi: (seedPrompt: string) => void;
  onApproveAgentAction?: (action: ConfirmAgentActionItem) => void;
  onDismissAgentAction?: (action: ConfirmAgentActionItem) => void;
  onOpenChatConversation?: (conversationId: string) => void;
  onOpenAccounts?: () => void;
  onSetNotice: (message: string) => void;
  onSetProblem: (message: string) => void;
  onShowError: (message: string) => void;
  onShowToast: (message: string) => void;
  accountName: (id: string) => string;
  isBusy: () => boolean;
  perform: PerformFn;
}

export async function computeDraftBodyHash(exact: {
  to: string[];
  subject: string;
  body: string;
}): Promise<string> {
  const canonical = `${exact.to.map(a => a.trim().toLowerCase()).sort().join(',')}\0${exact.subject.trim()}\0${exact.body.replace(/\r\n?/g, '\n').trim()}`;
  const bytes = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function renderPendingAttentionSection(
  ctx: RepliesViewContext,
  mobileDetailOpen: boolean
): HTMLElement | null {
  const summary = ctx.pendingAttention;
  if (!summary) return null;
  const totalCount =
    summary.pendingActions.length +
    summary.attentionDrafts.length +
    summary.reconnectAccounts.length;
  if (totalCount === 0) return null;

  const strip = el(
    'section',
    `panel drafts-attention-strip${mobileDetailOpen ? ' is-mobile-detail-open' : ''}`
  );
  strip.dataset.testid = 'drafts-pending-approvals';
  strip.setAttribute('aria-label', 'Pending Approvals and Needs Attention');

  const head = el('div', 'drafts-attention-head');
  const titleWrap = el('div', 'drafts-attention-title');
  add(
    titleWrap,
    icon('shield', 15),
    el('h2', 'drafts-attention-heading', 'Pending Approvals & Needs Attention'),
    badge(String(totalCount), 'amber')
  );
  head.append(titleWrap);
  strip.append(head);

  const list = el('div', 'drafts-attention-list');

  summary.pendingActions.forEach(item => {
    const row = el('div', 'drafts-attention-row');
    const copy = el('div', 'drafts-attention-copy');
    const isFailed = item.effectiveStatus === 'failed';
    const topLine = el('div', 'drafts-attention-row-top');
    add(
      topLine,
      badge(isFailed ? 'Action failed' : 'Approval needed', isFailed ? 'red' : 'iris'),
      el('strong', '', item.action.title || formatAgentToolTitle(item.action.tool))
    );
    add(
      copy,
      topLine,
      el('span', 'xs muted', item.action.summary || item.action.tool)
    );

    const acts = el('div', 'drafts-attention-actions');
    if (ctx.onApproveAgentAction && !isFailed) {
      acts.append(
        actionButton(
          'Approve',
          () => ctx.onApproveAgentAction?.(item.action),
          ctx.isBusy,
          'button primary compact',
          `Approve ${item.action.title || item.action.tool}`
        )
      );
    }
    if (ctx.onDismissAgentAction) {
      acts.append(
        actionButton(
          'Dismiss',
          () => ctx.onDismissAgentAction?.(item.action),
          ctx.isBusy,
          'button secondary compact',
          `Dismiss ${item.action.title || item.action.tool}`
        )
      );
    }
    if (ctx.onOpenChatConversation && item.conversationId) {
      acts.append(
        actionButton(
          'View in Ask AI',
          () => ctx.onOpenChatConversation?.(item.conversationId),
          ctx.isBusy,
          'text-button',
          undefined,
          true
        )
      );
    }
    add(row, copy, acts);
    list.append(row);
  });

  summary.attentionDrafts.forEach(d => {
    const row = el('div', 'drafts-attention-row');
    const copy = el('div', 'drafts-attention-copy');
    const topLine = el('div', 'drafts-attention-row-top');
    const label =
      d.status === 'unknown'
        ? 'Outcome unknown'
        : d.status === 'failed'
          ? 'Send failed'
          : 'Review imported';
    const tone = d.status === 'unknown' || d.status === 'failed' ? 'red' : 'amber';
    add(topLine, badge(label, tone), el('strong', '', d.subject || '(No subject)'));
    const detail =
      d.status === 'unknown'
        ? 'Check your mailbox before retrying — automatic retry is disabled.'
        : d.status === 'failed'
          ? 'Review recipients and retry from the draft editor.'
          : 'Imported draft requires your explicit review before sending.';
    add(copy, topLine, el('span', 'xs muted', `${ctx.accountName(d.connectionId)} · ${detail}`));

    const acts = el('div', 'drafts-attention-actions');
    acts.append(
      actionButton(
        'Review draft',
        () => {
          ctx.onSetSelectedDraft(d.id);
          ctx.onSetMobileDraftOpen(true);
          ctx.onRerender();
        },
        ctx.isBusy,
        'button secondary compact',
        `Review draft ${d.subject || d.id}`,
        true
      )
    );
    add(row, copy, acts);
    list.append(row);
  });

  summary.reconnectAccounts.forEach(acct => {
    const row = el('div', 'drafts-attention-row');
    const copy = el('div', 'drafts-attention-copy');
    const topLine = el('div', 'drafts-attention-row-top');
    add(
      topLine,
      badge(acct.status === 'blocked' ? 'Blocked' : 'Reconnect', 'amber'),
      el('strong', '', acct.email)
    );
    add(
      copy,
      topLine,
      el('span', 'xs muted', acct.error || 'Reconnect this account to resume syncing and sending.')
    );
    const acts = el('div', 'drafts-attention-actions');
    if (ctx.onOpenAccounts) {
      const fixBtn = actionButton(
        'Fix in Accounts',
        () => ctx.onOpenAccounts?.(),
        ctx.isBusy,
        'button secondary compact',
        undefined,
        true
      );
      fixBtn.title = `Fix ${acct.email} in Accounts`;
      acts.append(fixBtn);
    }
    add(row, copy, acts);
    list.append(row);
  });

  strip.append(list);
  return strip;
}

export function renderRepliesView(host: HTMLElement, ctx: RepliesViewContext): void {
  const s = ctx.state;
  const sources = s.sources.filter(x => x.type === 'gmail');

  const buildCreateDraftForm = () => {
    const create = el('form', 'form-stack source-form');
    const source = select(
      'Message to reply to',
      sources.map(x => ({ value: `${x.connectionId}|${x.id}`, text: x.title }))
    );
    const content = area('Content for new reply', '', 3, 'Write what you want to say…');
    const acts = el('div', 'form-actions');
    add(
      acts,
      formSubmitWithBusy(
        create,
        'Create reply draft',
        () => {
          if (!content.input.value.trim()) {
            ctx.onShowError('Add your reply content before creating a draft.');
            return;
          }
          const [connectionId, sourceId] = source.input.value.split('|');
          ctx.perform(
            'draft.create',
            { sourceId, connectionId, userContent: content.input.value },
            v => {
              ctx.onSetSelectedDraft((v as { id?: string } | undefined)?.id || '');
              ctx.onSetCreateDraftFormOpen(false);
              ctx.onSetMobileDraftOpen(true);
            },
            'Reply draft created.'
          );
        },
        ctx.isBusy,
        'button primary compact'
      ),
      actionButton(
        'Cancel',
        () => {
          ctx.onSetCreateDraftFormOpen(false);
          ctx.onRerender();
        },
        ctx.isBusy,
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
    const attention = renderPendingAttentionSection(ctx, false);
    if (attention) host.append(attention);
    const emptyPanel = panel();
    const emptyBox = empty(
      'No reply drafts yet',
      'Sync Gmail to import messages or ask WorkEnvoy AI to draft a reply for your explicit review.',
      'replies'
    );
    const ctas = el('div', 'form-actions');
    ctas.style.justifyContent = 'center';
    ctas.style.marginTop = '14px';
    const syncBtn = actionButton('Sync Gmail', ctx.onTriggerSync, ctx.isBusy, 'button primary');
    const askAiBtn = actionButton(
      '',
      () => ctx.onDraftWithAi('Draft a reply to my latest email'),
      ctx.isBusy,
      'button secondary',
      'Draft with Ask AI',
      true
    );
    add(askAiBtn, icon('spark', 14), el('span', '', 'Draft with Ask AI'));
    add(ctas, syncBtn, askAiBtn);
    if (sources.length) {
      ctas.append(
        actionButton(
          ctx.createDraftFormOpen ? 'Hide new draft' : '+ New draft',
          () => {
            ctx.onSetCreateDraftFormOpen(!ctx.createDraftFormOpen);
            ctx.onRerender();
          },
          ctx.isBusy,
          'button secondary mobile-only-cta',
          undefined,
          true
        )
      );
    }
    emptyBox.append(ctas);
    emptyPanel.append(emptyBox);
    if (sources.length && ctx.createDraftFormOpen) {
      emptyPanel.append(buildCreateDraftForm());
    }
    host.append(emptyPanel);
    return;
  }

  let currentDraftId = ctx.selectedDraft;
  let detailOpen = ctx.mobileDraftOpen;
  if (!s.drafts.find(d => d.id === currentDraftId)) {
    currentDraftId = s.drafts[0]?.id || '';
    detailOpen = false;
    ctx.onSetSelectedDraft(currentDraftId);
    ctx.onSetMobileDraftOpen(false);
  }
  const draft = s.drafts.find(d => d.id === currentDraftId) || s.drafts[0];
  const attention = renderPendingAttentionSection(ctx, detailOpen);
  if (attention) host.append(attention);
  const shell = el('div', `drafts-shell${detailOpen ? ' is-detail-open' : ''}`);

  // Left Pane: Scannable Drafts List + Collapsible "+ New draft" composer
  const list = panel();
  list.classList.add('drafts-list-pane');
  const listHead = el('div', 'panel-head');
  const listTitleWrap = el('div');
  add(listTitleWrap, el('h2', '', 'Reply drafts'), el('p', 'xs muted', 'Your words. Your final say.'));
  listHead.append(listTitleWrap);
  if (sources.length) {
    listHead.append(
      actionButton(
        ctx.createDraftFormOpen ? 'Close' : '+ New draft',
        () => {
          ctx.onSetCreateDraftFormOpen(!ctx.createDraftFormOpen);
          ctx.onRerender();
        },
        ctx.isBusy,
        'button secondary compact mobile-only-cta',
        ctx.createDraftFormOpen ? 'Close new draft form' : 'Create new draft',
        true
      )
    );
  }
  list.append(listHead);

  if (sources.length && ctx.createDraftFormOpen) {
    list.append(buildCreateDraftForm());
  }

  const dList = el('div', 'list-stack');
  s.drafts.forEach(d => {
    const row = actionButton(
      d.subject || '(No subject)',
      () => {
        ctx.onSetSelectedDraft(d.id);
        ctx.onSetMobileDraftOpen(true);
        ctx.onRerender();
      },
      ctx.isBusy,
      `draft-item ${d.id === currentDraftId ? 'active' : ''}`,
      undefined,
      true
    );
    add(
      row,
      el('span', 'subtle', `${ctx.accountName(d.connectionId)} · v${d.version}`),
      badge(d.status, d.status === 'sent' ? 'teal' : 'purple')
    );
    if (d.importedUnreviewed) row.append(badge('Review imported', 'amber'));
    dList.append(row);
  });
  list.append(dList);
  shell.append(list);

  // Right Pane: Focused Draft Review & Send with Mobile Back Button
  const p = panel();
  p.classList.add('drafts-detail-pane');
  const backBtn = actionButton(
    '',
    () => {
      ctx.onSetMobileDraftOpen(false);
      ctx.onRerender();
    },
    ctx.isBusy,
    'draft-back-btn',
    'Back to Drafts',
    true
  );
  add(backBtn, icon('back', 16), el('span', '', 'Back to Drafts'));
  p.append(backBtn);

  const pHead = el('div', 'panel-head');
  add(pHead, el('h2', '', draft.subject || 'Reply draft'), badge(draft.status, draft.status === 'sent' ? 'teal' : 'purple'));
  add(p, pHead, el('p', 'xs subtle', `From ${ctx.accountName(draft.connectionId)} · Version ${draft.version}`));

  const source = s.sources.find(x => x.id === draft.sourceId && x.connectionId === draft.connectionId);
  if (source) {
    const preview = el('details', 'source-details');
    add(preview, el('summary', '', 'Original message'), el('p', 'prewrap', source.text), safeLink(source.url));
    p.append(preview);
  }

  const locked = ['sent', 'pending', 'unknown'].includes(draft.status);
  const gate = Boolean(draft.importedUnreviewed) && !locked;
  if (draft.status === 'unknown') {
    p.append(
      el(
        'div',
        'alert error',
        'The send outcome is unknown. Check the original mailbox before taking any further action. Automatic retry is disabled.'
      )
    );
  }
  if (draft.status === 'sent') p.append(el('div', 'alert success', 'Sent'));
  if (gate) {
    p.append(
      el(
        'div',
        'alert warn',
        'This reply was imported and has not been reviewed. Check the recipients and content, then confirm below. Sending and rephrasing stay locked until you keep this draft.'
      )
    );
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
  const save = formSubmitWithBusy(
    form,
    'Save draft',
    () =>
      ctx.perform(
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
      ),
    ctx.isBusy
  );
  save.disabled = locked || gate;

  const review = actionButton(
    'Review & send',
    () => {
      if (!content.input.value.trim() || !body.input.value.trim()) {
        ctx.onShowError('Add your reply content and a draft body before sending.');
        return;
      }
      if (
        content.input.value !== draft.userContent ||
        body.input.value !== draft.body ||
        to.input.value !== draft.to.join(', ')
      ) {
        ctx.onShowError('Save your changes before reviewing this exact reply.');
        return;
      }
      openConfirmReplyDialog(ctx, draft);
    },
    ctx.isBusy,
    'button secondary'
  );
  review.disabled = locked || gate;
  add(buttons, save, review);

  if (gate) {
    buttons.append(
      actionButton(
        'Review & keep draft',
        () => {
          const recipients = to.input.value.split(',').map(x => x.trim()).filter(Boolean);
          if (!recipients.length) {
            ctx.onShowError('Add at least one recipient before keeping this draft.');
            return;
          }
          ctx.perform(
            'draft.save',
            { id: draft.id, version: draft.version, to: recipients, body: body.input.value, userContent: content.input.value },
            undefined,
            'Imported draft reviewed and saved. Sending is available again.'
          );
        },
        ctx.isBusy,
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
  const rephrase = actionButton(
    'Rephrase saved draft',
    () =>
      ctx.perform('draft.rephrase', { id: draft.id, version: draft.version, tone: tone.input.value }, value => {
        ctx.onSetNotice(
          'Suggested wording (not saved): ' +
            String((value as { replyText?: string } | undefined)?.replyText ?? '').slice(0, 300)
        );
      }),
    ctx.isBusy,
    'text-button'
  );
  const aiRephraseReady =
    !locked &&
    !gate &&
    Boolean(s.settings.aiConsent) &&
    Boolean(s.settings.aiEnabled) &&
    Boolean(s.app.aiConfigured);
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

  const canQuickRefine =
    !locked &&
    !gate &&
    (draft.body.trim().length > 0 || draft.userContent.trim().length > 0) &&
    (s.app.mode === 'demo' ||
      (Boolean(s.settings.aiEnabled) && Boolean(s.settings.aiConsent) && Boolean(s.app.aiConfigured)));
  const quickRefineBar = el('div', 'draft-refine-bar');
  quickRefineBar.dataset.testid = 'replies-refine-bar';
  quickRefineBar.setAttribute('aria-label', 'Quick draft refinements');
  const quickRefineDefs: ReadonlyArray<{ style: 'shorter' | 'formal' | 'warmer' | 'bullets'; label: string }> = [
    { style: 'shorter', label: 'Shorter' },
    { style: 'formal', label: 'More formal' },
    { style: 'warmer', label: 'Warmer' },
    { style: 'bullets', label: 'Bullets' },
  ];
  for (const def of quickRefineDefs) {
    const chip = actionButton(
      def.label,
      () => {
        void ctx.perform(
          'draft.refine',
          { id: draft.id, version: draft.version, style: def.style },
          undefined,
          `Refined draft (${def.label.toLowerCase()}).`
        );
      },
      ctx.isBusy,
      'draft-refine-chip',
      undefined,
      false
    );
    chip.dataset.testid = `replies-refine-${def.style}`;
    chip.disabled = !canQuickRefine;
    if (!canQuickRefine) {
      chip.title =
        locked || gate
          ? 'Review or unlock this draft before refining.'
          : !(draft.body.trim() || draft.userContent.trim())
            ? 'Add draft text before refining.'
            : 'Enable AI and configure a key in Settings to refine drafts.';
    }
    quickRefineBar.append(chip);
  }

  add(
    form,
    to.wrap,
    content.wrap,
    el('p', 'xs subtle', 'A reply must contain content you supplied. AI suggestions cannot authorize a send.'),
    body.wrap,
    quickRefineBar,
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

export function openConfirmReplyDialog(ctx: RepliesViewContext, draft: ReplyDraft): void {
  const exact = { ...draft, to: [...draft.to] };
  const d = openModal('Confirm this exact reply', ctx.isBusy);
  d.append(
    el(
      'p',
      'muted',
      ctx.state.app.mode === 'demo'
        ? 'Demo action only. No real email will be sent.'
        : `WorkEnvoy sends the exact saved Version ${exact.version} below. Automatic retry on unknown outcomes is disabled.`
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
    el('p', 'small muted', `From: ${ctx.accountName(exact.connectionId)}`),
    el('p', 'small', `To: ${exact.to.join(', ')}`),
    el('h4', '', isReply ? `Re: ${exact.subject.replace(/^Re:\s*/i, '')}` : exact.subject),
    el('p', 'prewrap', exact.body),
    el('p', 'xs subtle', `Thread: ${exact.threadId}`)
  );
  const authorize = check('I authorize this exact message');
  const send = actionButton(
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
          ctx.onShowError(msg);
          ctx.onShowToast(msg);
          return;
        }
        d.close();
        ctx.perform(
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
            ctx.onShowToast(`Email sent to ${recipients}`);
          },
          `Email sent to ${recipients}.`,
          true,
          errMsg => {
            const msg = `Email send failed: ${errMsg || 'Request was rejected.'}`;
            ctx.onSetProblem(msg);
            ctx.onShowToast(msg);
          }
        );
      })();
    },
    ctx.isBusy,
    'button accent-send'
  );
  send.disabled = true;
  authorize.input.addEventListener('change', () => {
    send.disabled = !authorize.input.checked;
  });
  const actions = el('div', 'modal-actions');
  add(actions, actionButton('Cancel', () => d.close(), ctx.isBusy, 'button secondary'), send);
  add(d, box, authorize.wrap, actions);
}
