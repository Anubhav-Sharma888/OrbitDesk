// Pure DOM composer popovers & mobile bottom sheets for WorkEnvoy:
// - Accounts trigger pill + tactile popover (desktop) / bottom sheet (mobile <=640px)
// - Starter prompts picker popover / sheet
// - Mobile Today Pulse quick-peek sheet (pending drafts + upcoming tasks + spend alerts)
// Zero innerHTML, fail-closed account toggle states, WCAG 44px touch targets.

import type {
  AiCurrency,
  AiSpendAlert,
  ConnectionView,
  Due,
  ReplyDraft,
  Task,
  UiState,
} from '../../shared/contracts.js';
import { icon, type IconName } from '../icons.js';

export interface AccountsPopoverTriggerOptions {
  accounts: ConnectionView[];
  allowedIds: string[];
  disabled?: boolean;
  onOpen: (anchorEl: HTMLElement) => void;
}

export interface AccountsPopoverOptions {
  anchorEl?: HTMLElement | null;
  accounts: ConnectionView[];
  allowedIds: string[];
  onToggleAccount: (accountId: string, nextAllowed: boolean) => void;
  onAddAccount: () => void;
  onReconnectAccount?: (account: ConnectionView) => void;
  onClose?: () => void;
}

export interface PromptPickerItem {
  label: string;
  prompt: string;
  description?: string;
  iconName?: IconName;
}

export interface PromptsPopoverOptions {
  anchorEl?: HTMLElement | null;
  prompts: ReadonlyArray<string | PromptPickerItem>;
  disabled?: boolean;
  onSelectPrompt: (prompt: string) => void;
  onClose?: () => void;
}

export interface MobilePulseSheetOptions {
  state: UiState;
  onOpenDraft: (draftId: string) => void;
  onApproveDraft?: (draft: ReplyDraft) => void;
  onOpenTask: (taskId: string) => void;
  onNavigate?: (view: string) => void;
  onDismissSpendAlert?: (alertId?: string) => void;
  onClose?: () => void;
}

let activeOverlayCloser: (() => void) | null = null;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = '',
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function badge(text: string, tone = ''): HTMLSpanElement {
  return el('span', tone ? `badge ${tone}` : 'badge', text);
}

function isMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(max-width: 640px)').matches;
  }
  return window.innerWidth <= 640;
}

function isZohoAccount(account: ConnectionView): boolean {
  return account.provider === 'zoho' || account.id.startsWith('zoho:');
}

function isMicrosoftAccount(account: ConnectionView): boolean {
  return account.provider === 'microsoft' || account.id.startsWith('m_') || account.id.startsWith('ms:');
}

function isAccountUsable(account: ConnectionView): boolean {
  return account.status === 'active' && !account.paused;
}

function hasAccountHealthWarning(account: ConnectionView): boolean {
  return (
    account.status === 'reconnect' ||
    account.status === 'blocked' ||
    account.status === 'disconnected' ||
    Boolean(account.error) ||
    Boolean(account.freshnessWarning)
  );
}

function accountStatusMeta(account: ConnectionView): {
  label: string;
  tone: string;
  hint?: string;
  needsReconnect: boolean;
} {
  if (account.status === 'reconnect') {
    return {
      label: 'Reconnect',
      tone: 'amber',
      hint: account.error || account.freshnessWarning || 'Sign in again to resume access.',
      needsReconnect: true,
    };
  }
  if (account.status === 'blocked') {
    return {
      label: 'Blocked',
      tone: 'red',
      hint: account.error || 'Access blocked by account provider.',
      needsReconnect: true,
    };
  }
  if (account.status === 'disconnected') {
    return {
      label: 'Disconnected',
      tone: 'amber',
      hint: account.error || 'Reconnect this account to use it in chat.',
      needsReconnect: true,
    };
  }
  if (account.paused) {
    return {
      label: 'Paused',
      tone: '',
      hint: 'Account is paused in Accounts & Apps.',
      needsReconnect: false,
    };
  }
  if (account.freshnessWarning) {
    return {
      label: 'Attention',
      tone: 'amber',
      hint: account.freshnessWarning,
      needsReconnect: false,
    };
  }
  return { label: 'Connected', tone: 'teal', needsReconnect: false };
}

