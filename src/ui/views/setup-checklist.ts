// Pure DOM builder for the Launch Setup Checklist, Push Alerts, Legal Links,
// Workspace admin_policy_enforced troubleshooting card, and Delete My Data danger zone.
// Zero innerHTML, Haven v3.0 semantic tokens, strict URL validation.

import { safeHttpsUrl } from '../components/markdown.js';
import { icon, type IconName } from '../icons.js';

export interface SetupChecklistContext {
  serverConnected: boolean;
  encryptedStorageReady: boolean;
  accountsLinkedCount: number;
  aiKeyConfigured: boolean;
  scheduledCronActive: boolean;
  pushSupported?: boolean;
  pushEnabled: boolean;
  pushBusy?: boolean;
  deleteBusy?: boolean;
  privacyPath?: string;
  termsPath?: string;
  onTogglePush?: (enable: boolean) => void | Promise<unknown>;
  onSendTestPush?: () => void | Promise<unknown>;
  onDeleteAllData?: () => void | Promise<unknown>;
}

interface ChecklistStepDef {
  id: string;
  label: string;
  detail: string;
  techDetail?: string;
  done: boolean;
  iconName: IconName;
  optional?: boolean;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = '',
  text?: string
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function safeInternalOrHttpsHref(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  return safeHttpsUrl(trimmed) ?? fallback;
}

function openDeleteConfirmationModal(
  onDeleteAllData: (() => void | Promise<unknown>) | undefined,
  onFinished?: () => void
): HTMLDialogElement {
  const dialog = el('dialog', 'modal danger-delete-modal');
  dialog.setAttribute('aria-labelledby', 'delete-data-modal-title');

  const toolbar = el('div', 'section-toolbar');
  const heading = el('h3', 'modal-title', 'Delete all your WorkEnvoy data?');
  heading.id = 'delete-data-modal-title';
  const closeBtn = el('button', 'icon-button modal-close');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close dialog');
  closeBtn.append(icon('close', 16));
  toolbar.append(heading, closeBtn);

  const warning = el(
    'p',
    'muted',
    'This permanently deletes your tasks, drafts, chats, routines, encrypted API keys, account sign-in connections, and session records from this server. Connected Google or Zoho accounts are not deleted at the provider.'
  );

  const form = el('form', 'danger-delete-form');
  const fieldWrap = el('label', 'field');
  const label = el('span', 'field-label', 'Type DELETE to confirm permanent removal');
  const input = el('input');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = 'DELETE';
  input.setAttribute('aria-label', 'Type DELETE to confirm');
  fieldWrap.append(label, input);

  const errBox = el('p', 'modal-error');
  errBox.setAttribute('role', 'alert');
  errBox.hidden = true;

  const actions = el('div', 'modal-actions');
  const cancelBtn = el('button', 'button secondary', 'Cancel');
  cancelBtn.type = 'button';
  const confirmBtn = el('button', 'button danger', 'Permanently Delete My Data');
  confirmBtn.type = 'submit';
  confirmBtn.disabled = true;

  actions.append(cancelBtn, confirmBtn);
  form.append(fieldWrap, errBox, actions);
  dialog.append(toolbar, warning, form);

  let submitting = false;
  const closeDialog = () => {
    if (submitting) return;
    if (dialog.open && typeof dialog.close === 'function') {
      dialog.close();
    }
    dialog.remove();
  };

  closeBtn.addEventListener('click', closeDialog);
  cancelBtn.addEventListener('click', closeDialog);
  dialog.addEventListener('cancel', e => {
    if (submitting) e.preventDefault();
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
  });

  input.addEventListener('input', () => {
    errBox.hidden = true;
    errBox.textContent = '';
    confirmBtn.disabled = submitting || input.value.trim() !== 'DELETE';
  });

  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (submitting || input.value.trim() !== 'DELETE') return;
    if (!onDeleteAllData) {
      closeDialog();
      return;
    }
    submitting = true;
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    closeBtn.disabled = true;
    input.disabled = true;
    confirmBtn.textContent = 'Deleting…';
    errBox.hidden = true;
    errBox.textContent = '';

    try {
      await onDeleteAllData();
      submitting = false;
      onFinished?.();
      if (dialog.open && typeof dialog.close === 'function') {
        dialog.close();
      }
      dialog.remove();
    } catch (err) {
      submitting = false;
      confirmBtn.textContent = 'Permanently Delete My Data';
      confirmBtn.disabled = input.value.trim() !== 'DELETE';
      cancelBtn.disabled = false;
      closeBtn.disabled = false;
      input.disabled = false;
      errBox.textContent =
        err instanceof Error && err.message
          ? err.message
          : 'Could not delete data right now. Please try again.';
      errBox.hidden = false;
    }
  });

  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
  input.focus();
  return dialog;
}

