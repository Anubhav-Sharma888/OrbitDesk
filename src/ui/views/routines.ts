// Pure DOM builders for the Scheduled Routines view and creation/edit dialog.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function, zero circular imports back to main.ts.

import type {
  ChatMessage,
  RoutineFrequency,
  RoutineRunHistoryEntry,
  ScheduledRoutine,
  UiState,
} from '../../shared/contracts.js';
import {
  type PerformFn,
  actionButton,
  add,
  area,
  badge,
  check,
  createModalErrorSlot,
  el,
  empty,
  ensureTimezoneDatalist,
  field,
  formSubmitWithBusy,
  getDeviceTimeZone,
  openModal,
  select,
  toggleCard,
} from '../components/dom-helpers.js';
import { icon } from '../icons.js';

export interface RoutinesViewContext {
  state: UiState;
  isBusy: () => boolean;
  perform: PerformFn;
  accountName: (id: string) => string;
  dateLabel: (iso: string) => string;
  onOpenWorkspaceSettings: () => void;
  onOpenChatThread: (conversationId: string) => void;
  onSetNoticeAction: (action: { label: string; run: () => void } | null) => void;
}

export const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const WEEKDAY_FULL_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

export interface RoutineStarterTemplate {
  id: string;
  label: string;
  desc: string;
  title: string;
  prompt: string;
  frequency: RoutineFrequency;
  timeOfDay: string;
  dayOfWeek?: number;
  allowCalendarWrite: boolean;
}

export const ROUTINE_TEMPLATES: RoutineStarterTemplate[] = [
  {
    id: 'morning-brief',
    label: 'Morning Email & Classroom Brief',
    desc: 'Daily · 08:00 · Drafts & read-only',
    title: 'Morning Email & Classroom Brief',
    prompt: 'Summarize unread priority emails and upcoming Classroom assignments due in the next 48 hours. Draft replies only — never send.',
    frequency: 'daily',
    timeOfDay: '08:00',
    allowCalendarWrite: false,
  },
  {
    id: 'deadline-sync',
    label: 'Deadline Calendar Sync',
    desc: 'Weekdays · 09:00 · Calendar opt-in',
    title: 'Deadline Calendar Sync',
    prompt: 'Check recent Gmail messages and Classroom posts for exams, assignments, or meetings with confirmed dates and add them to my writable calendar.',
    frequency: 'weekdays',
    timeOfDay: '09:00',
    allowCalendarWrite: true,
  },
  {
    id: 'weekly-digest',
    label: 'Weekly Digest',
    desc: 'Weekly · Sun 18:00 · Read-only digest',
    title: 'Weekly Digest',
    prompt: 'Compile a concise weekly digest of completed items, next week’s upcoming deadlines, and any pending reply drafts waiting for my review.',
    frequency: 'weekly',
    timeOfDay: '18:00',
    dayOfWeek: 0,
    allowCalendarWrite: false,
  },
];

export function getRoutinesList(s: UiState): ScheduledRoutine[] {
  return Array.isArray(s.routines) ? s.routines : [];
}

