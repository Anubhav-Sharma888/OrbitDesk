// Pure DOM builders, formatting helpers, and shared UI callback types.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function, zero circular imports back to main.ts.

import type { Due } from '../../shared/contracts.js';
import { icon, type IconName } from '../icons.js';
import { safeUuid } from '../rpc-client.js';
import { safeHttpsUrl } from './markdown.js';

export type PerformFn = (
  type: string,
  payload?: Record<string, unknown>,
  success?: (value: unknown) => void,
  message?: string,
  rerender?: boolean,
  onError?: (errorMessage: string, code: string) => void
) => void | Promise<unknown>;

export type UiView =
  | 'Dashboard'
  | 'Tasks'
  | 'Chat'
  | 'Replies'
  | 'Routines'
  | 'Accounts'
  | 'Routing'
  | 'Activity'
  | 'Settings';

export const COMMON_TIMEZONES = [
  'Asia/Kolkata',
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Asia/Dubai',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
];

export function getDeviceTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) return tz;
  } catch {
    // ignore
  }
  return 'UTC';
}

export function ensureTimezoneDatalist(): string {
  const id = 'workenvoy-tz-list';
  if (document.getElementById(id)) return id;
  const list = document.createElement('datalist');
  list.id = id;
  let zones = COMMON_TIMEZONES;
  try {
    const intlAny = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    if (typeof intlAny.supportedValuesOf === 'function') {
      const supported = intlAny.supportedValuesOf('timeZone');
      if (Array.isArray(supported) && supported.length) {
        const seen = new Set<string>(COMMON_TIMEZONES);
        zones = [...COMMON_TIMEZONES, ...supported.filter(z => !seen.has(z))];
      }
    }
  } catch {
    // fallback to common list
  }
  zones.forEach(z => {
    const opt = document.createElement('option');
    opt.value = z;
    list.append(opt);
  });
  document.body.append(list);
  return id;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = '',
  text?: string
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

export function add<T extends HTMLElement>(
  parent: T,
  ...children: (Node | undefined | null | false)[]
): T {
  children.forEach(c => {
    if (c) parent.append(c);
  });
  return parent;
}

export function actionButton(
  text: string,
  action: () => unknown,
  isBusy: () => boolean,
  cls = 'button',
  aria?: string,
  allowWhileBusy = false
): HTMLButtonElement {
  const n = el('button', cls, text);
  n.type = 'button';
  if (aria) n.setAttribute('aria-label', aria);
  n.addEventListener('click', () => {
    if (allowWhileBusy || !isBusy()) action();
  });
  return n;
}

export function actionIconBtn(
  name: IconName,
  action: () => unknown,
  isBusy: () => boolean,
  aria: string,
  cls = 'icon-button',
  size = 16,
  allowWhileBusy = false
): HTMLButtonElement {
  const n = el('button', cls);
  n.type = 'button';
  n.setAttribute('aria-label', aria);
  n.title = aria;
  n.append(icon(name, size));
  n.addEventListener('click', () => {
    if (allowWhileBusy || !isBusy()) action();
  });
  return n;
}

export function badge(text: string, kind = ''): HTMLSpanElement {
  return el('span', kind ? `badge ${kind}` : 'badge', text);
}

export function panel(title?: string, subtitle?: string): HTMLElement {
  const p = el('section', 'panel');
  if (title) p.append(el('h2', '', title));
  if (subtitle) p.append(el('p', 'muted', subtitle));
  return p;
}

export function empty(title: string, text: string, glyph: IconName = 'spark'): HTMLDivElement {
  const n = el('div', 'empty');
  const sym = el('div', 'empty-symbol');
  sym.append(icon(glyph, 20));
  add(n, sym, el('h3', '', title), el('p', 'muted', text));
  return n;
}

export function field(
  label: string,
  type = 'text',
  value = '',
  required = false,
  placeholder = ''
) {
  const wrap = el('label', 'field');
  const input = el('input');
  input.type = type;
  input.value = value;
  input.required = required;
  if (placeholder) input.placeholder = placeholder;
  add(wrap, el('span', 'field-label', label), input);
  return { wrap, input };
}

export function area(label: string, value = '', rows = 4, placeholder = '') {
  const wrap = el('label', 'field');
  const input = el('textarea');
  input.value = value;
  input.rows = rows;
  if (placeholder) input.placeholder = placeholder;
  add(wrap, el('span', 'field-label', label), input);
  return { wrap, input };
}

export function select(
  label: string,
  options: { value: string; text: string }[],
  value = ''
) {
  const wrap = el('label', 'field');
  const input = el('select');
  options.forEach(o => {
    const opt = el('option', '', o.text);
    opt.value = o.value;
    input.append(opt);
  });
  if (value !== '' && options.some(o => o.value === value)) {
    input.value = value;
  } else if (options.some(o => o.value === '')) {
    input.value = '';
  } else if (options.length > 0) {
    input.selectedIndex = 0;
  }
  add(wrap, el('span', 'field-label', label), input);
  return { wrap, input };
}

export function check(label: string, checked = false) {
  const wrap = el('label', 'check');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  add(wrap, input, el('span', '', label));
  return { wrap, input };
}

export function toggleCard(label: string, description: string, checked = false) {
  const wrap = el('label', 'toggle-card');
  const copy = el('span', 'toggle-card-copy');
  const sub = el('span', 'toggle-card-sub', description);
  const subId = `desc-${safeUuid().slice(0, 8)}`;
  sub.id = subId;
  add(copy, el('span', 'toggle-card-title', label), sub);
  const input = el('input', 'toggle-input');
  input.type = 'checkbox';
  input.checked = checked;
  input.setAttribute('aria-label', label);
  input.setAttribute('aria-describedby', subId);
  add(wrap, copy, input);
  return { wrap, input };
}

export function formSubmitWithBusy(
  form: HTMLFormElement,
  text: string,
  action: () => unknown,
  isBusy: () => boolean,
  cls = 'button primary'
): HTMLButtonElement {
  const submit = el('button', cls, text);
  submit.type = 'submit';
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (!isBusy()) action();
  });
  return submit;
}

