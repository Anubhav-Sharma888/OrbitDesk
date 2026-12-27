// Pure DOM builders for the Routing Rules and Workspace Activity views.
// Zero innerHTML, zero circular imports back to main.ts.

import type { RoutingRule, UiState } from '../../shared/contracts.js';
import { icon, type IconName } from '../icons.js';
import { safeUuid } from '../rpc-client.js';

export interface RoutingViewContext {
  state: UiState;
  selectedRule: string;
  onSelectRule: (ruleId: string) => void;
  isBusy: () => boolean;
  perform: (
    type: string,
    payload?: Record<string, unknown>,
    success?: (value: unknown) => void,
    message?: string,
    rerender?: boolean
  ) => void | Promise<unknown>;
  showError: (message: string) => void;
}

export interface ActivityViewContext {
  state: UiState;
  formatDate: (iso: string) => string;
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

function add<T extends HTMLElement>(parent: T, ...children: (Node | undefined | null | false)[]): T {
  children.forEach(c => {
    if (c) parent.append(c);
  });
  return parent;
}

function badge(text: string, kind = ''): HTMLSpanElement {
  return el('span', kind ? `badge ${kind}` : 'badge', text);
}

function panel(title?: string, subtitle?: string): HTMLElement {
  const p = el('section', 'panel');
  if (title) p.append(el('h2', '', title));
  if (subtitle) p.append(el('p', 'muted', subtitle));
  return p;
}

function empty(title: string, text: string, glyph: IconName = 'spark'): HTMLDivElement {
  const n = el('div', 'empty');
  const sym = el('div', 'empty-symbol');
  sym.append(icon(glyph, 20));
  add(n, sym, el('h3', '', title), el('p', 'muted', text));
  return n;
}

function field(label: string, type = 'text', value = '', required = false, placeholder = '') {
  const wrap = el('label', 'field');
  const input = el('input');
  input.type = type;
  input.value = value;
  input.required = required;
  if (placeholder) input.placeholder = placeholder;
  add(wrap, el('span', 'field-label', label), input);
  return { wrap, input };
}

function select(label: string, options: { value: string; text: string }[], value = '') {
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

function check(label: string, checked = false) {
  const wrap = el('label', 'check');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  add(wrap, input, el('span', '', label));
  return { wrap, input };
}

function toggleCard(label: string, description: string, checked = false) {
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

function actionButton(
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

function formSubmit(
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

export function renderRoutingView(host: HTMLElement, ctx: RoutingViewContext): void {
  const s = ctx.state;
  const accountName = (id: string): string =>
    s.accounts.find(a => a.id === id)?.email || 'Unavailable account';
  const calendarName = (connectionId: string, id: string): string =>
    s.calendars.find(c => c.connectionId === connectionId && c.id === id)?.summary || id;

  const grid = el('div', 'routing-grid');
  const list = panel(
    'Routing rules',
    'Item overrides take precedence, followed by the highest-priority matching rule and your account default. Nothing is routed silently.'
  );
  list.append(
    actionButton(
      'New rule',
      () => {
        ctx.onSelectRule('');
      },
      ctx.isBusy,
      'button secondary full'
    )
  );
  const rList = el('div', 'list-stack');
  s.routes.forEach(r => {
    const b = actionButton(
      r.label,
      () => {
        ctx.onSelectRule(r.id);
      },
      ctx.isBusy,
      `conversation ${r.id === ctx.selectedRule ? 'active' : ''}`
    );
    b.append(el('span', 'subtle', `Priority ${r.priority} · ${r.enabled ? 'Enabled' : 'Paused'}`));
    rList.append(b);
  });
  if (!s.routes.length) {
    rList.append(el('p', 'small muted', 'No routing rules saved yet. Pick a calendar destination to create your first rule.'));
  }
  list.append(rList);

  const rule = s.routes.find(r => r.id === ctx.selectedRule);
  const p = panel(rule ? 'Edit routing rule' : 'Create a routing rule');
  const form = el('form', 'form-stack');
  form.style.marginTop = '12px';
  const name = field('Rule name', 'text', rule?.label || '', true);
  const priority = field('Priority', 'number', String(rule?.priority ?? 100), true);
  const enabled = toggleCard(
    'Rule enabled',
    'Disabled rules stay saved without matching new items.',
    rule?.enabled ?? true
  );
  const sources = el('fieldset', 'source-options');
  sources.append(el('legend', '', 'Source accounts (leave unchecked to match any connected account)'));
  const sourceChecks = s.accounts.map(a => ({
    id: a.id,
    ...check(a.email, rule?.sourceConnectionIds.includes(a.id) || false),
  }));
  sourceChecks.forEach(c => sources.append(c.wrap));
  const sender = field('Sender contains', 'text', rule?.conditions.sender || '');
  const course = field('Classroom course', 'text', rule?.conditions.courseId || '', false, 'Course name or ID');
  const keyword = field('Title or content keyword', 'text', rule?.conditions.keyword || '');
  const mode = select(
    'Routing action',
    [
      { value: 'review', text: 'Review before creating events' },
      { value: 'automatic', text: 'Automatically route eligible items' },
      { value: 'ignore', text: 'Ignore matching items' },
    ],
    rule?.decision.mode || 'review'
  );
  const destination = select(
    'Destination calendar',
    [
      { value: '', text: 'Choose a destination calendar' },
      ...s.calendars.map(c => ({
        value: `${c.connectionId}|${c.id}`,
        text: `${c.summary} · ${c.writable ? 'writable' : 'read only'}`,
      })),
    ],
    rule?.decision.destinations[0]
      ? `${rule.decision.destinations[0].connectionId}|${rule.decision.destinations[0].calendarId}`
      : ''
  );
  const extra = el('div', 'extra-destinations');
  const extraChecks = s.calendars.map(c => ({
    calendar: c,
    ...check(
      `${c.summary} · ${accountName(c.connectionId)}`,
      Boolean(
        rule?.decision.destinations
          .slice(1)
          .some(x => x.connectionId === c.connectionId && x.calendarId === c.id)
      )
    ),
  }));
  const advanced = el('details');
  advanced.append(el('summary', '', 'Additional calendars (optional)'));
  extraChecks.forEach(c => extra.append(c.wrap));
  advanced.append(extra);

  const preview = el('div', 'route-preview');
  preview.dataset.testid = 'route-preview';

  function read(): RoutingRule {
    const destinations: { connectionId: string; calendarId: string }[] = [];
    if (destination.input.value) {
      const [connectionId, calendarId] = destination.input.value.split('|');
      destinations.push({ connectionId, calendarId });
    }
    extraChecks
      .filter(c => c.input.checked)
      .forEach(c => {
        if (
          !destinations.some(
            x => x.connectionId === c.calendar.connectionId && x.calendarId === c.calendar.id
          )
        ) {
          destinations.push({ connectionId: c.calendar.connectionId, calendarId: c.calendar.id });
        }
      });
    return {
      id: rule?.id || safeUuid(),
      version: rule?.version || 0,
      label: name.input.value.trim(),
      sourceConnectionIds: sourceChecks.filter(c => c.input.checked).map(c => c.id),
      priority: Number(priority.input.value),
      enabled: enabled.input.checked,
      conditions: {
        ...(sender.input.value ? { sender: sender.input.value } : {}),
        ...(course.input.value ? { courseId: course.input.value } : {}),
        ...(keyword.input.value ? { keyword: keyword.input.value } : {}),
      },
      decision: {
        mode: mode.input.value as RoutingRule['decision']['mode'],
        destinations: mode.input.value === 'ignore' ? [] : destinations,
      },
    };
  }

  const actions = el('div', 'form-actions');
  add(
    actions,
    formSubmit(
      form,
      'Save rule',
      () =>
        ctx.perform(
          'route.save',
          { rule: read(), ...(rule ? { version: rule.version } : {}) },
          undefined,
          'Routing rule saved.'
        ),
      ctx.isBusy
    ),
    actionButton(
      'Preview rule',
      () => {
        const resultRule = read();
        ctx.perform(
          'route.preview',
          { rule: resultRule },
          value => {
            const errors = (value as { errors?: string[] } | undefined)?.errors;
            if (Array.isArray(errors) && errors.length) {
              ctx.showError(errors.join(' '));
              return;
            }
            const output = el('div', 'route-preview');
            output.dataset.testid = 'route-preview';
            const destLabel =
              resultRule.decision.destinations
                .map(x => calendarName(x.connectionId, x.calendarId))
                .join(', ') || 'No calendar destination';
            const previewVal =
              value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
            const matchedCount =
              typeof previewVal?.matched === 'number' ? previewVal.matched : undefined;

            const summaryText =
              matchedCount !== undefined
                ? `${destLabel} · ${matchedCount} matching item${matchedCount === 1 ? '' : 's'}`
                : destLabel;

            const techDetails = el('details', 'confirm-agent-params');
            techDetails.append(
              el('summary', 'xs subtle', 'Inspect technical preview (JSON)'),
              el('pre', 'preview-json', JSON.stringify(value, null, 2))
            );

            add(
              output,
              el('h3', '', 'Preview result'),
              el('p', '', summaryText),
              techDetails
            );
            queueMicrotask(() =>
              document.querySelector('[data-testid="route-preview"]')?.replaceWith(output)
            );
          },
          '',
          false
        );
      },
      ctx.isBusy,
      'button secondary'
    )
  );

  add(
    form,
    name.wrap,
    priority.wrap,
    enabled.wrap,
    sources,
    sender.wrap,
    course.wrap,
    keyword.wrap,
    mode.wrap,
    destination.wrap,
    advanced,
    el(
      'p',
      'xs subtle',
      'Preview never creates or modifies calendar events. Any extra calendars must be selected above.'
    ),
    actions
  );
  add(p, form, preview);
  add(grid, list, p);
  host.append(grid);
}

export function renderActivityView(host: HTMLElement, ctx: ActivityViewContext): void {
  const p = panel(
    'Workspace activity',
    'A record of syncs, updates, and workspace actions. Passwords and private keys are never shown.'
  );
  if (!ctx.state.activity.length) {
    p.append(empty('A quiet start', 'Workspace activity will appear here as you work.', 'activity'));
  } else {
    const list = el('div', 'activity-list');
    [...ctx.state.activity].reverse().forEach(a => {
      const row = el('article', 'activity-row');
      const statusInfo = (() => {
        switch (a.status) {
          case 'success':
            return { label: 'Success', tone: 'teal' };
          case 'warning':
            return { label: 'Warning', tone: 'amber' };
          case 'error':
            return { label: 'Error', tone: 'red' };
          case 'pending':
            return { label: 'Pending', tone: 'amber' };
          case 'blocked':
            return { label: 'Blocked', tone: 'amber' };
          default:
            return /warn/i.test(a.message)
              ? { label: 'Warning', tone: 'amber' }
              : { label: 'Info', tone: '' };
        }
      })();
      add(
        row,
        badge(statusInfo.label, statusInfo.tone),
        el('div', 'activity-copy', a.message),
        el('time', 'subtle', ctx.formatDate(a.at))
      );
      list.append(row);
    });
    p.append(list);
  }
  host.append(p);
}
