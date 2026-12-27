// Pure DOM helpers for human-readable confirmation action cards in Ask AI.
// Zero innerHTML; turns raw tool arguments into crisp key-value rows while keeping
// technical JSON collapsed by default behind a disclosure element.

import { icon } from '../icons.js';

export interface ActionArgRow {
  label: string;
  value: string;
}

export interface ActionArgResolvers {
  resolveAccountLabel?: (connectionId: string) => string;
  resolveCalendarLabel?: (connectionId: string, calendarId: string) => string;
}

export interface ConfirmAgentActionBodyOptions {
  toolName: string;
  summary: string;
  args: Record<string, unknown>;
  status: 'pending' | 'approved' | 'dismissed' | 'executing' | 'failed';
  receiptText?: string;
  errorText?: string;
  allowCalendarWriteOptIn?: {
    checked: boolean;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
  };
  resolveAccountLabel?: (connectionId: string) => string;
  resolveCalendarLabel?: (connectionId: string, calendarId: string) => string;
  onApprove: () => void;
  onDismiss: () => void;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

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

function asNonEmptyString(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed ? trimmed : undefined;
}

function truncateText(text: string, maxLen = 150): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatIsoInstant(raw: string, timeZone?: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const ms = Date.parse(`${raw}T12:00:00Z`);
    if (Number.isFinite(ms)) {
      return new Intl.DateTimeFormat('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(new Date(ms));
    }
    return raw;
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(ms));
  } catch {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(ms));
  }
}

function extractTimeValue(raw: unknown): { value?: string; isAllDay: boolean; timeZone?: string } {
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    return { value: trimmed, isAllDay: /^\d{4}-\d{2}-\d{2}$/.test(trimmed) };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const tz = asNonEmptyString(obj.timeZone);
    const dateTime = asNonEmptyString(obj.dateTime);
    if (dateTime) return { value: dateTime, isAllDay: false, timeZone: tz };
    const date = asNonEmptyString(obj.date);
    if (date) return { value: date, isAllDay: true, timeZone: tz };
  }
  return { isAllDay: false };
}

function formatWhenWindow(startRaw: unknown, endRaw: unknown, fallbackTz?: string): string | undefined {
  const start = extractTimeValue(startRaw);
  const end = extractTimeValue(endRaw);
  const tz = start.timeZone || end.timeZone || fallbackTz;
  if (!start.value && !end.value) return undefined;

  if (start.value && start.isAllDay) {
    const startFmt = formatIsoInstant(start.value);
    if (end.value && end.value !== start.value) {
      return `${startFmt} – ${formatIsoInstant(end.value)} (All day)`;
    }
    return `${startFmt} (All day)`;
  }

  const startFmt = start.value ? formatIsoInstant(start.value, tz) : '';
  if (!end.value) {
    return tz ? `${startFmt} (${tz})` : startFmt;
  }

  const startMs = start.value ? Date.parse(start.value) : NaN;
  const endMs = Date.parse(end.value);
  if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
    try {
      const dayFmt = new Intl.DateTimeFormat('en-CA', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        ...(tz ? { timeZone: tz } : {}),
      });
      if (dayFmt.format(new Date(startMs)) === dayFmt.format(new Date(endMs))) {
        const endTime = new Intl.DateTimeFormat('en-US', {
          hour: 'numeric',
          minute: '2-digit',
          ...(tz ? { timeZone: tz } : {}),
        }).format(new Date(endMs));
        return tz ? `${startFmt} – ${endTime} (${tz})` : `${startFmt} – ${endTime}`;
      }
    } catch {
      // Fallback below
    }
  }
  const endFmt = formatIsoInstant(end.value, tz);
  const combined = startFmt ? `${startFmt} – ${endFmt}` : endFmt;
  return tz ? `${combined} (${tz})` : combined;
}

function formatAccountValue(
  connectionId: string | undefined,
  resolvers?: ActionArgResolvers
): string | undefined {
  if (!connectionId) return undefined;
  if (resolvers?.resolveAccountLabel) {
    const resolved = resolvers.resolveAccountLabel(connectionId);
    if (resolved) return resolved;
  }
  return connectionId.replace(/^(google|zoho):/i, '');
}

function formatCalendarValue(
  connectionId: string | undefined,
  calendarId: string | undefined,
  resolvers?: ActionArgResolvers
): string | undefined {
  if (!calendarId) return undefined;
  if (connectionId && resolvers?.resolveCalendarLabel) {
    const resolved = resolvers.resolveCalendarLabel(connectionId, calendarId);
    if (resolved) return resolved;
  }
  if (calendarId === 'primary') return 'Primary calendar';
  return calendarId;
}