export function closeActiveComposerOverlay(): void {
  const closer = activeOverlayCloser;
  activeOverlayCloser = null;
  closer?.();
}

function positionDesktopPopover(popover: HTMLElement, anchorEl: HTMLElement): void {
  const rect = anchorEl.getBoundingClientRect();
  const margin = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const popRect = popover.getBoundingClientRect();
  const popW = Math.min(popRect.width || 320, vw - margin * 2);
  const popH = popRect.height || 260;

  let left = rect.left;
  if (left + popW > vw - margin) {
    left = vw - popW - margin;
  }
  if (left < margin) {
    left = margin;
  }

  const spaceAbove = rect.top - margin;
  const spaceBelow = vh - rect.bottom - margin;
  let top: number;
  if (spaceAbove >= popH || spaceAbove >= spaceBelow) {
    top = Math.max(margin, rect.top - popH - 8);
  } else {
    top = Math.min(vh - popH - margin, rect.bottom + 8);
  }

  popover.style.position = 'fixed';
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(Math.max(margin, top))}px`;
  popover.style.maxWidth = `${Math.max(220, vw - margin * 2)}px`;
}

interface OverlayMountResult {
  surface: HTMLElement;
  body: HTMLElement;
  footer: HTMLElement;
  close: () => void;
}

function mountOverlay(opts: {
  asSheet: boolean;
  anchorEl?: HTMLElement | null;
  title: string;
  subtitle?: string;
  ariaLabel: string;
  extraClass: string;
  testId: string;
  headerBadge?: HTMLElement | null;
  onClose?: () => void;
}): OverlayMountResult {
  closeActiveComposerOverlay();

  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let closed = false;

  const anchorEl = opts.anchorEl ?? null;
  if (anchorEl) {
    anchorEl.setAttribute('aria-expanded', 'true');
  }

  const head = el('div', opts.asSheet ? 'mobile-sheet-head' : 'composer-popover-head');
  const titleWrap = el('div', 'composer-popover-title-wrap');
  const titleRow = el('div', 'composer-popover-title-row');
  titleRow.append(el('h3', 'composer-popover-title', opts.title));
  if (opts.headerBadge) titleRow.append(opts.headerBadge);
  titleWrap.append(titleRow);
  if (opts.subtitle) {
    titleWrap.append(el('p', 'xs muted composer-popover-sub', opts.subtitle));
  }

  const closeBtn = el('button', 'icon-button composer-popover-close');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', `Close ${opts.title}`);
  closeBtn.append(icon('close', 15));
  head.append(titleWrap, closeBtn);

  const body = el('div', opts.asSheet ? 'mobile-sheet-body' : 'composer-popover-body');
  const footer = el('div', opts.asSheet ? 'mobile-sheet-foot' : 'composer-popover-foot');

  let rootNode: HTMLElement;
  let surface: HTMLElement;
  let lockAdded = false;

  if (opts.asSheet) {
    const backdrop = el('div', 'mobile-sheet-backdrop');
    backdrop.dataset.composerOverlay = 'true';
    surface = el('div', `mobile-sheet ${opts.extraClass}`);
    surface.setAttribute('role', 'dialog');
    surface.setAttribute('aria-modal', 'true');
    surface.setAttribute('aria-label', opts.ariaLabel);
    surface.dataset.testid = opts.testId;
    surface.tabIndex = -1;

    const handle = el('div', 'mobile-sheet-handle');
    handle.setAttribute('aria-hidden', 'true');
    surface.append(handle, head, body, footer);
    backdrop.append(surface);
    rootNode = backdrop;

    if (!document.body.classList.contains('drawer-open')) {
      document.body.classList.add('drawer-open');
      lockAdded = true;
    }
  } else {
    surface = el('div', `composer-popover ${opts.extraClass}`);
    surface.dataset.composerOverlay = 'true';
    surface.setAttribute('role', 'dialog');
    surface.setAttribute('aria-label', opts.ariaLabel);
    surface.dataset.testid = opts.testId;
    surface.tabIndex = -1;
    surface.append(head, body, footer);
    rootNode = surface;
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  const onOutsidePointerDown = (e: MouseEvent) => {
    const target = e.target as Node | null;
    if (!target) return;
    if (surface.contains(target)) return;
    if (anchorEl && anchorEl.contains(target)) return;
    close();
  };

  const onResize = () => {
    if (!opts.asSheet && anchorEl && surface.isConnected) {
      positionDesktopPopover(surface, anchorEl);
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (activeOverlayCloser === close) {
      activeOverlayCloser = null;
    }
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('mousedown', onOutsidePointerDown, true);
    window.removeEventListener('resize', onResize);
    if (lockAdded) {
      document.body.classList.remove('drawer-open');
    }
    if (anchorEl && anchorEl.isConnected) {
      anchorEl.setAttribute('aria-expanded', 'false');
    }
    rootNode.remove();
    opts.onClose?.();
    if (previousFocus && previousFocus.isConnected && document.activeElement === document.body) {
      previousFocus.focus();
    }
  };

  activeOverlayCloser = close;
  closeBtn.addEventListener('click', close);
  if (opts.asSheet) {
    rootNode.addEventListener('click', e => {
      if (e.target === rootNode) close();
    });
  }

  document.body.append(rootNode);
  if (!opts.asSheet && anchorEl) {
    positionDesktopPopover(surface, anchorEl);
    requestAnimationFrame(() => {
      if (!closed && surface.isConnected && anchorEl.isConnected) {
        positionDesktopPopover(surface, anchorEl);
      }
    });
  }

  document.addEventListener('keydown', onKeyDown, true);
  if (!opts.asSheet) {
    setTimeout(() => {
      if (!closed) {
        document.addEventListener('mousedown', onOutsidePointerDown, true);
      }
    }, 0);
    window.addEventListener('resize', onResize);
  }

  surface.focus();
  return { surface, body, footer, close };
}

// ---------------------------------------------------------------------------
// (a) Accounts Popover Trigger + Popover / Mobile Sheet
// ---------------------------------------------------------------------------

export function renderAccountsPopoverTrigger(
  options: AccountsPopoverTriggerOptions
): HTMLButtonElement {
  const allowedSet = new Set(options.allowedIds);
  const usableAccounts = options.accounts.filter(isAccountUsable);
  const enabledUsable = usableAccounts.filter(a => allowedSet.has(a.id));
  const enabledCount = enabledUsable.length;
  const hasWarning = options.accounts.some(hasAccountHealthWarning);

  const btn = el(
    'button',
    `compose-accounts-trigger${hasWarning ? ' has-warning' : ''}`
  );
  btn.type = 'button';
  btn.disabled = Boolean(options.disabled);
  btn.dataset.testid = 'compose-accounts-trigger';
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute(
    'aria-label',
    hasWarning
      ? `Accounts (${enabledCount} enabled, attention needed)`
      : `Accounts (${enabledCount} enabled)`
  );

  // Up to 3 colored account dots representing enabled (or connected) accounts
  const dotSources = enabledUsable.length > 0 ? enabledUsable : options.accounts;
  const visibleDots = dotSources.slice(0, 3);
  if (visibleDots.length > 0) {
    const dotsWrap = el('span', 'compose-accounts-dots');
    dotsWrap.setAttribute('aria-hidden', 'true');
    visibleDots.forEach(acct => {
      const idx = Math.max(0, options.accounts.indexOf(acct));
      const dot = el('span', enabledUsable.length > 0 ? 'acct-dot' : 'acct-dot is-muted');
      dot.dataset.acctIdx = String(idx % 6);
      dotsWrap.append(dot);
    });
    btn.append(dotsWrap);
  }

  btn.append(el('span', 'compose-accounts-label', `Accounts (${enabledCount}) ▾`));

  if (hasWarning) {
    const warnDot = el('span', 'compose-accounts-warn-dot');
    warnDot.title = 'An account needs reconnection or attention';
    warnDot.setAttribute('aria-hidden', 'true');
    btn.append(warnDot);
  }

  btn.addEventListener('click', () => {
    options.onOpen(btn);
  });

  return btn;
}

function renderAccountsOverlay(options: AccountsPopoverOptions, forceSheet: boolean): () => void {
  const asSheet = forceSheet || isMobileViewport() || !options.anchorEl;
  const localAllowed = new Set(options.allowedIds);
  const usableCount = options.accounts.filter(isAccountUsable).length;
  const warningCount = options.accounts.filter(hasAccountHealthWarning).length;

  const { body, footer, close } = mountOverlay({
    asSheet,
    anchorEl: options.anchorEl,
    title: 'Accounts for this chat',
    subtitle:
      warningCount > 0
        ? `${warningCount} account${warningCount === 1 ? ' needs' : 's need'} attention. Only checked accounts can be read.`
        : 'Fail-closed: the assistant can only access checked accounts.',
    ariaLabel: 'Accounts for this chat',
    extraClass: 'accounts-popover',
    testId: 'accounts-popover',
    headerBadge: usableCount > 0 ? badge(`${localAllowed.size} on`, 'teal') : null,
    onClose: options.onClose,
  });

  const list = el('div', 'composer-popover-list');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', 'Connected accounts');

  if (!options.accounts.length) {
    list.append(
      el('p', 'small muted composer-popover-empty', 'No accounts connected yet. Connect a Google, Zoho, or Outlook account to start.')
    );
  } else {
    options.accounts.forEach((account, idx) => {
      const usable = isAccountUsable(account);
      const isZoho = isZohoAccount(account);
      const isMicrosoft = isMicrosoftAccount(account);
      const status = accountStatusMeta(account);
      // Fail-closed: broken/paused accounts are always unchecked & disabled.
      const checked = usable && localAllowed.has(account.id);

      const row = el(
        'div',
        `composer-popover-row account-popover-row${checked ? ' is-active' : ''}${!usable ? ' is-unavailable' : ''}`
      );
      row.dataset.accountId = account.id;

      const toggleLabel = el('label', 'account-popover-toggle');
      const checkbox = el('input', 'composer-popover-check');
      checkbox.type = 'checkbox';
      checkbox.checked = checked;
      checkbox.disabled = !usable;
      checkbox.setAttribute(
        'aria-label',
        usable
          ? `Allow ${account.email} in this chat`
          : `${account.email} unavailable (${status.label})`
      );

      const dot = el('span', 'acct-dot');
      dot.dataset.acctIdx = String(idx % 6);
      dot.setAttribute('aria-hidden', 'true');

      const copy = el('span', 'account-popover-copy');
      const nameRow = el('span', 'account-popover-name-row');
      nameRow.append(el('span', 'account-popover-email', account.email));
      if (isZoho) {
        nameRow.append(badge('ZOHO · Draft-only', 'iris zoho-chip-badge'));
      } else if (isMicrosoft) {
        nameRow.append(badge('OUTLOOK · M365', 'blue microsoft-chip-badge'));
      }
      if (!usable || status.tone === 'amber') {
        nameRow.append(badge(status.label, status.tone));
      }
      copy.append(nameRow);
      if (status.hint) {
        copy.append(el('span', 'xs muted account-popover-hint', status.hint));
      }

      checkbox.addEventListener('change', () => {
        if (!usable) {
          checkbox.checked = false;
          return;
        }
        const nextAllowed = checkbox.checked;
        if (nextAllowed) {
          localAllowed.add(account.id);
        } else {
          localAllowed.delete(account.id);
        }
        row.classList.toggle('is-active', nextAllowed);
        options.onToggleAccount(account.id, nextAllowed);
      });

      toggleLabel.append(checkbox, dot, copy);
      row.append(toggleLabel);

      if (status.needsReconnect) {
        const reconnectBtn = el('button', 'button secondary compact account-popover-reconnect', 'Reconnect');
        reconnectBtn.type = 'button';
        reconnectBtn.addEventListener('click', () => {
          close();
          if (options.onReconnectAccount) {
            options.onReconnectAccount(account);
          } else {
            options.onAddAccount();
          }
        });
        row.append(reconnectBtn);
      }

      list.append(row);
    });
  }

  body.append(list);

  const addBtn = el('button', 'button secondary full composer-popover-add-btn');
  addBtn.type = 'button';
  addBtn.dataset.testid = 'accounts-popover-add-btn';
  addBtn.append(icon('plus', 14), el('span', '', 'Add account'));
  addBtn.addEventListener('click', () => {
    close();
    options.onAddAccount();
  });
  footer.append(addBtn);

  return close;
}

export function openAccountsPopover(options: AccountsPopoverOptions): () => void {
  return renderAccountsOverlay(options, false);
}

export function openAccountsSheet(options: AccountsPopoverOptions): () => void {
  return renderAccountsOverlay(options, true);
}

// ---------------------------------------------------------------------------
// (b) Quick Starter Prompts Popover / Sheet
// ---------------------------------------------------------------------------

export function openPromptsPopover(options: PromptsPopoverOptions): () => void {
  const asSheet = isMobileViewport() || !options.anchorEl;
  const normalized: PromptPickerItem[] = options.prompts.map(entry =>
    typeof entry === 'string'
      ? { label: entry, prompt: entry, iconName: 'spark' }
      : { iconName: 'spark', ...entry }
  );

  const { surface, body, footer, close } = mountOverlay({
    asSheet,
    anchorEl: options.anchorEl,
    title: 'Quick prompts',
    subtitle: 'Pick a starter prompt to run in this thread.',
    ariaLabel: 'Quick starter prompts',
    extraClass: 'prompts-popover',
    testId: 'prompts-popover',
    onClose: options.onClose,
  });

  const list = el('div', 'composer-popover-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Starter prompts');

  const buttons: HTMLButtonElement[] = [];

  if (!normalized.length) {
    list.append(el('p', 'small muted composer-popover-empty', 'No quick prompts available.'));
  } else {
    normalized.forEach((item, idx) => {
      const btn = el('button', 'composer-popover-row prompt-popover-item');
      btn.type = 'button';
      btn.disabled = Boolean(options.disabled);
      btn.setAttribute('role', 'option');
      btn.dataset.promptIdx = String(idx);

      const glyph = el('span', 'prompt-popover-icon');
      glyph.setAttribute('aria-hidden', 'true');
      glyph.append(icon(item.iconName ?? 'spark', 15));

      const copy = el('span', 'prompt-popover-copy');
      copy.append(el('span', 'prompt-popover-label', item.label));
      if (item.description) {
        copy.append(el('span', 'xs muted prompt-popover-desc', item.description));
      }

      btn.append(glyph, copy);
      btn.addEventListener('click', () => {
        if (options.disabled) return;
        close();
        options.onSelectPrompt(item.prompt);
      });

      buttons.push(btn);
      list.append(btn);
    });
  }

  surface.addEventListener('keydown', e => {
    if (!buttons.length) return;
    const focusedIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = focusedIdx < 0 ? 0 : (focusedIdx + 1) % buttons.length;
      buttons[next].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = focusedIdx <= 0 ? buttons.length - 1 : focusedIdx - 1;
      buttons[prev].focus();
    }
  });

  body.append(list);
  footer.hidden = true;

  return close;
}

// ---------------------------------------------------------------------------
// (c) Mobile Today Pulse Quick-Peek Bottom Sheet
// ---------------------------------------------------------------------------

function taskDateKey(task: Task): string {
  const due: Due = task.plannedDue || task.officialDue;
  if (due.kind === 'date') return due.date;
  if (due.kind === 'instant') return due.at.slice(0, 10);
  return '';
}

function todayDateKey(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: timeZone || 'UTC',
    }).formatToParts(new Date());
    const y = parts.find(p => p.type === 'year')?.value ?? '';
    const m = parts.find(p => p.type === 'month')?.value ?? '';
    const d = parts.find(p => p.type === 'day')?.value ?? '';
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to UTC ISO date
  }
  return new Date().toISOString().slice(0, 10);
}

function isTaskOverdue(task: Task, timeZone: string): boolean {
  if (task.status !== 'open') return false;
  const due = task.plannedDue || task.officialDue;
  if (due.kind === 'instant') {
    const ms = Date.parse(due.at);
    return Number.isFinite(ms) && ms < Date.now();
  }
  if (due.kind === 'date') {
    return due.date < todayDateKey(timeZone);
  }
  return false;
}

function shortDueLabel(due: Due): string {
  if (due.kind === 'unknown') return 'No due date';
  if (due.kind === 'date') {
    const ms = Date.parse(`${due.date}T12:00:00Z`);
    if (!Number.isFinite(ms)) return due.date;
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(ms));
  }
  const ms = Date.parse(due.at);
  if (!Number.isFinite(ms)) return due.at;
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: due.zone || 'UTC',
    }).format(new Date(ms));
  } catch {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(ms));
  }
}

function agendaToneForTask(task: Task): { cls: string; tag: string } {
  if (task.kind === 'classroom') return { cls: 'is-classroom', tag: 'Classroom' };
  if (task.kind === 'gmail') return { cls: 'is-gmail', tag: 'Email' };
  if (task.linkedEvent) return { cls: 'is-calendar', tag: 'Calendar' };
  return { cls: 'is-ai', tag: 'Task' };
}

function formatSpendAmount(usd: number, currency: AiCurrency, inrPerUsd: number): string {
  if (currency === 'INR') {
    return `₹${Math.round(usd * inrPerUsd).toLocaleString('en-IN')}`;
  }
  return `$${usd.toFixed(2)}`;
}

export function openMobilePulseSheet(options: MobilePulseSheetOptions): () => void {
  const { state } = options;
  const tz = state.settings.timeZone || 'UTC';
  let todayFormatted = 'Today';
  try {
    todayFormatted = new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: tz,
    }).format(new Date());
  } catch {
    todayFormatted = 'Today';
  }

  const modeBadge = badge(
    state.app.mode === 'demo' ? 'Demo' : 'Live',
    state.app.mode === 'demo' ? 'amber' : 'teal'
  );

  const { body, footer, close } = mountOverlay({
    asSheet: true,
    title: `Today · ${todayFormatted}`,
    subtitle: 'Pending approvals and upcoming deadlines at a glance.',
    ariaLabel: 'Today pulse',
    extraClass: 'pulse-sheet',
    testId: 'mobile-pulse-sheet',
    headerBadge: modeBadge,
    onClose: options.onClose,
  });

  // 1. Pending Approvals (Drafts awaiting send)
  const pendingDrafts = state.drafts.filter(d => d.status === 'draft');
  const draftsSection = el('section', 'haven-pulse-card pulse-sheet-section');
  if (pendingDrafts.length > 0) {
    draftsSection.classList.add('is-approval');
  }
  const draftsHead = el('div', 'haven-pulse-card-head');
  draftsHead.append(
    el('p', 'eyebrow', 'Pending Approvals'),
    badge(
      pendingDrafts.length > 0 ? `${pendingDrafts.length} awaiting` : 'All clear',
      pendingDrafts.length > 0 ? 'coral' : 'teal'
    )
  );
  draftsSection.append(draftsHead);

  if (pendingDrafts.length === 0) {
    draftsSection.append(el('p', 'xs muted', 'No email drafts waiting for your approval.'));
  } else {
    const draftList = el('div', 'haven-pulse-list');
    pendingDrafts.slice(0, 4).forEach(draft => {
      const card = el('div', 'pulse-sheet-draft-item');
      const canApprove =
        Boolean(options.onApproveDraft) &&
        !draft.importedUnreviewed &&
        Boolean(draft.userContent.trim()) &&
        Boolean(draft.body.trim());

      const snippet = (draft.body || draft.userContent || 'Empty draft — open to finish writing.').trim();
      const preview = snippet.length > 110 ? `${snippet.slice(0, 107)}…` : snippet;

      card.append(
        el('div', 'pulse-sheet-draft-subject', draft.subject || '(No subject)'),
        el('p', 'xs muted break', `To: ${draft.to.join(', ') || 'No recipients'}`),
        el('p', 'xs prewrap pulse-sheet-draft-preview', preview)
      );

      const acts = el('div', 'haven-pulse-actions');
      if (options.onApproveDraft) {
        const approveBtn = el('button', 'button accent-send compact', 'Approve & Send');
        approveBtn.type = 'button';
        approveBtn.disabled = !canApprove;
        approveBtn.addEventListener('click', () => {
          close();
          options.onApproveDraft?.(draft);
        });
        acts.append(approveBtn);
      }

      const editBtn = el('button', 'button secondary compact', 'Review');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => {
        close();
        options.onOpenDraft(draft.id);
      });
      acts.append(editBtn);

      card.append(acts);
      draftList.append(card);
    });
    draftsSection.append(draftList);
  }
  body.append(draftsSection);

  // 2. Upcoming Today Tasks
  const upcomingTasks = state.tasks
    .filter(t => t.status === 'open')
    .slice()
    .sort((a, b) => (taskDateKey(a) || '9999-99-99').localeCompare(taskDateKey(b) || '9999-99-99'))
    .slice(0, 5);

  const tasksSection = el('section', 'haven-pulse-card pulse-sheet-section');
  const tasksHead = el('div', 'haven-pulse-card-head');
  tasksHead.append(el('p', 'eyebrow', 'Upcoming Schedule'));
  if (options.onNavigate) {
    const allBtn = el('button', 'text-button', 'All tasks');
    allBtn.type = 'button';
    allBtn.addEventListener('click', () => {
      close();
      options.onNavigate?.('Tasks');
    });
    tasksHead.append(allBtn);
  }
  tasksSection.append(tasksHead);

  if (upcomingTasks.length === 0) {
    tasksSection.append(el('p', 'xs muted', 'All clear — no upcoming deadlines right now.'));
  } else {
    const taskList = el('div', 'haven-pulse-list');
    upcomingTasks.forEach(task => {
      const { cls, tag } = agendaToneForTask(task);
      const overdue = isTaskOverdue(task, tz);
      const item = el(
        'button',
        `haven-agenda-block ${cls}${overdue ? ' is-overdue' : ''}`
      );
      item.type = 'button';
      item.title = `Open task ${task.title}`;

      const metaRow = el('div', 'haven-agenda-meta-row');
      metaRow.append(
        el('span', 'haven-agenda-meta', `${tag} · ${shortDueLabel(task.plannedDue || task.officialDue)}`)
      );
      if (overdue) {
        const overdueBadge = badge('Overdue', 'coral');
        overdueBadge.classList.add('haven-overdue-pill');
        metaRow.append(overdueBadge);
      }

      item.append(metaRow, el('span', 'haven-agenda-title', task.title));
      item.addEventListener('click', () => {
        close();
        options.onOpenTask(task.id);
      });
      taskList.append(item);
    });
    tasksSection.append(taskList);
  }
  body.append(tasksSection);

  // 3. Active Spend Milestone alert (if any)
  const activeAlerts: AiSpendAlert[] = Array.isArray(state.aiUsage?.activeSpendAlerts)
    ? state.aiUsage.activeSpendAlerts.filter(a => !a.dismissed)
    : [];

  if (activeAlerts.length > 0) {
    const latest = activeAlerts[activeAlerts.length - 1];
    const cur: AiCurrency = latest.currency === 'USD' ? 'USD' : 'INR';
    const fx = Number.isFinite(latest.inrPerUsd) && latest.inrPerUsd > 0 ? latest.inrPerUsd : 85;
    const isCap = Boolean(state.aiUsage?.weeklyCapReached);

    const alertSection = el(
      'section',
      isCap ? 'haven-pulse-card is-alert is-cap' : 'haven-pulse-card is-alert'
    );
    const aHead = el('div', 'haven-pulse-card-head');
    aHead.append(
      badge('Spend milestone', isCap ? 'coral' : 'purple'),
      el('span', 'xs subtle', latest.weekKey)
    );
    const msg = `Weekly AI spend reached ${formatSpendAmount(latest.spendUsd, cur, fx)}.`;
    const aActs = el('div', 'haven-pulse-actions');

    if (options.onNavigate) {
      const capsBtn = el('button', 'button secondary compact', 'View caps');
      capsBtn.type = 'button';
      capsBtn.addEventListener('click', () => {
        close();
        options.onNavigate?.('Settings');
      });
      aActs.append(capsBtn);
    }
    if (options.onDismissSpendAlert) {
      const dismissBtn = el('button', 'button secondary compact', 'Dismiss');
      dismissBtn.type = 'button';
      dismissBtn.addEventListener('click', () => {
        close();
        options.onDismissSpendAlert?.(activeAlerts.length === 1 ? latest.id : undefined);
      });
      aActs.append(dismissBtn);
    }

    alertSection.append(aHead, el('p', 'xs', msg), aActs);
    body.append(alertSection);
  }

  // Footer shortcut to Today view
  if (options.onNavigate) {
    const openTodayBtn = el('button', 'button secondary full', 'Open full Today view');
    openTodayBtn.type = 'button';
    openTodayBtn.addEventListener('click', () => {
      close();
      options.onNavigate?.('Dashboard');
    });
    footer.append(openTodayBtn);
  } else {
    footer.hidden = true;
  }

  return close;
}
