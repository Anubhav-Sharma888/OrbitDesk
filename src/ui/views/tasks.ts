// Pure DOM builders for the Task Triage view, task row component, and add/edit task modal.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function, zero circular imports back to main.ts.

import type { Category, Due, Task, UiState } from '../../shared/contracts.js';
import {
  type PerformFn,
  actionButton,
  actionIconBtn,
  add,
  area,
  badge,
  el,
  empty,
  field,
  formSubmitWithBusy,
  makeDue,
  openModal,
  panel,
  safeLink,
  select,
} from '../components/dom-helpers.js';
import { icon, type IconName } from '../icons.js';

export const categoryLabels: Record<Category, string> = {
  assignment: 'Assignment',
  book_return: 'Book return',
  exam: 'Exam',
  interview: 'Interview',
  meeting: 'Meeting',
  other: 'Needs category',
};

export const reminderScheduleText: Partial<Record<Category, string>> = {
  exam: '14 exam reminders (8:00 AM & 8:00 PM IST, 7 days prior)',
  assignment: '4 assignment reminders (9:00 AM & 9:00 PM IST, day before & due day)',
  book_return: '4 book return reminders (8:00 AM & 6:00 PM IST, day before & due day)',
  interview: '2 interview reminders (8:00 PM IST evening before & 8:00 AM IST day of)',
  meeting: '2 meeting reminders (8:00 PM IST evening before & 8:00 AM IST day of)',
};

export interface TasksViewContext {
  state: UiState;
  taskFilter: string;
  selectedTask: string;
  onSetTaskFilter: (filter: string) => void;
  onSetSelectedTask: (taskId: string) => void;
  onOpenTaskInTasksView: (taskId: string) => void;
  onRerender: () => void;
  onShowError: (message: string) => void;
  accountName: (id: string) => string;
  calendarName: (connectionId: string, id: string) => string;
  dateLabel: (iso: string) => string;
  isBusy: () => boolean;
  perform: PerformFn;
}

export function isReviewTask(t: Task): boolean {
  return (
    t.status === 'open' &&
    (t.confidence === 'review' || t.officialDue.kind === 'unknown' || !t.category || t.category === 'other')
  );
}

export function taskDateKey(t: Task): string | null {
  const d = t.plannedDue || t.officialDue;
  if (d.kind === 'date') return d.date;
  if (d.kind === 'instant') return d.at.slice(0, 10);
  return null;
}

export function taskVisual(t: Task): { glyph: IconName; tone: string; dotColor: string; badgeKind: string } {
  if (t.status === 'complete') return { glyph: 'book', tone: 'done', dotColor: 'var(--outline)', badgeKind: '' };
  if (t.category === 'exam') return { glyph: 'cap', tone: 'exam', dotColor: 'var(--tertiary)', badgeKind: 'coral' };
  if (t.category === 'interview') return { glyph: 'spark', tone: 'interview', dotColor: 'var(--secondary)', badgeKind: 'teal' };
  if (t.category === 'assignment' || t.kind === 'classroom') {
    return { glyph: 'tasks', tone: 'assignment', dotColor: 'var(--primary)', badgeKind: 'purple' };
  }
  if (t.category === 'book_return') return { glyph: 'book', tone: 'book_return', dotColor: 'var(--info)', badgeKind: 'blue' };
  if (t.category === 'meeting') return { glyph: 'calendar', tone: 'meeting', dotColor: 'var(--tertiary)', badgeKind: 'purple' };
  if (isReviewTask(t)) return { glyph: 'bell', tone: 'review', dotColor: 'var(--warning)', badgeKind: 'amber' };
  return { glyph: 'spark', tone: 'manual', dotColor: 'var(--primary)', badgeKind: 'teal' };
}

export function categoryTile(t: Task, size: '' | 'sm' | 'lg' = ''): HTMLDivElement {
  const v = taskVisual(t);
  const box = el('div', `cat-tile ${v.tone} ${size}`.trim());
  box.append(icon(v.glyph, size === 'lg' ? 21 : size === 'sm' ? 15 : 18));
  return box;
}