function formatRoutineSchedule(args: Record<string, unknown>): string | undefined {
  const freq = (asNonEmptyString(args.frequency) || '').toLowerCase();
  const timeOfDay = asNonEmptyString(args.timeOfDay);
  const timeZone = asNonEmptyString(args.timeZone);
  const runDate = asNonEmptyString(args.runDate);
  const dayOfWeek = typeof args.dayOfWeek === 'number' ? args.dayOfWeek : undefined;
  const dayOfMonth = typeof args.dayOfMonth === 'number' ? args.dayOfMonth : undefined;
  const intervalHours = typeof args.intervalHours === 'number' ? args.intervalHours : undefined;

  let base = '';
  switch (freq) {
    case 'once':
      base = runDate ? `Once on ${runDate}` : 'One-time run';
      break;
    case 'hourly':
      base = intervalHours && intervalHours > 1 ? `Every ${intervalHours} hours` : 'Every hour';
      break;
    case 'daily':
      base = 'Daily';
      break;
    case 'weekdays':
      base = 'Weekdays (Mon–Fri)';
      break;
    case 'weekly':
      base =
        dayOfWeek !== undefined && WEEKDAYS[dayOfWeek]
          ? `Weekly on ${WEEKDAYS[dayOfWeek]}`
          : 'Weekly';
      break;
    case 'monthly':
      base = dayOfMonth !== undefined ? `Monthly on day ${dayOfMonth}` : 'Monthly';
      break;
    default:
      base = freq ? freq[0].toUpperCase() + freq.slice(1) : '';
  }

  if (!base && !timeOfDay) return undefined;
  const withTime = timeOfDay && freq !== 'hourly' ? `${base || 'At'} at ${timeOfDay}`.replace(/^At at /, 'At ') : base;
  return timeZone ? `${withTime} (${timeZone})` : withTime;
}

function humanizeKey(key: string): string {
  const known: Record<string, string> = {
    connectionId: 'Account',
    calendarId: 'Calendar',
    documentId: 'Document',
    spreadsheetId: 'Spreadsheet',
    tasklistId: 'Task list',
    taskId: 'Task',
    eventId: 'Event',
    summary: 'Title',
    bodyText: 'Content',
    toAddress: 'Recipient',
    ccAddress: 'CC',
    timeOfDay: 'Time',
    timeZone: 'Time zone',
    runDate: 'Date',
    allowCalendarWrite: 'Calendar writes',
  };
  if (known[key]) return known[key];
  const spaced = key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim();
  if (!spaced) return 'Field';
  return spaced[0].toUpperCase() + spaced.slice(1).toLowerCase();
}

