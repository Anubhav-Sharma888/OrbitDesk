// Pure DOM Command Palette (<dialog class="modal cmdk-dialog">) for OrbitDesk.
// Zero innerHTML, zero external dependencies, full keyboard & screen-reader support.

import type { Conversation, ReplyDraft, ScheduledRoutine, UiState } from '../../shared/contracts.js';
import { icon, type IconName } from '../icons.js';

export interface CommandPaletteOptions {
  state: UiState;
  activeView: string;
  isDark: boolean;
  onNavigate: (view: string) => void;
  onSelectChat: (id: string) => void;
  onNewChat: () => void;
  onToggleTheme: () => void;
  onOpenDraft: (draftId: string) => void;
  onRunRoutine?: (routineId: string) => void;
  onOpenSettingsTab?: (tab: string) => void;
}

type CommandGroupId = 'actions' | 'views' | 'chats' | 'drafts' | 'routines';

interface CommandItem {
  id: string;
  group: CommandGroupId;
  groupLabel: string;
  title: string;
  subtitle?: string;
  hint?: string;
  iconName: IconName;
  keywords: string;
  isCurrent?: boolean;
  run: () => void;
}

const GROUP_ORDER: ReadonlyArray<{ id: CommandGroupId; label: string }> = [
  { id: 'actions', label: 'Quick actions' },
  { id: 'views', label: 'Views' },
  { id: 'chats', label: 'Recent chats' },
  { id: 'drafts', label: 'Pending drafts' },
  { id: 'routines', label: 'Enabled routines' },
];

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

function fuzzySubsequenceScore(query: string, target: string): number {
  if (!query || !target) return 0;
  let qi = 0;
  let gaps = 0;
  let started = false;
  for (let ti = 0; ti < target.length && qi < query.length; ti += 1) {
    if (target[ti] === query[qi]) {
      qi += 1;
      started = true;
    } else if (started) {
      gaps += 1;
    }
  }
  if (qi < query.length) return 0;
  return Math.max(10, 30 - Math.min(20, gaps));
}

function scoreCommandItem(item: CommandItem, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 1;

  const title = item.title.toLowerCase();
  const subtitle = (item.subtitle ?? '').toLowerCase();
  const haystack = `${title} ${subtitle} ${item.keywords.toLowerCase()}`;

  if (title === q) return 120;
  if (title.startsWith(q)) return 100;
  if (title.includes(` ${q}`) || title.includes(`/${q}`) || title.includes(`-${q}`)) return 88;
  if (title.includes(q)) return 76;
  if (subtitle.includes(q)) return 62;
  if (haystack.includes(q)) return 52;

  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every(tok => haystack.includes(tok))) {
    return 58;
  }

  const titleFuzzy = fuzzySubsequenceScore(q, title);
  if (titleFuzzy > 0) return titleFuzzy + 12;

  const hayFuzzy = fuzzySubsequenceScore(q, haystack);
  return hayFuzzy;
}

function formatRoutineHint(r: ScheduledRoutine): string {
  const freqMap: Record<ScheduledRoutine['frequency'], string> = {
    once: 'Once',
    hourly: r.intervalHours ? `Every ${r.intervalHours}h` : 'Hourly',
    daily: 'Daily',
    weekdays: 'Weekdays',
    weekly: 'Weekly',
    monthly: 'Monthly',
  };
  const freq = freqMap[r.frequency] || r.frequency;
  return r.timeOfDay ? `${freq} · ${r.timeOfDay}` : freq;
}