export function ordinalDay(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${day}th`;
  switch (day % 10) {
    case 1:
      return `${day}st`;
    case 2:
      return `${day}nd`;
    case 3:
      return `${day}rd`;
    default:
      return `${day}th`;
  }
}

export function formatRoutineSchedule(r: ScheduledRoutine, fallbackTimeZone = 'UTC'): string {
  const tz = r.timeZone || fallbackTimeZone || 'UTC';
  if (r.frequency === 'once') {
    return `One-time · ${r.runDate || 'TBD'} · ${r.timeOfDay} · ${tz}`;
  }
  if (r.frequency === 'hourly') {
    const hrs = r.intervalHours && r.intervalHours >= 1 ? r.intervalHours : 1;
    return `Every ${hrs} ${hrs === 1 ? 'hour' : 'hours'} · ${tz}`;
  }
  if (r.frequency === 'weekdays') return `Weekdays · ${r.timeOfDay} · ${tz}`;
  if (r.frequency === 'weekly') return `Weekly · ${WEEKDAY_NAMES[r.dayOfWeek ?? 1] ?? 'Mon'} · ${r.timeOfDay} · ${tz}`;
  if (r.frequency === 'monthly') {
    const dom = r.dayOfMonth && r.dayOfMonth >= 1 ? r.dayOfMonth : 1;
    return `Monthly · ${ordinalDay(dom)} · ${r.timeOfDay} · ${tz}`;
  }
  return `Daily · ${r.timeOfDay} · ${tz}`;
}

export function formatNextRunCountdown(r: ScheduledRoutine): string {
  if (!r.enabled) return 'Paused';
  if (!r.nextRunAt) return r.frequency === 'once' && r.lastRunStatus === 'success' ? 'Completed' : 'Schedule pending';
  const targetMs = Date.parse(r.nextRunAt);
  if (Number.isNaN(targetMs)) return '';
  const diffMs = targetMs - Date.now();
  if (diffMs <= 60_000) return 'Next run in <1m';
  const totalMins = Math.round(diffMs / 60_000);
  if (totalMins < 60) return `Next run in ${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) return remMins > 0 ? `Next run in ${totalHours}h ${remMins}m` : `Next run in ${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `Next run in ${days}d ${remHours}h` : `Next run in ${days}d`;
}

export function renderRoutinesView(host: HTMLElement, ctx: RoutinesViewContext): void {
  const s = ctx.state;
  const items = getRoutinesList(s);

  if (!s.settings.automationEnabled) {
    const banner = el('section', 'routine-banner');
    banner.dataset.testid = 'routine-automation-banner';
    const copy = el('div', 'routine-banner-copy');
    add(
      copy,
      el('strong', 'routine-banner-title', 'Background automation is off'),
      el(
        'p',
        'small',
        'Scheduled tasks run automatically via background scheduler when Automation is ON. Gmail stays draft-only and Classroom stays read-only.'
      )
    );
    const acts = el('div', 'routine-banner-actions');
    add(
      acts,
      actionButton(
        'Enable Automation',
        () =>
          ctx.perform(
            'settings.save',
            { settings: { ...s.settings, automationEnabled: true } },
            undefined,
            'Automation enabled. Scheduled tasks will run automatically.'
          ),
        ctx.isBusy,
        'button primary compact'
      ),
      actionButton(
        'Open Settings',
        ctx.onOpenWorkspaceSettings,
        ctx.isBusy,
        'button secondary compact',
        undefined,
        true
      )
    );
    add(banner, copy, acts);
    host.append(banner);
  }

  const toolbar = el('div', 'section-toolbar');
  add(
    toolbar,
    el(
      'p',
      'muted',
      'Automate recurring or one-time prompts on your local schedule. Gmail stays draft-only · Classroom stays read-only.'
    ),
    actionButton('New scheduled task', () => openRoutineDialog(ctx), ctx.isBusy, 'button primary mobile-only-cta')
  );
  host.append(toolbar);

  // 1-click starter templates strip
  const tplSection = el('section', 'panel routine-templates-panel');
  tplSection.dataset.testid = 'routine-templates';
  add(tplSection, el('p', 'eyebrow', '1-Click Starter Templates'));
  const tplGrid = el('div', 'routine-templates-grid');
  ROUTINE_TEMPLATES.forEach(tpl => {
    const cardWrap = el('div', 'routine-template-card');
    const cardBtn = actionButton(
      '',
      () =>
        openRoutineDialog(ctx, undefined, {
          title: tpl.title,
          prompt: tpl.prompt,
          frequency: tpl.frequency,
          timeOfDay: tpl.timeOfDay,
          ...(tpl.dayOfWeek !== undefined ? { dayOfWeek: tpl.dayOfWeek } : {}),
          allowCalendarWrite: tpl.allowCalendarWrite,
        }),
      ctx.isBusy,
      'routine-template-head routine-template-btn',
      `Use template: ${tpl.label}`
    );
    add(cardBtn, icon('clock', 14), el('span', 'routine-template-title', tpl.label));
    add(cardWrap, cardBtn, el('span', 'xs subtle', tpl.desc));
    tplGrid.append(cardWrap);
  });
  tplSection.append(tplGrid);
  host.append(tplSection);

  const listPanel = el('section', 'panel routine-list-panel');
  if (!items.length) {
    const emptyBox = empty(
      'No scheduled tasks yet',
      'Pick a starter template above or create a one-time, hourly, daily, weekday, weekly, or monthly schedule.',
      'clock'
    );
    const ctaWrap = el('div', 'form-actions');
    ctaWrap.style.justifyContent = 'center';
    ctaWrap.style.marginTop = '12px';
    ctaWrap.append(
      actionButton('Create first scheduled task', () => openRoutineDialog(ctx), ctx.isBusy, 'button primary compact')
    );
    emptyBox.append(ctaWrap);
    listPanel.append(emptyBox);
    host.append(listPanel);
    return;
  }

  const list = el('div', 'routine-list');
  items.forEach(r => {
    const row = el('article', `routine-row ${r.enabled ? '' : 'disabled'}`.trim());
    row.dataset.routineId = r.id;

    const head = el('div', 'routine-row-head');
    const copy = el('div', 'routine-row-copy');
    const titleLine = el('div', 'routine-title-line');
    add(
      titleLine,
      el('h3', 'routine-title', r.title),
      badge(r.enabled ? 'Enabled' : 'Disabled', r.enabled ? 'teal' : ''),
      badge(r.allowCalendarWrite ? 'Calendar writes ON' : 'Drafts & read-only', r.allowCalendarWrite ? 'blue' : '')
    );
    const countdown = formatNextRunCountdown(r);
    const schedLabel = formatRoutineSchedule(r, s.settings.timeZone);
    const sched = el('p', 'routine-schedule', countdown ? `${schedLabel} · ${countdown}` : schedLabel);
    add(copy, titleLine, sched);

    const toggleWrap = el('label', 'routine-toggle-wrap');
    const toggleInput = el('input', 'toggle-input');
    toggleInput.type = 'checkbox';
    toggleInput.checked = r.enabled;
    toggleInput.setAttribute('aria-label', `${r.enabled ? 'Disable' : 'Enable'} ${r.title}`);
    toggleInput.addEventListener('change', () => {
      const nextEnabled = toggleInput.checked;
      ctx.perform(
        'routine.save',
        {
          id: r.id,
          version: r.version,
          title: r.title,
          prompt: r.prompt,
          enabled: nextEnabled,
          frequency: r.frequency,
          timeOfDay: r.timeOfDay,
          ...(r.frequency === 'once' && r.runDate ? { runDate: r.runDate } : {}),
          ...(r.frequency === 'hourly' ? { intervalHours: r.intervalHours ?? 1 } : {}),
          ...(r.frequency === 'weekly' ? { dayOfWeek: r.dayOfWeek ?? 1 } : {}),
          ...(r.frequency === 'monthly' ? { dayOfMonth: r.dayOfMonth ?? 1 } : {}),
          allowCalendarWrite: Boolean(r.allowCalendarWrite),
          timeZone: r.timeZone,
          ...(r.allowedConnectionIds ? { allowedConnectionIds: r.allowedConnectionIds } : {}),
        },
        undefined,
        nextEnabled ? `Enabled "${r.title}".` : `Disabled "${r.title}".`
      );
    });
    add(toggleWrap, el('span', '', r.enabled ? 'On' : 'Off'), toggleInput);
    add(head, copy, toggleWrap);

    const promptText = el('p', 'routine-prompt', r.prompt);

    const statusLine = el('div', 'routine-status-line');
    const dotTone =
      r.lastRunStatus === 'success'
        ? 'success'
        : r.lastRunStatus === 'error'
          ? 'error'
          : r.lastRunStatus === 'skipped'
            ? 'skipped'
            : '';
    const dot = el('span', `routine-status-dot ${dotTone}`.trim());
    const statusText = r.lastRunStatus
      ? `${r.lastRunStatus.toUpperCase()}${r.lastRunAt ? ` · ${ctx.dateLabel(r.lastRunAt)}` : ''}${r.lastRunSummary ? ` · ${r.lastRunSummary}` : ''}`
      : 'Not run yet';
    add(statusLine, dot, el('span', '', statusText));

    // Expandable Last 5 runs history
    const historyEntries: RoutineRunHistoryEntry[] = Array.isArray(r.runHistory) ? r.runHistory : [];
    let historyDetails: HTMLDetailsElement | null = null;
    if (historyEntries.length > 0) {
      historyDetails = el('details', 'routine-history');
      const histSummary = el('summary', 'routine-history-summary');
      add(
        histSummary,
        el('span', '', `Run history (${historyEntries.length})`),
        icon('chevron', 12, 'routine-history-chevron')
      );
      const histList = el('div', 'routine-history-list');
      [...historyEntries].reverse().forEach(entry => {
        const hRow = el('div', 'routine-history-row');
        const hDot = el('span', `routine-status-dot ${entry.status === 'ok' ? 'success' : 'error'}`);
        const hBody = el('div', 'routine-history-copy');
        add(
          hBody,
          el('span', 'routine-history-time', ctx.dateLabel(entry.runAt)),
          el('span', 'routine-history-text', entry.summary || (entry.status === 'ok' ? 'Completed' : 'Error'))
        );
        add(hRow, hDot, hBody);
        if (entry.conversationId) {
          const cid = entry.conversationId;
          hRow.append(
            actionButton(
              'Thread',
              () => ctx.onOpenChatThread(cid),
              ctx.isBusy,
              'text-button routine-history-link',
              'Open run thread in Chat',
              true
            )
          );
        }
        histList.append(hRow);
      });
      add(historyDetails, histSummary, histList);
    }

    const foot = el('div', 'routine-row-foot');
    const scopeText =
      r.allowedConnectionIds && r.allowedConnectionIds.length
        ? `Scope: ${r.allowedConnectionIds.map(id => ctx.accountName(id)).join(', ')}`
        : 'Scope: All active accounts';
    const actions = el('div', 'routine-actions');
    if (r.conversationId) {
      const threadId = r.conversationId;
      const openThreadBtn = actionButton(
        'Open last thread',
        () => ctx.onOpenChatThread(threadId),
        ctx.isBusy,
        'button secondary compact',
        undefined,
        true
      );
      openThreadBtn.title = `Open last thread for ${r.title}`;
      actions.append(openThreadBtn);
    }
    const runBtn = actionButton(
      'Run now',
      () => {
        ctx.perform(
          'routine.runNow',
          { id: r.id },
          value => {
            const val = value as { routine?: ScheduledRoutine; message?: ChatMessage } | undefined;
            const convId = val?.routine?.conversationId || val?.message?.conversationId;
            if (convId) {
              ctx.onSetNoticeAction({
                label: 'Open in Chat',
                run: () => ctx.onOpenChatThread(convId),
              });
            }
          },
          `Ran "${r.title}". Review results in Chat.`
        );
      },
      ctx.isBusy,
      'button secondary compact'
    );
    const editBtn = actionButton('Edit', () => openRoutineDialog(ctx, r), ctx.isBusy, 'button secondary compact');
    const deleteBtn = actionButton(
      'Delete',
      () => {
        const d = openModal('Delete this scheduled task?', ctx.isBusy);
        const acts = el('div', 'modal-actions');
        add(
          acts,
          actionButton('Cancel', () => d.close(), ctx.isBusy, 'button secondary'),
          actionButton(
            'Delete task',
            () => {
              d.close();
              ctx.perform('routine.delete', { id: r.id, version: r.version }, undefined, `Deleted "${r.title}".`);
            },
            ctx.isBusy,
            'button danger'
          )
        );
        add(
          d,
          el('p', '', r.title),
          el('p', 'muted', 'Scheduled execution for this task will stop immediately. Existing chat messages remain saved.'),
          acts
        );
      },
      ctx.isBusy,
      'button danger compact'
    );
    add(actions, runBtn, editBtn, deleteBtn);
    add(foot, el('span', 'routine-scope-meta', scopeText), actions);

    add(row, head, promptText, statusLine, historyDetails, foot);
    list.append(row);
  });

  listPanel.append(list);
  host.append(listPanel);
}

export function openRoutineDialog(
  ctx: RoutinesViewContext,
  existing?: ScheduledRoutine,
  prefill?: Partial<ScheduledRoutine>
): void {
  const s = ctx.state;
  const isEdit = Boolean(existing);
  const seed = existing ?? prefill;
  const d = openModal(isEdit ? 'Edit scheduled task' : 'New scheduled task', ctx.isBusy);
  const form = el('form', 'form-stack');

  const title = field('Task title', 'text', seed?.title || '', true, 'e.g. Morning briefing');
  title.input.maxLength = 80;
  const prompt = area(
    'Prompt',
    seed?.prompt || '',
    4,
    'Summarize unread priority emails and upcoming Classroom deadlines'
  );
  prompt.input.required = true;
  prompt.input.maxLength = 1500;

  const freq = select(
    'Schedule frequency',
    [
      { value: 'once', text: 'One-time (specific date & time)' },
      { value: 'hourly', text: 'Hourly (every 1–24 hours)' },
      { value: 'daily', text: 'Daily' },
      { value: 'weekdays', text: 'Weekdays (Mon–Fri)' },
      { value: 'weekly', text: 'Weekly' },
      { value: 'monthly', text: 'Monthly (day 1–31)' },
    ],
    seed?.frequency || 'daily'
  );
  freq.input.setAttribute('aria-label', 'Schedule frequency');

  const todayIso = new Date().toISOString().slice(0, 10);
  const runDateInput = field('Run date', 'date', seed?.runDate || todayIso, false);
  const intervalHoursInput = field(
    'Repeat every (hours)',
    'number',
    String(seed?.intervalHours ?? 1),
    false,
    '1–24'
  );
  intervalHoursInput.input.min = '1';
  intervalHoursInput.input.max = '24';
  intervalHoursInput.input.step = '1';

  const dayOfWeek = select(
    'Day of week',
    WEEKDAY_FULL_NAMES.map((label, idx) => ({ value: String(idx), text: label })),
    String(seed?.dayOfWeek ?? 1)
  );
  const dayOfMonthInput = field(
    'Day of month (1–31)',
    'number',
    String(seed?.dayOfMonth ?? 1),
    false,
    '1–31 (clamps to month end)'
  );
  dayOfMonthInput.input.min = '1';
  dayOfMonthInput.input.max = '31';
  dayOfMonthInput.input.step = '1';

  const timeInput = field('Time', 'time', seed?.timeOfDay || '08:00', true);

  const inlineError = createModalErrorSlot();

  const tzListId = ensureTimezoneDatalist();
  const tzRow = el('div', 'tz-input-row');
  const timeZoneInput = field('Time zone', 'text', seed?.timeZone || s.settings.timeZone || 'UTC', true, 'Asia/Kolkata');
  timeZoneInput.input.setAttribute('list', tzListId);
  const deviceTzBtn = actionButton(
    'Use device timezone',
    () => {
      timeZoneInput.input.value = getDeviceTimeZone();
      inlineError.clear();
    },
    ctx.isBusy,
    'button secondary compact tz-device-btn',
    'Use device timezone',
    true
  );
  add(tzRow, timeZoneInput.wrap, deviceTzBtn);

  const syncScheduleVisibility = () => {
    const f = freq.input.value as RoutineFrequency;
    runDateInput.wrap.hidden = f !== 'once';
    runDateInput.input.required = f === 'once';
    intervalHoursInput.wrap.hidden = f !== 'hourly';
    intervalHoursInput.input.required = f === 'hourly';
    dayOfWeek.wrap.hidden = f !== 'weekly';
    dayOfMonthInput.wrap.hidden = f !== 'monthly';
    dayOfMonthInput.input.required = f === 'monthly';
    timeInput.wrap.hidden = f === 'hourly';
    timeInput.input.required = f !== 'hourly';
  };
  freq.input.addEventListener('change', syncScheduleVisibility);
  syncScheduleVisibility();

  const schedGrid = el('div', 'routine-form-grid');
  add(schedGrid, freq.wrap, timeInput.wrap);

  const calendarOptIn = toggleCard(
    'Allow Google Calendar updates on writable calendars',
    'Off by default. Gmail stays draft-only · Classroom stays read-only.',
    Boolean(seed?.allowCalendarWrite)
  );

  const enabledToggle = toggleCard(
    'Task enabled',
    'Runs automatically when Automation is enabled in Settings.',
    seed?.enabled ?? true
  );

  const activeAccounts = s.accounts.filter(a => a.status === 'active' && !a.paused);
  const scopeBox = el('fieldset', 'source-options');
  scopeBox.append(el('legend', '', 'Account scope (none selected means all active accounts)'));
  const scopeChecks = activeAccounts.map(a => ({
    id: a.id,
    ...check(`${a.label ? `${a.label} · ` : ''}${a.email}`, Boolean(seed?.allowedConnectionIds?.includes(a.id))),
  }));
  if (scopeChecks.length) {
    scopeChecks.forEach(c => scopeBox.append(c.wrap));
  } else {
    scopeBox.append(el('p', 'xs subtle', 'No active unpaused accounts connected yet.'));
  }

  [
    title.input,
    prompt.input,
    freq.input,
    runDateInput.input,
    intervalHoursInput.input,
    dayOfWeek.input,
    dayOfMonthInput.input,
    timeInput.input,
    timeZoneInput.input,
  ].forEach(ctrl => {
    ctrl.addEventListener('input', () => inlineError.clear());
    ctrl.addEventListener('change', () => inlineError.clear());
  });

  const actions = el('div', 'modal-actions');
  add(
    actions,
    actionButton('Cancel', () => d.close(), ctx.isBusy, 'button secondary'),
    formSubmitWithBusy(
      form,
      'Save task',
      () => {
        inlineError.clear();
        const cleanTitle = title.input.value.trim();
        const cleanPrompt = prompt.input.value.trim();
        const chosenFreq = freq.input.value as RoutineFrequency;
        const cleanTime = chosenFreq === 'hourly' ? '00:00' : timeInput.input.value.trim();
        const cleanTz = timeZoneInput.input.value.trim();
        if (!cleanTitle || !cleanPrompt) {
          inlineError.show('Enter both a title and a prompt for this scheduled task.');
          return;
        }
        if (chosenFreq !== 'hourly' && !/^([01]\d|2[0-3]):([0-5]\d)$/.test(cleanTime)) {
          inlineError.show('Enter a valid 24-hour time (HH:MM).');
          return;
        }
        if (chosenFreq === 'once' && !/^\d{4}-\d{2}-\d{2}$/.test(runDateInput.input.value.trim())) {
          inlineError.show('Select a valid run date (YYYY-MM-DD) for a one-time task.');
          return;
        }
        const intervalHrs = Number(intervalHoursInput.input.value);
        if (chosenFreq === 'hourly' && (!Number.isInteger(intervalHrs) || intervalHrs < 1 || intervalHrs > 24)) {
          inlineError.show('Hourly interval must be a whole number between 1 and 24.');
          return;
        }
        const dom = Number(dayOfMonthInput.input.value);
        if (chosenFreq === 'monthly' && (!Number.isInteger(dom) || dom < 1 || dom > 31)) {
          inlineError.show('Day of month must be a whole number between 1 and 31.');
          return;
        }
        try {
          new Intl.DateTimeFormat('en', { timeZone: cleanTz }).format();
        } catch {
          inlineError.show('Enter a valid IANA time zone, such as Asia/Kolkata.');
          return;
        }
        const selectedIds = scopeChecks.filter(c => c.input.checked).map(c => c.id);
        const payload: Record<string, unknown> = {
          ...(existing ? { id: existing.id, version: existing.version } : {}),
          title: cleanTitle,
          prompt: cleanPrompt,
          enabled: enabledToggle.input.checked,
          frequency: chosenFreq,
          timeOfDay: cleanTime,
          ...(chosenFreq === 'once' ? { runDate: runDateInput.input.value.trim() } : {}),
          ...(chosenFreq === 'hourly' ? { intervalHours: intervalHrs } : {}),
          ...(chosenFreq === 'weekly' ? { dayOfWeek: Number(dayOfWeek.input.value) } : {}),
          ...(chosenFreq === 'monthly' ? { dayOfMonth: dom } : {}),
          allowCalendarWrite: calendarOptIn.input.checked,
          timeZone: cleanTz,
          ...(selectedIds.length ? { allowedConnectionIds: selectedIds } : { allowedConnectionIds: [] }),
        };
        ctx.perform(
          'routine.save',
          payload,
          () => d.close(),
          isEdit ? `Updated "${cleanTitle}".` : `Created "${cleanTitle}".`,
          true,
          errMsg => inlineError.show(errMsg)
        );
      },
      ctx.isBusy
    )
  );

  add(
    form,
    title.wrap,
    prompt.wrap,
    schedGrid,
    runDateInput.wrap,
    intervalHoursInput.wrap,
    dayOfWeek.wrap,
    dayOfMonthInput.wrap,
    tzRow,
    calendarOptIn.wrap,
    enabledToggle.wrap,
    scopeBox,
    el(
      'p',
      'xs subtle',
      'Safety guarantee: Gmail stays draft-only (never sent automatically) and Classroom stays strictly read-only. Calendar writes only occur when explicitly enabled above on writable calendars.'
    ),
    inlineError.box,
    actions
  );
  d.append(form);
  title.input.focus();
}