export function isTaskOverdue(t: Task, timeZone: string): boolean {
  if (t.status !== 'open') return false;
  const due = t.plannedDue || t.officialDue;
  if (!due || due.kind === 'unknown') return false;
  if (due.kind === 'instant') {
    const ms = Date.parse(due.at);
    return Number.isFinite(ms) && ms < Date.now();
  }
  const todayKey = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: timeZone || 'UTC',
  }).format(new Date());
  return due.date < todayKey;
}

export function buildWeekDays(
  tasksList: Task[]
): { key: string; dayName: string; dayNum: string; dots: string[] }[] {
  const dated = tasksList
    .filter(t => t.status === 'open')
    .map(taskDateKey)
    .filter((k): k is string => Boolean(k))
    .sort();
  const baseStr = dated[0] || new Date().toISOString().slice(0, 10);
  const [y, m, d] = baseStr.split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  const start = new Date(base.getTime() - 1 * 86400_000);
  const dayNames = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  const out: { key: string; dayName: string; dayNum: string; dots: string[] }[] = [];
  for (let i = 0; i < 7; i++) {
    const dt = new Date(start.getTime() + i * 86400_000);
    const key = dt.toISOString().slice(0, 10);
    const dots = tasksList
      .filter(t => t.status === 'open' && taskDateKey(t) === key)
      .slice(0, 3)
      .map(t => taskVisual(t).dotColor);
    out.push({ key, dayName: dayNames[dt.getUTCDay()], dayNum: String(dt.getUTCDate()), dots });
  }
  return out;
}

function dueLabelFor(due: Due | undefined, dateLabel: (iso: string) => string): string {
  if (!due || due.kind === 'unknown') return 'Time unknown';
  if (due.kind === 'date') return `${due.date} · 8 PM IST default · source time unspecified`;
  return `${dateLabel(due.at)} · ${due.zone}`;
}

export function renderTaskRow(
  t: Task,
  ctx: Pick<TasksViewContext, 'dateLabel' | 'isBusy' | 'perform' | 'onOpenTaskInTasksView'>,
  selected = false
): HTMLElement {
  const v = taskVisual(t);
  const row = el('article', `task-row ${t.status === 'complete' ? 'done' : ''} ${selected ? 'selected' : ''}`);
  const accent = el('span', `task-accent ${v.tone}`);
  accent.setAttribute('aria-hidden', 'true');
  const tile = categoryTile(t);

  const main = el('div', 'task-main');
  const due = t.plannedDue || t.officialDue;
  const duePrefix = t.plannedDue ? 'Planned' : 'Official';
  const approx = !t.plannedDue && (t.officialDue.kind === 'date' || t.officialDue.kind === 'unknown');
  add(
    main,
    actionButton(
      t.title,
      () => ctx.onOpenTaskInTasksView(t.id),
      ctx.isBusy,
      'task-title'
    ),
    el('p', `task-due ${approx && t.status === 'open' ? 'approx' : ''}`, `${duePrefix}: ${dueLabelFor(due, ctx.dateLabel)}`)
  );
  if (t.flagReason) main.append(el('p', 'task-reason', t.flagReason));

  const tags = el('div', 'row-tags');
  add(
    tags,
    badge(t.kind === 'manual' ? 'Manual' : t.kind === 'gmail' ? 'Gmail' : 'Classroom', t.kind === 'classroom' ? 'purple' : 'blue')
  );
  if (t.category) tags.append(badge(categoryLabels[t.category] || t.category, t.category === 'other' ? 'amber' : v.badgeKind));
  if (t.confidence === 'review') tags.append(badge('Review', 'amber'));
  if (t.importedUnreviewed) tags.append(badge('Review imported', 'amber'));
  if (t.lastChange) tags.append(badge(t.lastChange, 'amber wrap'));
  main.append(tags);

  const actions = el('div', 'row-actions');
  if (t.status === 'dismissed' || t.status === 'complete') {
    actions.append(
      actionIconBtn(
        'restore',
        () => ctx.perform('task.restore', { id: t.id, version: t.version }, undefined, 'Task restored.'),
        ctx.isBusy,
        `Restore ${t.title}`
      )
    );
  }
  if (t.status === 'open') {
    const completeMsg =
      t.kind === 'classroom' ? 'Marked complete. Coursework is not submitted.' : 'Task marked complete.';
    actions.append(
      actionIconBtn(
        'check',
        () => ctx.perform('task.complete', { id: t.id, version: t.version }, undefined, completeMsg),
        ctx.isBusy,
        `Complete ${t.title}`
      )
    );
  }
  if (t.status !== 'dismissed') {
    actions.append(
      actionIconBtn(
        'close',
        () =>
          ctx.perform(
            'task.dismiss',
            { id: t.id, version: t.version },
            undefined,
            'Task dismissed. Future syncs respect this choice.'
          ),
        ctx.isBusy,
        `Dismiss ${t.title}`,
        'icon-button dismiss',
        15
      )
    );
  }
  add(row, accent, tile, main, actions);
  return row;
}

