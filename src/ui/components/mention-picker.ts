// Pure DOM interactive `@` mention picker for the Ask AI composer.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function; WCAG 2.1 AA listbox semantics.
// Extensible `MENTION_AGENTS` registry supports dedicated role agents in future releases.

import type { ConnectionView } from '../../shared/contracts.js';

export type MentionGroup = 'Agents' | 'Accounts' | 'Workspace Apps';

export interface MentionAgentDef {
  id: string;
  handle: string;
  label: string;
  description: string;
  group: 'Agents';
  badge?: string;
}

export interface MentionItem {
  id: string;
  handle: string;
  label: string;
  description: string;
  group: MentionGroup;
  badge?: string;
  badgeTone?: 'blue' | 'iris' | 'teal' | 'amber' | '';
}

export const MENTION_AGENTS: readonly MentionAgentDef[] = [
  {
    id: 'workenvoy',
    handle: '@WorkEnvoy',
    label: 'WorkEnvoy',
    description: 'Personal workspace assistant (generalist)',
    group: 'Agents',
    badge: 'Agent',
  },
];

const WORKSPACE_APP_MENTIONS: readonly MentionItem[] = [
  { id: 'app-calendar', handle: '@Calendar', label: 'Calendar', description: 'Check events or propose schedule updates', group: 'Workspace Apps' },
  { id: 'app-classroom', handle: '@Classroom', label: 'Classroom', description: 'Read-only coursework & deadlines', group: 'Workspace Apps' },
  { id: 'app-tasks', handle: '@Tasks', label: 'Tasks', description: 'Track personal & Google Tasks', group: 'Workspace Apps' },
  { id: 'app-drive', handle: '@Drive', label: 'Drive', description: 'Search files & metadata (read-only)', group: 'Workspace Apps' },
  { id: 'app-docs', handle: '@Docs', label: 'Docs', description: 'Read or create Google Docs', group: 'Workspace Apps' },
  { id: 'app-sheets', handle: '@Sheets', label: 'Sheets', description: 'Read ranges or append rows', group: 'Workspace Apps' },
  { id: 'app-contacts', handle: '@Contacts', label: 'Contacts', description: 'Look up People directory (read-only)', group: 'Workspace Apps' },
  { id: 'app-slides', handle: '@Slides', label: 'Slides', description: 'Read slide text & speaker notes', group: 'Workspace Apps' },
];

export function buildMentionItems(accounts: readonly ConnectionView[]): MentionItem[] {
  const items: MentionItem[] = MENTION_AGENTS.map(a => ({
    id: `agent-${a.id}`,
    handle: a.handle,
    label: a.label,
    description: a.description,
    group: 'Agents',
    badge: a.badge,
    badgeTone: 'teal',
  }));

  const active = accounts.filter(a => a.status !== 'disconnected' && !a.paused);
  const providers = new Set(active.map(a => (a.provider ?? 'google').toLowerCase()));

  if (providers.has('gmail') || providers.has('google')) {
    items.push({
      id: 'provider-gmail',
      handle: '@Gmail',
      label: 'Gmail',
      description: 'Route this request strictly to Gmail',
      group: 'Accounts',
      badge: 'Mail',
      badgeTone: 'teal',
    });
  }
  if (providers.has('microsoft')) {
    items.push({
      id: 'provider-outlook',
      handle: '@Outlook',
      label: 'Outlook',
      description: 'Route this request strictly to Outlook / M365',
      group: 'Accounts',
      badge: 'M365',
      badgeTone: 'blue',
    });
  }
  if (providers.has('zoho')) {
    items.push({
      id: 'provider-zoho',
      handle: '@Zoho',
      label: 'Zoho',
      description: 'Route this request strictly to Zoho Mail',
      group: 'Accounts',
      badge: 'Zoho',
      badgeTone: 'iris',
    });
  }

  for (const acc of active) {
    const prov = (acc.provider ?? 'google').toLowerCase();
    const provLabel = prov === 'microsoft' ? 'Outlook · M365' : prov === 'zoho' ? 'Zoho Mail' : 'Gmail';
    const tone: MentionItem['badgeTone'] = prov === 'microsoft' ? 'blue' : prov === 'zoho' ? 'iris' : 'teal';
    items.push({
      id: `acct-${acc.id}`,
      handle: `@${acc.email}`,
      label: acc.email,
      description: `Connected ${provLabel} account`,
      group: 'Accounts',
      badge: prov === 'microsoft' ? 'Outlook' : prov === 'zoho' ? 'Zoho' : 'Gmail',
      badgeTone: tone,
    });
  }

  items.push(...WORKSPACE_APP_MENTIONS);
  return items;
}

interface ActiveMentionToken {
  start: number;
  end: number;
  query: string;
}

function findActiveMentionToken(value: string, caret: number): ActiveMentionToken | null {
  const safeCaret = Math.max(0, Math.min(caret, value.length));
  const before = value.slice(0, safeCaret);
  const match = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const start = safeCaret - match[2].length - 1;
  return { start, end: safeCaret, query: match[2].toLowerCase() };
}

function filterMentionItems(items: readonly MentionItem[], query: string): MentionItem[] {
  if (!query) return [...items];
  return items.filter(item => {
    const haystack = `${item.handle} ${item.label} ${item.description} ${item.group}`.toLowerCase();
    return haystack.includes(query);
  });
}