function buildCommands(options: CommandPaletteOptions): CommandItem[] {
  const { state, activeView, isDark } = options;
  const items: CommandItem[] = [];

  // Quick actions
  items.push(
    {
      id: 'action:new-chat',
      group: 'actions',
      groupLabel: 'Quick actions',
      title: 'New chat',
      subtitle: 'Start a fresh Ask AI thread',
      hint: 'Action',
      iconName: 'plus',
      keywords: 'new chat conversation ask ai thread start compose',
      run: () => options.onNewChat(),
    },
    {
      id: 'action:toggle-theme',
      group: 'actions',
      groupLabel: 'Quick actions',
      title: 'Toggle theme',
      subtitle: isDark ? 'Switch to light mode' : 'Switch to dark mode',
      hint: isDark ? 'Light' : 'Dark',
      iconName: isDark ? 'sun' : 'moon',
      keywords: 'toggle theme dark light mode appearance color',
      run: () => options.onToggleTheme(),
    }
  );

  // Views
  const pendingDraftsCount = state.drafts.filter(d => d.status === 'draft').length;
  const openTasksCount = state.tasks.filter(t => t.status === 'open').length;

  const viewEntries: Array<{
    id: string;
    view: string;
    title: string;
    subtitle: string;
    iconName: IconName;
    keywords: string;
    hint?: string;
    run?: () => void;
  }> = [
    {
      id: 'view:Dashboard',
      view: 'Dashboard',
      title: 'Today',
      subtitle: 'Daily briefing and upcoming schedule',
      iconName: 'dashboard',
      keywords: 'today dashboard home overview briefing horizon',
    },
    {
      id: 'view:Chat',
      view: 'Chat',
      title: 'Ask AI',
      subtitle: 'Live workspace assistant across your accounts',
      iconName: 'spark',
      keywords: 'ask ai assistant chat messages agent',
    },
    {
      id: 'view:Replies',
      view: 'Replies',
      title: 'Drafts',
      subtitle: 'Review and send email drafts',
      iconName: 'replies',
      keywords: 'drafts replies inbox email mail send',
      hint: pendingDraftsCount > 0 ? `${pendingDraftsCount} pending` : undefined,
    },
    {
      id: 'view:Routines',
      view: 'Routines',
      title: 'Schedule',
      subtitle: 'Recurring automated check-ins and digests',
      iconName: 'clock',
      keywords: 'schedule routines scheduled tasks automation recurring',
    },
    {
      id: 'view:Accounts',
      view: 'Accounts',
      title: 'Accounts',
      subtitle: 'Connected Google and Zoho accounts & permissions',
      iconName: 'accounts',
      keywords: 'accounts apps google zoho gmail calendar classroom connections',
    },
    {
      id: 'view:Tasks',
      view: 'Tasks',
      title: 'Task Triage',
      subtitle: 'Deadlines, reviews, and personal plans',
      iconName: 'tasks',
      keywords: 'task triage tasks deadlines assignments exams todos',
      hint: openTasksCount > 0 ? `${openTasksCount} open` : undefined,
    },
    {
      id: 'view:Routing',
      view: 'Routing',
      title: 'Routing Rules',
      subtitle: 'Calendar destination rules and overrides',
      iconName: 'routing',
      keywords: 'routing rules calendars destination automatic review',
    },
    {
      id: 'view:Activity',
      view: 'Activity',
      title: 'Activity Log',
      subtitle: 'Recent workspace syncs and recorded actions',
      iconName: 'activity',
      keywords: 'activity log history audit events',
    },
    {
      id: 'view:Settings',
      view: 'Settings',
      title: 'Settings',
      subtitle: 'AI keys, workspace preferences, and data controls',
      iconName: 'settings',
      keywords: 'settings preferences workspace keys safety notifications',
    },
    {
      id: 'view:Usage',
      view: 'Settings:usage',
      title: 'Usage & Caps',
      subtitle: 'AI request quotas, token usage, and weekly spend cap',
      iconName: 'shield',
      keywords: 'usage caps budget spend tokens quota billing limits',
      run: () => {
        if (options.onOpenSettingsTab) {
          options.onOpenSettingsTab('usage');
        } else {
          options.onNavigate('Settings');
        }
      },
    },
  ];

  for (const v of viewEntries) {
    const isCurrent = v.view === activeView;
    items.push({
      id: v.id,
      group: 'views',
      groupLabel: 'Views',
      title: v.title,
      subtitle: v.subtitle,
      hint: isCurrent ? 'Current' : v.hint,
      iconName: v.iconName,
      keywords: v.keywords,
      isCurrent,
      run: v.run ?? (() => options.onNavigate(v.view)),
    });
  }

  // Recent chats (up to 8 newest-first)
  const recentChats: Conversation[] = [...state.conversations]
    .sort((a, b) => (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || ''))
    .slice(0, 8);

  for (const chat of recentChats) {
    items.push({
      id: `chat:${chat.id}`,
      group: 'chats',
      groupLabel: 'Recent chats',
      title: chat.title?.trim() || 'Untitled chat',
      subtitle: 'Open conversation',
      iconName: 'chat',
      keywords: `chat conversation thread ${chat.title ?? ''}`,
      run: () => options.onSelectChat(chat.id),
    });
  }

  // Pending drafts
  const pendingDrafts: ReplyDraft[] = state.drafts.filter(d => d.status === 'draft');
  for (const draft of pendingDrafts) {
    const recipients = draft.to.length ? `To: ${draft.to.join(', ')}` : 'No recipients yet';
    items.push({
      id: `draft:${draft.id}`,
      group: 'drafts',
      groupLabel: 'Pending drafts',
      title: draft.subject?.trim() || '(No subject)',
      subtitle: recipients,
      hint: 'Draft',
      iconName: 'replies',
      keywords: `draft reply email send ${draft.subject} ${draft.to.join(' ')}`,
      run: () => options.onOpenDraft(draft.id),
    });
  }

  // Enabled routines
  const enabledRoutines: ScheduledRoutine[] = (state.routines ?? []).filter(r => r.enabled);
  for (const routine of enabledRoutines) {
    items.push({
      id: `routine:${routine.id}`,
      group: 'routines',
      groupLabel: 'Enabled routines',
      title: routine.title?.trim() || 'Scheduled routine',
      subtitle: formatRoutineHint(routine),
      hint: options.onRunRoutine ? 'Run' : 'Open',
      iconName: 'clock',
      keywords: `routine schedule automation ${routine.title} ${routine.frequency} ${routine.prompt}`,
      run: () => {
        if (options.onRunRoutine) {
          options.onRunRoutine(routine.id);
        } else {
          options.onNavigate('Routines');
        }
      },
    });
  }

  return items;
}