export function openTaskDialog(
  ctx: Pick<TasksViewContext, 'isBusy' | 'perform'>,
  task?: Task
): void {
  const dialog = openModal(task ? 'Edit task' : 'Add a task', ctx.isBusy);
  const form = el('form', 'form-stack');
  const title = field('Task title', 'text', task?.title || '', true, 'e.g. Signals & Systems revision');
  const notes = area('Notes', task?.notes || '', 3);
  const due = makeDue(
    task ? 'Personal planned time' : 'Due date',
    task?.plannedDue || (!task ? undefined : task.kind === 'manual' ? task.officialDue : undefined)
  );
  const actions = el('div', 'modal-actions');
  add(
    actions,
    actionButton('Cancel', () => dialog.close(), ctx.isBusy, 'button secondary'),
    formSubmitWithBusy(
      form,
      task ? 'Save task' : 'Create task',
      () =>
        ctx.perform(
          task ? 'task.update' : 'task.create',
          task
            ? {
                id: task.id,
                version: task.version,
                patch: { title: title.input.value.trim(), notes: notes.input.value, plannedDue: due.read() },
              }
            : { title: title.input.value.trim(), notes: notes.input.value, due: due.read() },
          () => dialog.close(),
          task ? 'Task updated.' : 'Task created.'
        ),
      ctx.isBusy
    )
  );
  add(form, title.wrap, notes.wrap, due.wrap, actions);
  dialog.append(form);
  title.input.focus();
}