export interface AttachMentionPickerOptions {
  textarea: HTMLTextAreaElement;
  form: HTMLFormElement;
  getAccounts: () => readonly ConnectionView[];
  onInsert: (nextValue: string) => void;
}

export function attachMentionPicker(opts: AttachMentionPickerOptions): () => void {
  const { textarea, form, getAccounts, onInsert } = opts;

  const picker = document.createElement('div');
  picker.className = 'mention-picker';
  picker.dataset.testid = 'mention-picker';
  picker.setAttribute('role', 'listbox');
  picker.setAttribute('aria-label', 'Mention agent, account, or app');
  picker.hidden = true;
  form.append(picker);

  let isOpen = false;
  let activeIndex = 0;
  let currentToken: ActiveMentionToken | null = null;
  let currentMatches: MentionItem[] = [];

  const close = () => {
    isOpen = false;
    currentToken = null;
    currentMatches = [];
    picker.hidden = true;
    picker.replaceChildren();
    textarea.removeAttribute('aria-activedescendant');
  };

  const applyItem = (item: MentionItem) => {
    if (!currentToken) return;
    const before = textarea.value.slice(0, currentToken.start);
    const after = textarea.value.slice(currentToken.end);
    const insertion = `${item.handle} `;
    const nextValue = `${before}${insertion}${after}`;
    const nextCaret = before.length + insertion.length;
    textarea.value = nextValue;
    textarea.focus();
    textarea.setSelectionRange(nextCaret, nextCaret);
    close();
    onInsert(nextValue);
  };

  const render = () => {
    picker.replaceChildren();
    if (!currentMatches.length) {
      close();
      return;
    }
    let lastGroup: MentionGroup | null = null;
    currentMatches.forEach((item, idx) => {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        const groupEl = document.createElement('div');
        groupEl.className = 'mention-group-label';
        groupEl.setAttribute('role', 'presentation');
        groupEl.textContent = item.group;
        picker.append(groupEl);
      }
      const row = document.createElement('button');
      row.type = 'button';
      row.id = `mention-opt-${idx}`;
      row.className = `mention-item${idx === activeIndex ? ' is-active' : ''}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(idx === activeIndex));
      row.dataset.mentionHandle = item.handle;

      const copy = document.createElement('span');
      copy.className = 'mention-item-copy';
      const handleEl = document.createElement('span');
      handleEl.className = 'mention-handle';
      handleEl.textContent = item.handle;
      const descEl = document.createElement('span');
      descEl.className = 'mention-desc';
      descEl.textContent = item.description;
      copy.append(handleEl, descEl);
      row.append(copy);

      if (item.badge) {
        const badgeEl = document.createElement('span');
        badgeEl.className = `badge mention-badge${item.badgeTone ? ` ${item.badgeTone}` : ''}`;
        badgeEl.textContent = item.badge;
        row.append(badgeEl);
      }

      row.addEventListener('mousedown', e => {
        e.preventDefault();
      });
      row.addEventListener('mouseenter', () => {
        if (activeIndex === idx) return;
        activeIndex = idx;
        render();
      });
      row.addEventListener('click', () => {
        applyItem(item);
      });
      picker.append(row);
    });
    const activeOpt = picker.querySelector<HTMLElement>(`#mention-opt-${activeIndex}`);
    if (activeOpt) {
      textarea.setAttribute('aria-activedescendant', activeOpt.id);
      activeOpt.scrollIntoView?.({ block: 'nearest' });
    }
    picker.hidden = false;
    isOpen = true;
  };

  const sync = () => {
    const token = findActiveMentionToken(textarea.value, textarea.selectionStart ?? textarea.value.length);
    if (!token) {
      close();
      return;
    }
    const matches = filterMentionItems(buildMentionItems(getAccounts()), token.query);
    if (!matches.length) {
      close();
      return;
    }
    currentToken = token;
    currentMatches = matches;
    if (activeIndex >= matches.length) activeIndex = 0;
    render();
  };

  const onInput = () => sync();
  const onClick = () => sync();
  const onKeyDown = (e: KeyboardEvent) => {
    if (!isOpen || !currentMatches.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      activeIndex = (activeIndex + 1) % currentMatches.length;
      render();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      activeIndex = (activeIndex - 1 + currentMatches.length) % currentMatches.length;
      render();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      applyItem(currentMatches[activeIndex]);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  const onBlur = () => {
    setTimeout(() => {
      if (document.activeElement !== textarea && !picker.contains(document.activeElement)) {
        close();
      }
    }, 120);
  };
  const onOutsidePointer = (e: MouseEvent) => {
    const target = e.target as Node | null;
    if (!target) return;
    if (target === textarea || picker.contains(target)) return;
    close();
  };

  textarea.addEventListener('input', onInput);
  textarea.addEventListener('click', onClick);
  textarea.addEventListener('keydown', onKeyDown, true);
  textarea.addEventListener('blur', onBlur);
  document.addEventListener('mousedown', onOutsidePointer, true);

  return () => {
    close();
    textarea.removeEventListener('input', onInput);
    textarea.removeEventListener('click', onClick);
    textarea.removeEventListener('keydown', onKeyDown, true);
    textarea.removeEventListener('blur', onBlur);
    document.removeEventListener('mousedown', onOutsidePointer, true);
    picker.remove();
  };
}