export function openCommandPalette(options: CommandPaletteOptions): void {
  // Remove any stale palette instance so rapid triggers never stack modals.
  document.querySelectorAll('dialog.cmdk-dialog').forEach(existing => {
    if (existing instanceof HTMLDialogElement && existing.open && typeof existing.close === 'function') {
      existing.close();
    }
    existing.remove();
  });

  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const allCommands = buildCommands(options);

  const dialog = el('dialog', 'modal cmdk-dialog');
  dialog.setAttribute('aria-label', 'Command palette');
  dialog.dataset.testid = 'command-palette-dialog';

  const header = el('div', 'cmdk-header');
  const searchRow = el('div', 'cmdk-search-row');
  const searchIcon = el('span', 'cmdk-search-icon');
  searchIcon.setAttribute('aria-hidden', 'true');
  searchIcon.append(icon('spark', 16));

  const listboxId = 'cmdk-listbox';
  const input = el('input', 'cmdk-input');
  input.type = 'search';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = 'Jump to a view, chat, draft, routine, or action…';
  input.setAttribute('aria-label', 'Search commands, views, chats, drafts, and routines');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-controls', listboxId);
  input.dataset.testid = 'cmdk-search-input';

  const closeBtn = el('button', 'icon-button cmdk-close-btn');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close command palette');
  closeBtn.append(icon('close', 15));

  searchRow.append(searchIcon, input, closeBtn);
  header.append(searchRow);

  const list = el('div', 'cmdk-list');
  list.id = listboxId;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Command results');

  const footer = el('div', 'cmdk-footer');
  footer.append(
    el('span', 'cmdk-footer-hint', '↑↓ Navigate'),
    el('span', 'cmdk-footer-sep', '·'),
    el('span', 'cmdk-footer-hint', '↵ Open'),
    el('span', 'cmdk-footer-sep', '·'),
    el('span', 'cmdk-footer-hint', 'Esc Close')
  );

  dialog.append(header, list, footer);

  let flatVisible: CommandItem[] = [];
  let rowButtons: HTMLButtonElement[] = [];
  let selectedIndex = 0;
  let closed = false;

  const closeDialog = (restoreFocus: boolean) => {
    if (closed) return;
    closed = true;
    if (dialog.open && typeof dialog.close === 'function') {
      dialog.close();
    }
    dialog.remove();
    if (restoreFocus && previousFocus && previousFocus.isConnected) {
      previousFocus.focus();
    }
  };

  const executeSelected = (idx: number) => {
    const item = flatVisible[idx];
    if (!item) return;
    closeDialog(false);
    item.run();
  };

  const updateSelection = (nextIndex: number, scrollIntoView = true) => {
    if (!rowButtons.length) {
      selectedIndex = -1;
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const count = rowButtons.length;
    selectedIndex = ((nextIndex % count) + count) % count;
    rowButtons.forEach((btn, idx) => {
      const selected = idx === selectedIndex;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-selected', String(selected));
    });
    const activeBtn = rowButtons[selectedIndex];
    if (activeBtn) {
      input.setAttribute('aria-activedescendant', activeBtn.id);
      if (scrollIntoView && typeof activeBtn.scrollIntoView === 'function') {
        activeBtn.scrollIntoView({ block: 'nearest' });
      }
    }
  };

  const renderResults = (query: string) => {
    while (list.firstChild) list.removeChild(list.firstChild);
    flatVisible = [];
    rowButtons = [];

    const trimmed = query.trim();
    const scored = allCommands
      .map((item, idx) => ({ item, idx, score: scoreCommandItem(item, trimmed) }))
      .filter(entry => entry.score > 0);

    if (!scored.length) {
      const emptyBox = el('div', 'cmdk-empty');
      emptyBox.append(
        el('p', 'cmdk-empty-title', 'No matching commands'),
        el('p', 'xs muted', 'Try searching for a view, recent chat, draft, routine, or theme.')
      );
      list.append(emptyBox);
      updateSelection(-1, false);
      return;
    }

    let runningIndex = 0;
    for (const groupDef of GROUP_ORDER) {
      const groupEntries = scored.filter(entry => entry.item.group === groupDef.id);
      if (!groupEntries.length) continue;

      if (trimmed) {
        groupEntries.sort((a, b) => b.score - a.score || a.idx - b.idx);
      }

      const groupWrap = el('div', 'cmdk-group');
      groupWrap.setAttribute('role', 'group');
      const groupLabelId = `cmdk-group-${groupDef.id}`;
      groupWrap.setAttribute('aria-labelledby', groupLabelId);

      const labelEl = el('div', 'cmdk-group-label', groupDef.label);
      labelEl.id = groupLabelId;
      groupWrap.append(labelEl);

      for (const { item } of groupEntries) {
        const optionIdx = runningIndex;
        runningIndex += 1;
        flatVisible.push(item);

        const row = el('button', 'cmdk-item');
        row.type = 'button';
        row.id = `cmdk-opt-${optionIdx}`;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        row.dataset.cmdkId = item.id;

        const iconWrap = el('span', 'cmdk-item-icon');
        iconWrap.setAttribute('aria-hidden', 'true');
        iconWrap.append(icon(item.iconName, 16));

        const copy = el('span', 'cmdk-item-copy');
        copy.append(el('span', 'cmdk-item-title', item.title));
        if (item.subtitle) {
          copy.append(el('span', 'cmdk-item-sub', item.subtitle));
        }

        row.append(iconWrap, copy);
        if (item.hint) {
          row.append(el('span', item.isCurrent ? 'badge teal cmdk-item-hint' : 'cmdk-item-hint', item.hint));
        }

        row.addEventListener('pointerenter', () => {
          if (selectedIndex !== optionIdx) {
            updateSelection(optionIdx, false);
          }
        });
        row.addEventListener('click', () => {
          executeSelected(optionIdx);
        });

        rowButtons.push(row);
        groupWrap.append(row);
      }

      list.append(groupWrap);
    }

    updateSelection(0, false);
  };

  input.addEventListener('input', () => {
    renderResults(input.value);
  });

  dialog.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      updateSelection(selectedIndex + 1, true);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      updateSelection(selectedIndex - 1, true);
    } else if (e.key === 'Home') {
      if (rowButtons.length) {
        e.preventDefault();
        updateSelection(0, true);
      }
    } else if (e.key === 'End') {
      if (rowButtons.length) {
        e.preventDefault();
        updateSelection(rowButtons.length - 1, true);
      }
    } else if (e.key === 'Enter') {
      if (selectedIndex >= 0 && flatVisible[selectedIndex]) {
        e.preventDefault();
        executeSelected(selectedIndex);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeDialog(true);
    }
  });

  closeBtn.addEventListener('click', () => closeDialog(true));

  // Click backdrop to close
  dialog.addEventListener('click', e => {
    if (e.target === dialog) {
      closeDialog(true);
    }
  });

  dialog.addEventListener('cancel', e => {
    e.preventDefault();
    closeDialog(true);
  });

  dialog.addEventListener('close', () => {
    if (!closed) {
      closed = true;
      dialog.remove();
    }
  });

  renderResults('');
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
  input.focus();
}