export function renderTasksView(host: HTMLElement, ctx: TasksViewContext): void {
  const s = ctx.state;
  const counts: Record<string, number> = {
    open: s.tasks.filter(t => t.status === 'open').length,
    review: s.tasks.filter(isReviewTask).length,
    complete: s.tasks.filter(t => t.status === 'complete').length,
    dismissed: s.tasks.filter(t => t.status === 'dismissed').length,
    all: s.tasks.length,
  };

  const toolbar = el('div', 'section-toolbar');
  const tabs = el('div', 'tabs');
  [
    { label: 'Open', value: 'open' },
    { label: 'Needs review', value: 'review' },
    { label: 'Completed', value: 'complete' },
    { label: 'Dismissed', value: 'dismissed' },
    { label: 'All', value: 'all' },
  ].forEach(f => {
    const tBtn = actionButton(
      '',
      () => {
        ctx.onSetTaskFilter(f.value);
        ctx.onSetSelectedTask('');
        ctx.onRerender();
      },
      ctx.isBusy,
      `tab ${ctx.taskFilter === f.value ? 'active' : ''}`,
      f.label,
      true
    );
    tBtn.append(el('span', '', f.label));
    const c = el('span', 'tab-count', `(${counts[f.value]})`);
    c.setAttribute('aria-hidden', 'true');
    tBtn.append(c);
    tabs.append(tBtn);
  });

  const addBtn = actionButton('', () => openTaskDialog(ctx), ctx.isBusy, 'button primary mobile-only-cta', 'Add task');
  addBtn.append(icon('plus', 15), el('span', '', 'Add task'));
  add(toolbar, tabs, addBtn);
  host.append(toolbar);

  const filtered = s.tasks.filter(t =>
    ctx.taskFilter === 'review' ? isReviewTask(t) : ctx.taskFilter === 'all' || t.status === ctx.taskFilter
  );

  const task = s.tasks.find(t => t.id === ctx.selectedTask);
  if (task) host.classList.add('tasks-detail-open');
  const grid = el('div', task ? 'task-detail-grid has-selection' : 'task-detail-grid');

  const listPanel = panel();
  if (!filtered.length) {
    listPanel.append(
      empty(
        'Nothing here yet',
        ctx.taskFilter === 'dismissed'
          ? 'Dismissed tasks will appear here. You can restore them any time.'
          : 'Create a task or sync an authorized source.',
        'tasks'
      )
    );
  } else {
    const list = el('div', 'task-list');
    filtered.forEach(t => list.append(renderTaskRow(t, ctx, t.id === ctx.selectedTask)));
    listPanel.append(list);
  }
  grid.append(listPanel);

  const inspector = panel();
  inspector.classList.add('inspector-panel');

  if (!task) {
    inspector.append(
      empty(
        'Select a task to inspect',
        'Official deadlines and personal plans stay separate. Date-only entries default to 8 PM IST on Calendar without altering the source.',
        'calendar'
      )
    );
  } else {
    const head = el('div', 'inspector-head');
    const headCopy = el('div', 'inspector-head-copy');
    add(
      headCopy,
      el('p', 'eyebrow', `Task inspector · ${task.status} v${task.version}`),
      el('h3', 'inspector-title', task.title)
    );
    add(
      head,
      categoryTile(task, 'lg'),
      headCopy,
      actionButton(
        'Close details',
        () => {
          ctx.onSetSelectedTask('');
          ctx.onRerender();
        },
        ctx.isBusy,
        'text-button'
      )
    );
    inspector.append(head);

    const flagParts = [
      task.flagReason ? `Flag reason: ${task.flagReason}` : '',
      task.lastChange ? `Source update: ${task.lastChange}` : '',
    ].filter(Boolean);
    if (flagParts.length) inspector.append(el('p', 'inspector-flag', flagParts.join(' · ')));
    if (task.notes) inspector.append(el('p', 'inspector-notes prewrap', task.notes));

    const tiles = el('div', 'due-tiles');
    const officialIsApprox = task.officialDue.kind === 'date' || task.officialDue.kind === 'unknown';
    const officialTile = el('div', `due-tile ${officialIsApprox ? 'amber-box' : ''}`);
    add(
      officialTile,
      el('p', `eyebrow ${officialIsApprox ? 'amber' : ''}`, 'Official deadline'),
      el('p', `due-tile-value ${officialIsApprox ? 'amber' : ''}`, dueLabelFor(task.officialDue, ctx.dateLabel))
    );
    const planTile = el('div', `due-tile ${task.plannedDue ? 'emerald-box' : ''}`);
    add(
      planTile,
      el('p', 'eyebrow', 'Personal plan (separate)'),
      el('p', `due-tile-value ${task.plannedDue ? 'teal' : 'muted'}`, dueLabelFor(task.plannedDue, ctx.dateLabel)),
      el('p', 'due-tile-sub', task.plannedDue ? `Display: ${s.settings.timeZone}` : 'Never alters the official deadline')
    );
    add(tiles, officialTile, planTile);
    inspector.append(
      tiles,
      actionButton('Edit task / reschedule', () => openTaskDialog(ctx, task), ctx.isBusy, 'button secondary')
    );

    if (task.importedUnreviewed) {
      const warn = el(
        'div',
        'alert warn',
        'This item came from an import. Routing holds it for review and calendar automation skips it.'
      );
      warn.style.marginTop = '12px';
      warn.style.marginBottom = '0';
      inspector.append(warn);
    }
    if (task.linkedEvent) {
      const linked = el(
        'p',
        'xs subtle',
        `Linked calendar event (read-only): ${task.linkedEvent.summary || task.linkedEvent.eventId}. Alerts use your dedicated reminders calendar.`
      );
      linked.style.marginTop = '10px';
      inspector.append(linked);
    }

    const categoryBox = el('div', 'sub-card');
    const catSelect = select(
      'Task category',
      (['assignment', 'book_return', 'exam', 'interview', 'meeting', 'other'] as Category[]).map(c => ({
        value: c,
        text: categoryLabels[c],
      })),
      task.category || 'other'
    );
    const phraseField = field('Remember phrase for this category', 'text', '', false, 'e.g. end-sem viva');
    const catGrid = el('div', 'sub-card-grid');
    add(catGrid, catSelect.wrap, phraseField.wrap);
    const catActions = el('div', 'form-actions');
    add(
      catActions,
      actionButton(
        'Save category',
        () =>
          ctx.perform(
            'task.update',
            { id: task.id, version: task.version, patch: { category: catSelect.input.value } },
            undefined,
            'Task category saved.'
          ),
        ctx.isBusy,
        'button secondary'
      ),
      actionButton(
        'Remember phrase',
        () => {
          const phrase = phraseField.input.value.trim();
          if (phrase.length < 2) {
            ctx.onShowError('Enter a keyword or phrase of at least 2 characters.');
            return;
          }
          ctx.perform(
            'category.train',
            { phrase, category: catSelect.input.value },
            undefined,
            'Category phrase saved for future notices.'
          );
        },
        ctx.isBusy,
        'button secondary'
      )
    );
    add(categoryBox, el('p', 'eyebrow', 'Category & keyword memory'), catGrid, catActions);
    if (s.categoryRules?.length) {
      const ruleTags = el('div', 'row-tags');
      s.categoryRules.forEach((r, idx) =>
        ruleTags.append(badge(`${r.phrase} → ${categoryLabels[r.category] || r.category}`, idx % 2 === 0 ? 'teal' : 'purple'))
      );
      categoryBox.append(ruleTags);
    }
    inspector.append(categoryBox);

    const routingBox = el('div', 'sub-card');
    const routeSummary = task.override
      ? task.override.mode === 'automatic' && task.override.destinations.length
        ? `Override: always routes to ${task.override.destinations.map(d => ctx.calendarName(d.connectionId, d.calendarId)).join(', ')}`
        : task.override.mode === 'review'
          ? 'Override: review before creating events'
          : 'Override: never creates calendar events'
      : 'Rule / default routing';
    const writable = s.calendars.filter(c => c.writable);
    const routeSelect = el('select');
    routeSelect.setAttribute('aria-label', 'Item routing destination');
    const inherit = el('option', '', 'Rule / default routing');
    inherit.value = '';
    routeSelect.append(inherit);
    const grouped = new Map<string, typeof writable>();
    writable.forEach(c => grouped.set(c.connectionId, [...(grouped.get(c.connectionId) ?? []), c]));
    grouped.forEach((calendars, connectionId) => {
      const group = el('optgroup');
      group.label = ctx.accountName(connectionId);
      calendars.forEach(c => {
        const option = el('option', '', c.summary);
        option.value = `${c.connectionId}|${c.id}`;
        group.append(option);
      });
      routeSelect.append(group);
    });
    if (task.override?.mode === 'automatic' && task.override.destinations[0]) {
      routeSelect.value = `${task.override.destinations[0].connectionId}|${task.override.destinations[0].calendarId}`;
    }
    const routeWrap = el('label', 'field');
    routeWrap.style.margin = '8px 0 12px';
    add(routeWrap, el('span', 'field-label', 'Item routing destination'), routeSelect);

    const routeActions = el('div', 'form-actions');
    const addCalendar = actionButton(
      'Add to Calendar',
      () => {
        if (!routeSelect.value) {
          ctx.onShowError('Choose a writable calendar destination first.');
          return;
        }
        const [connectionId, calendarId] = routeSelect.value.split('|');
        ctx.perform('task.addToCalendar', { id: task.id, destination: { connectionId, calendarId } }, undefined, 'Added to calendar.');
      },
      ctx.isBusy,
      'button primary'
    );
    addCalendar.disabled = !writable.length || Boolean(task.importedUnreviewed);
    const saveOverride = actionButton(
      'Save override',
      () => {
        if (!routeSelect.value) {
          ctx.onShowError('Choose a calendar for the item override first.');
          return;
        }
        const [connectionId, calendarId] = routeSelect.value.split('|');
        ctx.perform(
          'task.update',
          { id: task.id, version: task.version, patch: { override: { mode: 'automatic', destinations: [{ connectionId, calendarId }] } } },
          undefined,
          'Item routing override saved.'
        );
      },
      ctx.isBusy,
      'button secondary',
      'Save item routing override'
    );
    saveOverride.disabled = !writable.length || Boolean(task.importedUnreviewed);
    add(routeActions, addCalendar, saveOverride);
    if (task.override) {
      const clearOverride = actionButton(
        'Clear override',
        () =>
          ctx.perform(
            'task.update',
            { id: task.id, version: task.version, patch: { override: null } },
            undefined,
            'Item override cleared. This item falls back to your rules and account defaults.'
          ),
        ctx.isBusy,
        'button secondary',
        'Clear item routing override'
      );
      clearOverride.disabled = Boolean(task.importedUnreviewed);
      routeActions.append(clearOverride);
    }

    add(
      routingBox,
      el('p', 'eyebrow', 'Item routing & dedicated reminders'),
      el('p', 'xs subtle', routeSummary),
      routeWrap,
      routeActions
    );

    const sched = task.category ? reminderScheduleText[task.category] : undefined;
    if (sched) {
      const remCallout = el('div', 'reminder-callout');
      const bellTile = el('div', 'cat-tile sm meeting');
      bellTile.append(icon('bell', 15));
      const targetText = s.settings.remindersCalendar
        ? `Target calendar: ${ctx.calendarName(s.settings.remindersCalendar.connectionId, s.settings.remindersCalendar.calendarId)}.`
        : 'Choose a dedicated reminders calendar in Settings to schedule these alerts.';
      add(remCallout, bellTile, el('span', '', `${sched}. ${targetText}`));
      routingBox.append(remCallout);
    } else {
      const note = el(
        'p',
        'xs subtle',
        'Assign an explicit category (Assignment, Book return, Exam, Interview or Meeting) to enable category reminder schedules.'
      );
      note.style.marginTop = '10px';
      routingBox.append(note);
    }
    inspector.append(routingBox);

    task.sourceRefs.forEach(ref => {
      const source = s.sources.find(x => x.id === ref.id && x.connectionId === ref.connectionId);
      const sourceBox = el('div', 'source-preview');
      add(
        sourceBox,
        el('p', 'eyebrow blue', `${ref.type} source · read-only`),
        el('p', 'xs subtle', ctx.accountName(ref.connectionId)),
        el('h4', '', source?.title || 'Original source'),
        el('p', 'prewrap', source?.text || 'Source content is unavailable. Reconnect or sync this account.'),
        safeLink(source?.url || ref.url)
      );
      inspector.append(sourceBox);
    });

    if (task.kind === 'classroom') {
      const note = el(
        'p',
        'xs subtle',
        'Completing this task is personal tracking. It does not submit coursework or change Classroom.'
      );
      note.style.marginTop = '12px';
      inspector.append(note);
    }
  }

  grid.append(inspector);
  host.append(grid);
}