function formatGenericValue(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? truncateText(trimmed, 150) : undefined;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : undefined;
  }
  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }
  if (Array.isArray(value)) {
    const formatted = value
      .map(v => (v === null || v === undefined ? '' : String(v).trim()))
      .filter(Boolean);
    if (!formatted.length) return undefined;
    const shown = formatted.slice(0, 6).join(' · ');
    return formatted.length > 6 ? `${shown} (+${formatted.length - 6} more)` : truncateText(shown, 150);
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const dt = asNonEmptyString(obj.dateTime) || asNonEmptyString(obj.date);
    if (dt) return formatIsoInstant(dt, asNonEmptyString(obj.timeZone));
    try {
      const json = JSON.stringify(obj);
      return json && json !== '{}' ? truncateText(json, 120) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function pushRow(rows: ActionArgRow[], label: string, value: string | undefined, max = 5): void {
  if (!value || rows.length >= max) return;
  if (rows.some(r => r.label === label)) return;
  rows.push({ label, value });
}

export function formatActionArgsToRows(
  toolName: string,
  args: Record<string, unknown>,
  resolvers?: ActionArgResolvers
): Array<{ label: string; value: string }> {
  const safeArgs = args && typeof args === 'object' ? args : {};
  const tool = (toolName || '').toLowerCase();
  const rows: ActionArgRow[] = [];

  const connectionId = asNonEmptyString(safeArgs.connectionId);
  const accountLabel =
    asNonEmptyString(safeArgs.accountEmail) || formatAccountValue(connectionId, resolvers);

  if (tool.includes('calendar')) {
    const title = asNonEmptyString(safeArgs.summary) || asNonEmptyString(safeArgs.title);
    const when = formatWhenWindow(
      safeArgs.start,
      safeArgs.end,
      asNonEmptyString(safeArgs.timeZone)
    );
    const calLabel =
      asNonEmptyString(safeArgs.calendarSummary) ||
      asNonEmptyString(safeArgs.calendarName) ||
      formatCalendarValue(connectionId, asNonEmptyString(safeArgs.calendarId), resolvers);
    const location = asNonEmptyString(safeArgs.location);
    const description = asNonEmptyString(safeArgs.description);

    pushRow(rows, 'Title', title ? truncateText(title, 120) : undefined);
    pushRow(rows, 'When', when);
    pushRow(rows, 'Calendar', calLabel);
    pushRow(rows, 'Location', location ? truncateText(location, 120) : undefined);
    pushRow(rows, 'Account', accountLabel);
    pushRow(rows, 'Notes', description ? truncateText(description, 140) : undefined);
  } else if (tool.includes('schedule_task') || tool.includes('routine')) {
    const title = asNonEmptyString(safeArgs.title);
    const schedule = formatRoutineSchedule(safeArgs);
    const prompt = asNonEmptyString(safeArgs.prompt);
    const allowedList = Array.isArray(safeArgs.allowedConnectionIds)
      ? safeArgs.allowedConnectionIds.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
      : [];

    pushRow(rows, 'Routine', title ? truncateText(title, 120) : undefined);
    pushRow(rows, 'Schedule', schedule);
    pushRow(rows, 'Prompt', prompt ? truncateText(prompt, 150) : undefined);
    if (allowedList.length > 0) {
      const names = allowedList
        .map(id => formatAccountValue(id, resolvers) || id)
        .slice(0, 3)
        .join(', ');
      pushRow(
        rows,
        'Accounts',
        allowedList.length > 3 ? `${names} (+${allowedList.length - 3} more)` : names
      );
    }
    pushRow(
      rows,
      'Calendar writes',
      safeArgs.allowCalendarWrite === true ? 'Requested (requires opt-in)' : 'Off by default'
    );
  } else if (tool.includes('doc')) {
    const docTitle =
      asNonEmptyString(safeArgs.title) ||
      asNonEmptyString(safeArgs.documentTitle) ||
      asNonEmptyString(safeArgs.documentId);
    const bodyText =
      asNonEmptyString(safeArgs.bodyText) ||
      asNonEmptyString(safeArgs.text) ||
      asNonEmptyString(safeArgs.content);

    pushRow(rows, 'Document', docTitle ? truncateText(docTitle, 120) : undefined);
    pushRow(rows, 'Content', bodyText ? truncateText(bodyText, 150) : undefined);
    pushRow(rows, 'Account', accountLabel);
  } else if (tool.includes('sheet')) {
    const sheet =
      asNonEmptyString(safeArgs.spreadsheetTitle) || asNonEmptyString(safeArgs.spreadsheetId);
    const range = asNonEmptyString(safeArgs.range);
    const values = formatGenericValue(safeArgs.values);

    pushRow(rows, 'Spreadsheet', sheet ? truncateText(sheet, 120) : undefined);
    pushRow(rows, 'Range', range);
    pushRow(rows, 'Row values', values);
    pushRow(rows, 'Account', accountLabel);
  } else if (tool.includes('task')) {
    const taskTitle =
      asNonEmptyString(safeArgs.title) ||
      asNonEmptyString(safeArgs.taskTitle) ||
      asNonEmptyString(safeArgs.taskId) ||
      asNonEmptyString(safeArgs.id);
    const dueRaw = asNonEmptyString(safeArgs.due) || asNonEmptyString(safeArgs.date);
    const listName =
      asNonEmptyString(safeArgs.tasklistTitle) ||
      (safeArgs.tasklistId === '@default'
        ? 'Default list'
        : asNonEmptyString(safeArgs.tasklistId));
    const notes = asNonEmptyString(safeArgs.notes);
    const category = asNonEmptyString(safeArgs.category);

    pushRow(rows, 'Task', taskTitle ? truncateText(taskTitle, 120) : undefined);
    pushRow(rows, 'Due', dueRaw ? formatIsoInstant(dueRaw) : undefined);
    pushRow(rows, 'List', listName);
    pushRow(rows, 'Category', category);
    pushRow(rows, 'Notes', notes ? truncateText(notes, 140) : undefined);
    pushRow(rows, 'Account', accountLabel);
  } else if (tool.includes('draft') || tool.includes('mail')) {
    const to = formatGenericValue(safeArgs.to ?? safeArgs.toAddress);
    const subject = asNonEmptyString(safeArgs.subject);
    const content = asNonEmptyString(safeArgs.body) || asNonEmptyString(safeArgs.content);

    pushRow(rows, 'To', to);
    pushRow(rows, 'Subject', subject ? truncateText(subject, 120) : undefined);
    pushRow(rows, 'Preview', content ? truncateText(content, 150) : undefined);
    pushRow(rows, 'Account', accountLabel);
  }

  // Fill from any remaining meaningful keys if we have fewer than 2 rows (generic fallback).
  if (rows.length < 2) {
    for (const [key, val] of Object.entries(safeArgs)) {
      if (rows.length >= 5) break;
      if (key === 'etag') continue;
      const formatted =
        key === 'connectionId'
          ? formatAccountValue(asNonEmptyString(val), resolvers)
          : formatGenericValue(val);
      pushRow(rows, humanizeKey(key), formatted, 5);
    }
  }

  return rows.slice(0, 5);
}

export function renderConfirmAgentActionBody(
  options: ConfirmAgentActionBodyOptions
): HTMLElement {
  const isApproved = options.status === 'approved';
  const isDismissed = options.status === 'dismissed';
  const isExecuting = options.status === 'executing';
  const isFailed = options.status === 'failed';
  const isResolved = isApproved || isDismissed;

  const root = el(
    'div',
    `confirm-agent-body${isApproved ? ' is-approved' : isDismissed ? ' is-dismissed' : ''}`
  );
  root.dataset.actionStatus = options.status;

  if (options.summary) {
    root.append(el('p', 'small muted confirm-agent-summary', options.summary));
  }

  // Human-readable key-value grid
  const rows = formatActionArgsToRows(options.toolName, options.args, {
    resolveAccountLabel: options.resolveAccountLabel,
    resolveCalendarLabel: options.resolveCalendarLabel,
  });

  if (rows.length > 0) {
    const grid = el('dl', 'confirm-kv-grid');
    for (const row of rows) {
      const item = el('div', 'confirm-kv-row');
      item.append(
        el('dt', 'confirm-kv-label', row.label),
        el('dd', 'confirm-kv-value break', row.value)
      );
      grid.append(item);
    }
    root.append(grid);
  }

  // Collapsed technical parameters disclosure (NO open attribute!)
  const paramsDetails = el('details', 'confirm-agent-params');
  const paramsSummary = el('summary', 'xs subtle', 'Inspect technical parameters (JSON)');
  let paramsJson = '{}';
  try {
    paramsJson = JSON.stringify(options.args ?? {}, null, 2);
  } catch {
    paramsJson = '{}';
  }
  const pre = el('pre', 'confirm-agent-pre', paramsJson);
  paramsDetails.append(paramsSummary, pre);
  root.append(paramsDetails);

  // Optional explicit Calendar write opt-in (e.g. schedule_task_create)
  if (options.allowCalendarWriteOptIn) {
    const opt = options.allowCalendarWriteOptIn;
    const wrap = el('label', 'check confirm-cal-opt-in');
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = opt.checked;
    checkbox.disabled = Boolean(opt.disabled) || isResolved || isExecuting;
    checkbox.addEventListener('change', () => {
      opt.onChange(checkbox.checked);
    });
    wrap.append(checkbox, el('span', '', 'Allow Calendar writes when this routine runs'));
    root.append(wrap);
  }

  // Status feedback / emerald receipt banner
  if (isApproved) {
    const receipt = el('div', 'confirm-agent-card is-approved confirm-agent-receipt');
    receipt.setAttribute('role', 'status');
    const iconWrap = el('span', 'confirm-agent-receipt-icon');
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.append(icon('check', 15));
    const receiptCopy = el(
      'span',
      'confirm-agent-receipt-text',
      options.receiptText?.trim() || 'Approved and completed.'
    );
    receipt.append(iconWrap, receiptCopy);
    root.append(receipt);
  } else if (isDismissed) {
    root.append(
      el(
        'p',
        'xs muted confirm-agent-note',
        options.receiptText?.trim() || 'Dismissed — nothing was executed.'
      )
    );
  } else if (isFailed) {
    const err = el(
      'p',
      'xs confirm-agent-error',
      options.errorText?.trim() || options.receiptText?.trim() || 'Action could not be completed.'
    );
    err.setAttribute('role', 'alert');
    root.append(err);
  }

  // Side-by-side approval controls when awaiting action
  if (!isResolved) {
    const foot = el('div', 'approval-foot action-card-foot');
    foot.append(
      el(
        'span',
        'xs subtle',
        isExecuting ? 'Running approved action…' : 'Nothing executes until you approve.'
      )
    );

    const actions = el('div', 'approval-actions');
    const dismissBtn = el('button', 'button secondary', 'Dismiss');
    dismissBtn.type = 'button';
    dismissBtn.disabled = isExecuting;
    dismissBtn.addEventListener('click', () => {
      if (!isExecuting) options.onDismiss();
    });

    const approveBtn = el('button', 'button primary', isExecuting ? 'Approving…' : 'Approve');
    approveBtn.type = 'button';
    approveBtn.disabled = isExecuting;
    approveBtn.addEventListener('click', () => {
      if (!isExecuting) options.onApprove();
    });

    actions.append(dismissBtn, approveBtn);
    foot.append(actions);
    root.append(foot);
  }

  return root;
}