export function renderSetupChecklistCard(ctx: SetupChecklistContext): HTMLElement {
  const section = el('section', 'panel setup-checklist');
  section.setAttribute('aria-label', 'Workspace setup checklist');

  const count = Math.max(0, Math.floor(ctx.accountsLinkedCount));
  const steps: ChecklistStepDef[] = [
    {
      id: 'server',
      label: 'Server Connected',
      detail: ctx.serverConnected
        ? 'Connected to your WorkEnvoy workspace server.'
        : 'Server unreachable or running in offline mode.',
      done: ctx.serverConnected,
      iconName: 'server',
    },
    {
      id: 'storage',
      label: 'Encrypted Storage Ready',
      detail: ctx.encryptedStorageReady
        ? 'Private encrypted workspace storage is ready.'
        : 'Storage or encryption key still needs setup.',
      techDetail: 'Self-hosting: Managed encrypted workspace database with AES-256-GCM per-account key protection.',
      done: ctx.encryptedStorageReady,
      iconName: 'shield',
    },
    {
      id: 'accounts',
      label: 'Accounts Linked',
      detail:
        count > 0
          ? `${count} account${count === 1 ? '' : 's'} connected.`
          : 'Connect a Google or Zoho account to start.',
      done: count > 0,
      iconName: 'accounts',
    },
    {
      id: 'ai',
      label: 'AI Key Configured',
      detail: ctx.aiKeyConfigured
        ? 'Your AI provider key is saved and ready for live answers.'
        : 'Add your own AI provider key in AI settings.',
      techDetail: 'Self-hosting: Personal AI provider keys are stored encrypted in your private vault or server settings.',
      done: ctx.aiKeyConfigured,
      iconName: 'key',
    },
    {
      id: 'cron',
      label: 'Background Schedule',
      detail: ctx.scheduledCronActive
        ? 'Background routines check automatically every 10 minutes.'
        : 'Background automation is currently paused.',
      done: ctx.scheduledCronActive,
      iconName: 'clock',
    },
    {
      id: 'push',
      label: 'Push Alerts',
      detail: ctx.pushEnabled
        ? 'Browser alerts enabled on this device (free).'
        : ctx.pushSupported === false
          ? 'Browser alerts are unavailable in this browser.'
          : 'Optional browser alerts (free) are currently off.',
      done: ctx.pushEnabled,
      iconName: 'bell',
      optional: true,
    },
  ];

  const completedCount = steps.filter(s => s.done).length;
  const allReady = completedCount === steps.length;

  const head = el('div', 'setup-checklist-head');
  const titleWrap = el('div', 'setup-checklist-title');
  titleWrap.append(
    el('p', 'eyebrow', 'Launch Readiness'),
    el('h2', '', 'Setup & Data Controls')
  );
  const progressBadge = el(
    'span',
    `badge ${allReady ? 'teal' : 'amber'} setup-progress-badge`,
    `${completedCount} / ${steps.length} ready`
  );
  head.append(titleWrap, progressBadge);
  section.append(head);

  const list = el('ul', 'setup-checklist-list');
  list.setAttribute('role', 'list');

  for (const step of steps) {
    const item = el('li', step.done ? 'setup-step is-done' : 'setup-step');
    item.dataset.step = step.id;

    const marker = el('span', 'setup-step-marker');
    marker.setAttribute('aria-hidden', 'true');
    marker.append(icon(step.done ? 'check' : step.iconName, 14));

    const body = el('div', 'setup-step-body');
    const row = el('div', 'setup-step-row');
    row.append(el('span', 'setup-step-label', step.label));
    const statusText = step.done ? 'Ready' : step.optional ? 'Optional' : 'Pending';
    const statusTone = step.done ? 'teal' : step.optional ? '' : 'amber';
    row.append(el('span', statusTone ? `badge ${statusTone}` : 'badge', statusText));
    body.append(row, el('p', 'setup-step-detail', step.detail));
    if (step.techDetail) {
      const details = el('details', 'self-host-details');
      details.append(
        el('summary', 'self-host-summary', 'Self-hosting details'),
        el('p', 'self-host-copy', step.techDetail)
      );
      body.append(details);
    }

    item.append(marker, body);
    list.append(item);
  }
  section.append(list);

  // Push Notifications (Web Push — free) toggle
  const pushWrap = el('label', 'toggle-card setup-push-toggle');
  const pushCopy = el('span', 'toggle-card-copy');
  const pushDescId = 'setup-push-desc';
  const pushTitle = el('span', 'toggle-card-title', 'Push Notifications (Web Push — free)');
  const pushSub = el(
    'span',
    'toggle-card-sub',
    ctx.pushSupported === false
      ? 'This browser does not support browser push notifications.'
      : 'Receive free browser alerts for urgent deadlines and completed routines.'
  );
  pushSub.id = pushDescId;
  pushCopy.append(pushTitle, pushSub);

  const pushInput = el('input', 'toggle-input');
  pushInput.type = 'checkbox';
  pushInput.checked = ctx.pushEnabled;
  pushInput.disabled = Boolean(ctx.pushBusy) || ctx.pushSupported === false;
  pushInput.setAttribute('aria-label', 'Push Notifications (Web Push — free)');
  pushInput.setAttribute('aria-describedby', pushDescId);
  pushInput.addEventListener('change', () => {
    void ctx.onTogglePush?.(pushInput.checked);
  });
  pushWrap.append(pushCopy, pushInput);
  section.append(pushWrap);

  if (ctx.pushEnabled && ctx.onSendTestPush) {
    const testRow = el('div', 'setup-push-test-row');
    const testBtn = el('button', 'button secondary', 'Send test alert');
    testBtn.type = 'button';
    testBtn.dataset.testid = 'send-test-push-btn';
    testBtn.disabled = Boolean(ctx.pushBusy);
    testBtn.addEventListener('click', () => {
      void ctx.onSendTestPush?.();
    });
    testRow.append(
      el('span', 'small muted', 'Verify browser push delivery right now.'),
      testBtn
    );
    section.append(testRow);
  }

  // .edu / Google Workspace admin_policy_enforced collapsible troubleshooting tip card
  const adminCard = el('details', 'admin-policy-card');
  const adminSummary = el('summary', 'admin-policy-summary');
  const adminLeft = el('span', 'admin-policy-summary-left');
  adminLeft.append(
    icon('shield', 15),
    el('span', '', 'University (.edu) or work Google account blocked by your admin?')
  );
  adminSummary.append(adminLeft, icon('chevron', 14, 'admin-policy-chevron'));

  const adminBody = el('div', 'admin-policy-body');
  adminBody.append(
    el(
      'p',
      'small muted',
      'Some university or company Google Workspace admins restrict third-party apps (showing an admin policy block). You can resolve this in two ways:'
    )
  );
  const tips = el('ol', 'admin-policy-steps');
  const tipItems = [
    'Ask your Workspace Admin to open Security → Access and data control → API controls → Manage Third-Party App Access → Configure new app.',
    'Search this app’s Client ID and set access to Trusted for Gmail, Calendar, and Classroom permissions.',
    'Or connect a personal @gmail.com account first if your organization restricts external apps.',
  ];
  for (const tip of tipItems) {
    tips.append(el('li', 'small', tip));
  }
  adminBody.append(tips);
  adminCard.append(adminSummary, adminBody);
  section.append(adminCard);

  // Legal links (/privacy & /terms)
  const legalRow = el('div', 'setup-legal-links');
  const privacyHref = safeInternalOrHttpsHref(ctx.privacyPath ?? '/privacy', '/privacy');
  const termsHref = safeInternalOrHttpsHref(ctx.termsPath ?? '/terms', '/terms');

  const privacyLink = el('a', 'setup-legal-link');
  privacyLink.href = privacyHref;
  privacyLink.target = '_blank';
  privacyLink.rel = 'noopener noreferrer';
  privacyLink.append(el('span', '', 'Privacy Policy'), icon('external', 12));

  const termsLink = el('a', 'setup-legal-link');
  termsLink.href = termsHref;
  termsLink.target = '_blank';
  termsLink.rel = 'noopener noreferrer';
  termsLink.append(el('span', '', 'Terms of Service'), icon('external', 12));

  legalRow.append(
    privacyLink,
    el('span', 'setup-legal-sep', '·'),
    termsLink
  );
  section.append(legalRow);

  // Danger Zone — Delete My Data
  const dangerCard = el('div', 'danger-zone-card');
  dangerCard.setAttribute('role', 'region');
  dangerCard.setAttribute('aria-label', 'Danger zone');

  const dangerCopy = el('div', 'danger-zone-copy');
  dangerCopy.append(
    el('h3', 'danger-zone-title', 'Danger Zone — Delete My Data'),
    el(
      'p',
      'small muted',
      'Permanently erase all tasks, drafts, chats, routines, encrypted AI keys, and connected account credentials stored on this server.'
    )
  );

  const deleteBtn = el('button', 'button danger', ctx.deleteBusy ? 'Deleting…' : 'Delete My Data');
  deleteBtn.type = 'button';
  deleteBtn.disabled = Boolean(ctx.deleteBusy);
  deleteBtn.addEventListener('click', () => {
    openDeleteConfirmationModal(ctx.onDeleteAllData);
  });

  dangerCard.append(dangerCopy, deleteBtn);
  section.append(dangerCard);

  return section;
}