export function createModalErrorSlot() {
  const box = el('p', 'modal-error');
  box.setAttribute('role', 'alert');
  box.hidden = true;
  return {
    box,
    clear() {
      box.textContent = '';
      box.hidden = true;
    },
    show(message: string) {
      box.textContent = message;
      box.hidden = false;
    },
  };
}

export function openModal(
  title: string,
  isBusy: () => boolean,
  options: { blocking?: boolean } = {}
): HTMLDialogElement {
  const dialog = el('dialog', 'modal');
  const titleId = `modal-title-${safeUuid().slice(0, 8)}`;
  dialog.setAttribute('aria-labelledby', titleId);
  const header = el('div', 'section-toolbar modal-head');
  const titleEl = el('h2', 'modal-title', title);
  titleEl.id = titleId;
  add(
    header,
    titleEl,
    actionIconBtn('close', () => dialog.close(), isBusy, 'Close dialog', 'icon-button modal-close', 16, true)
  );
  dialog.append(header);
  if (!options.blocking) {
    dialog.addEventListener('click', e => {
      if (e.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        dialog.close();
        return;
      }
      const inDialog =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (!inDialog) {
        dialog.close();
      }
    });
  }
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

export function makeDue(label: string, due?: Due) {
  const wrap = el('div', 'due-editor');
  const kind = select(
    label,
    [
      { value: 'unknown', text: 'Unknown / no date' },
      { value: 'date', text: 'Date only' },
      { value: 'instant', text: 'Exact date & time' },
    ],
    due?.kind || 'unknown'
  );
  const date = field(
    'Date',
    'date',
    due?.kind === 'date' ? due.date : due?.kind === 'instant' ? due.at.slice(0, 10) : ''
  );
  const time = field(
    'Time (24-hour, UTC)',
    'time',
    due?.kind === 'instant' ? due.at.slice(11, 16) : ''
  );
  const hint = el(
    'p',
    'xs subtle',
    'Exact times entered here use UTC. Your display time zone is set in Settings.'
  );
  const update = () => {
    date.wrap.hidden = kind.input.value === 'unknown';
    time.wrap.hidden = kind.input.value !== 'instant';
    hint.hidden = kind.input.value !== 'instant';
    date.input.required = kind.input.value !== 'unknown';
    time.input.required = kind.input.value === 'instant';
  };
  kind.input.addEventListener('change', update);
  update();
  add(wrap, kind.wrap, date.wrap, time.wrap, hint);
  return {
    wrap,
    read: (): Due =>
      kind.input.value === 'unknown'
        ? { kind: 'unknown' }
        : kind.input.value === 'date'
          ? { kind: 'date', date: date.input.value }
          : { kind: 'instant', at: `${date.input.value}T${time.input.value}:00.000Z`, zone: 'UTC' },
  };
}

export function safeLink(url?: string): HTMLAnchorElement | undefined {
  const href = safeHttpsUrl(url);
  if (!href) return;
  const a = el('a', 'text-link', 'Open original ↗');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

export function externalActionLink(
  label: string,
  url?: string,
  cls = 'button secondary action-link'
): HTMLAnchorElement | undefined {
  const href = safeHttpsUrl(url);
  if (!href) return undefined;
  const a = el('a', cls);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  add(a, el('span', '', label), icon('external', 13));
  return a;
}

export function formatCount(value: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  return new Intl.NumberFormat('en-US').format(safe);
}

export function formatDateOnlyUtc(dateStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return dateStr;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(dt);
}

export function formatDateWithTimeZone(iso: string, timeZone = 'UTC'): string {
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

export function formatEventWindow(start: string, end: string, timeZone: string): string {
  const dateOnlyRe = /^\d{4}-\d{2}-\d{2}$/;
  const cleanStart = (start || '').trim();
  const cleanEnd = (end || '').trim();
  if (dateOnlyRe.test(cleanStart) && (!cleanEnd || dateOnlyRe.test(cleanEnd))) {
    const startMs = Date.parse(`${cleanStart}T00:00:00Z`);
    const endMs = cleanEnd ? Date.parse(`${cleanEnd}T00:00:00Z`) : Number.NaN;
    if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs > startMs + 86_400_000) {
      const inclusiveEnd = new Date(endMs - 86_400_000).toISOString().slice(0, 10);
      return `${formatDateOnlyUtc(cleanStart)} – ${formatDateOnlyUtc(inclusiveEnd)} (All day)`;
    }
    return `${formatDateOnlyUtc(cleanStart)} (All day)`;
  }

  const tz = timeZone || 'UTC';
  const fmt = (iso: string): string => {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return iso;
    try {
      return new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: tz,
      }).format(dt);
    } catch {
      return new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'UTC',
      }).format(dt);
    }
  };
  return cleanEnd ? `${fmt(cleanStart)} – ${fmt(cleanEnd)} (${tz})` : `${fmt(cleanStart)} (${tz})`;
}
