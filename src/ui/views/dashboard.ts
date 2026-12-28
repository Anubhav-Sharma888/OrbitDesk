// Pure DOM builder for the Today / Dashboard executive briefing view.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function, zero circular imports back to main.ts.

import type { UiState } from '../../shared/contracts.js';
import { getAiSettings, getAiStatus, isAiLiveConfigured } from '../components/ai-catalog.js';
import {
  type PerformFn,
  type UiView,
  actionButton,
  add,
  badge,
  el,
  empty,
  panel,
} from '../components/dom-helpers.js';
import { icon, momentumRing, type IconName } from '../icons.js';
import { buildWeekDays, isReviewTask, renderTaskRow, taskDateKey } from './tasks.js';

export interface DashboardViewContext {
  state: UiState;
  selectedDay: string;
  onSetSelectedDay: (dayKey: string) => void;
  onSetTaskFilter: (filter: string) => void;
  onNavigate: (view: UiView) => void;
  onJumpToAiSettings: () => void;
  onBriefWithAi: (prompt: string) => void;
  onOpenTaskInTasksView: (taskId: string) => void;
  onRerender: () => void;
  greeting: string;
  calendarName: (connectionId: string, id: string) => string;
  providerLabel: (id?: string) => string;
  dateLabel: (iso: string) => string;
  isBusy: () => boolean;
  perform: PerformFn;
}

export function renderDashboardView(
  host: HTMLElement,
  syncInfo: { text: string; warn: boolean },
  ctx: DashboardViewContext
): void {
  const s = ctx.state;
  const open = s.tasks.filter(t => t.status === 'open');
  const completed = s.tasks.filter(t => t.status === 'complete');
  const review = open.filter(isReviewTask);
  const draftsCount = s.drafts.filter(d => d.status === 'draft').length;
  const accountCount = new Set(s.accounts.map(a => a.email.toLowerCase())).size;
  const totalTracked = open.length + completed.length;
  const momentumPct = totalTracked > 0 ? Math.round((completed.length / totalTracked) * 100) : 0;
  const allCaps = new Set<string>(s.accounts.flatMap(a => a.capabilities));

  // 1. Crisp 88px Executive Briefing Strip
  const strip = el('section', 'briefing-strip');
  strip.dataset.testid = 'today-briefing-strip';

  const stripMain = el('div', 'briefing-strip-main');
  const stripHead = el('div', 'briefing-strip-head');
  const formattedToday = new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    timeZone: s.settings.timeZone || 'UTC',
  }).format(new Date());
  add(
    stripHead,
    el('h2', 'briefing-strip-greeting', ctx.greeting),
    el('span', 'briefing-strip-date', formattedToday)
  );

  const metrics = el('div', 'briefing-metrics');
  const mkMetric = (label: string, tone: string, onClick: () => void) => {
    const pill = actionButton('', onClick, ctx.isBusy, `briefing-metric-pill ${tone}`, label, true);
    const dot = el('span', 'briefing-metric-dot');
    dot.setAttribute('aria-hidden', 'true');
    add(pill, dot, el('span', '', label));
    return pill;
  };
  add(
    metrics,
    mkMetric(
      `${review.length} flagged`,
      review.length > 0 ? 'tone-amber' : 'tone-teal',
      () => {
        ctx.onSetTaskFilter('review');
        ctx.onNavigate('Tasks');
      }
    ),
    mkMetric(
      `${draftsCount} draft${draftsCount === 1 ? '' : 's'}`,
      draftsCount > 0 ? 'tone-coral' : 'tone-teal',
      () => ctx.onNavigate('Replies')
    ),
    mkMetric(
      `${open.length} open`,
      'tone-teal',
      () => {
        ctx.onSetTaskFilter('open');
        ctx.onNavigate('Tasks');
      }
    ),
    mkMetric(
      `${accountCount} account${accountCount === 1 ? '' : 's'}`,
      'tone-sky',
      () => ctx.onNavigate('Accounts')
    )
  );
  add(stripMain, stripHead, metrics);

  const stripActions = el('div', 'briefing-strip-actions');
  const briefBtn = actionButton(
    '',
    () =>
      ctx.onBriefWithAi(
        'Give me a concise briefing of my urgent emails, pending drafts, and upcoming deadlines today.'
      ),
    ctx.isBusy,
    'button primary briefing-ai-btn',
    'Brief me with AI',
    true
  );
  add(briefBtn, icon('spark', 15), el('span', '', 'Brief me with AI'));
  stripActions.append(briefBtn);

  add(strip, stripMain, stripActions);
  host.append(strip);

  // 2. Bento Middle Row: Interactive 7-Day Horizon + Momentum (or 3-step Getting Started when 0 tasks) + Category Bars
  const mid = el('div', 'bento-mid');

  const weekCard = el('section', 'bento-card');
  const wHead = el('div', 'week-head');
  add(
    wHead,
    el('h2', '', "This week's horizon"),
    ctx.selectedDay
      ? actionButton(
          'Show all days',
          () => {
            ctx.onSetSelectedDay('');
            ctx.onRerender();
          },
          ctx.isBusy,
          'text-button'
        )
      : el('span', 'xs subtle', s.settings.timeZone)
  );
  const weekStrip = el('div', 'week-strip');
  const days = buildWeekDays(s.tasks);
  const activeKey = ctx.selectedDay || days[1]?.key || '';
  days.forEach(d => {
    const pillBtn = actionButton(
      '',
      () => {
        ctx.onSetSelectedDay(ctx.selectedDay === d.key ? '' : d.key);
        ctx.onRerender();
      },
      ctx.isBusy,
      `day-pill ${activeKey === d.key ? 'active' : ''}`,
      `${d.dayName} ${d.dayNum}`
    );
    const dots = el('span', 'day-dots');
    d.dots.forEach(col => {
      const dot = el('span', 'day-dot');
      dot.style.background = col;
      dots.append(dot);
    });
    add(pillBtn, el('span', 'day-pill-name', d.dayName), el('span', 'day-pill-num', d.dayNum), dots);
    weekStrip.append(pillBtn);
  });
  add(weekCard, wHead, weekStrip);

  // Momentum Donut Ring Card — OR crisp 3-step getting-started checklist when 0 tasks exist
  const momCard = el('section', 'bento-card momentum-card');
  if (totalTracked === 0) {
    const hasAccount = s.accounts.some(a => a.status === 'active');
    const hasAi = s.app.mode === 'demo' || isAiLiveConfigured(s);
    const stepsWrap = el('div', 'momentum-info');
    stepsWrap.dataset.testid = 'today-getting-started';
    add(stepsWrap, el('p', 'eyebrow', 'Get started'));
    const stepsList = el('div', 'list-stack');
    const mkStartStep = (label: string, done: boolean, onClick: () => void) => {
      const btn = actionButton('', onClick, ctx.isBusy, 'text-button', label, true);
      add(btn, icon(done ? 'check' : 'spark', 14), el('span', '', label));
      return btn;
    };
    add(
      stepsList,
      mkStartStep(
        hasAccount ? '1. Account connected' : '1. Connect Google or Zoho account',
        hasAccount,
        () => ctx.onNavigate('Accounts')
      ),
      mkStartStep(hasAi ? '2. AI assistant ready' : '2. Add your AI API key', hasAi, ctx.onJumpToAiSettings),
      mkStartStep('3. Ask AI to find deadlines or add a task', false, () => ctx.onNavigate('Chat'))
    );
    stepsWrap.append(stepsList);
    momCard.append(stepsWrap);
  } else {
    const ringWrap = el('div', 'momentum-ring-wrap');
    add(ringWrap, momentumRing(momentumPct, 84), el('span', 'momentum-ring-val', `${momentumPct}%`));
    const momInfo = el('div', 'momentum-info');
    add(
      momInfo,
      el('p', 'eyebrow', 'Orbit momentum'),
      el('p', 'momentum-big', `${open.length} open · ${completed.length} done`),
      el('p', 'xs muted', `${review.length} need review · ${draftsCount} reply draft${draftsCount === 1 ? '' : 's'}`)
    );
    add(momCard, ringWrap, momInfo);
  }

  // Live Category Sparkline Card
  const barCard = el('section', 'bento-card');
  barCard.append(el('p', 'eyebrow', 'By category'));
  const barStack = el('div', 'cat-bars');
  const barDefs: { label: string; count: number; color: string }[] = [
    { label: 'Exams', count: open.filter(t => t.category === 'exam').length, color: 'var(--acct-4)' },
    {
      label: 'Assignments',
      count: open.filter(t => t.category === 'assignment' || t.kind === 'classroom').length,
      color: 'var(--primary)',
    },
    {
      label: 'Interviews',
      count: open.filter(t => t.category === 'interview' || t.category === 'meeting').length,
      color: 'var(--acct-2)',
    },
    { label: 'Needs review', count: review.length, color: 'var(--acct-3)' },
  ];
  const maxBar = Math.max(1, ...barDefs.map(b => b.count));
  barDefs.forEach(b => {
    const row = el('div', 'cat-bar-row');
    const track = el('div', 'cat-bar-track');
    const fill = el('div', 'cat-bar-fill');
    fill.style.width = `${b.count ? Math.max(14, Math.round((b.count / maxBar) * 100)) : 6}%`;
    fill.style.background = b.count ? b.color : 'var(--border)';
    track.append(fill);
    add(row, el('span', 'cat-bar-label', `${b.label} (${b.count})`), track);
    barStack.append(row);
  });
  barCard.append(barStack);

  add(mid, weekCard, momCard, barCard);
  host.append(mid);

  // 3. Up Next Timeline + Connected Orbit Health
  const grid = el('div', 'columns');
  const upNext = panel();
  const upHead = el('div', 'panel-head');
  const visibleTasks = ctx.selectedDay ? open.filter(t => taskDateKey(t) === ctx.selectedDay) : open;
  add(
    upHead,
    el('h2', '', ctx.selectedDay ? `Scheduled for ${ctx.selectedDay}` : 'Up next on your timeline'),
    actionButton(`View all ${open.length} tasks →`, () => ctx.onNavigate('Tasks'), ctx.isBusy, 'text-button')
  );
  upNext.append(upHead);
  if (!visibleTasks.length) {
    upNext.append(
      empty(
        ctx.selectedDay ? 'Clear horizon on this day' : 'Room to breathe',
        ctx.selectedDay ? 'Click the day pill again to see all open items.' : 'Add a task to start planning your orbit.',
        'tasks'
      )
    );
  } else {
    const list = el('div', 'task-list');
    visibleTasks.slice(0, 4).forEach(t => list.append(renderTaskRow(t, ctx)));
    upNext.append(list);
  }

  const side = panel(
    'Connected orbit health',
    s.app.mode === 'demo'
      ? 'Simulated sample connections. No live Google data is accessed.'
      : 'Saved privately in your OrbitDesk workspace.'
  );
  if (s.accounts.length) {
    const stack = el('div', 'health-stack');
    s.accounts.forEach((a, idx) => {
      const warn = a.status === 'reconnect' || a.status === 'blocked';
      const hc = el('div', `health-card ${warn ? 'warn' : ''}`);
      const orb = el('div', `acc-orb ${warn ? 'warn' : idx % 2 === 1 ? 'violet' : ''}`, a.email[0]?.toUpperCase() || 'G');
      const hcCopy = el('div', 'health-copy');
      const sub = a.error
        ? a.error
        : s.app.mode === 'demo'
          ? 'Sample account · no live connection'
          : `${a.backgroundReady ? 'Background ready' : 'Direct access'} · ${a.lastSync ? ctx.dateLabel(a.lastSync) : 'not synced yet'}`;
      add(hcCopy, el('div', 'health-email', a.email), el('p', `xs ${a.error ? 'amber' : 'subtle'}`, sub));
      const st = a.paused
        ? 'Paused'
        : a.status === 'active'
          ? 'Connected'
          : a.status === 'reconnect'
            ? 'Needs reconnect'
            : a.status === 'blocked'
              ? 'Blocked'
              : 'Disconnected';
      const stKind = a.status === 'active' && !a.paused ? 'teal' : a.status === 'disconnected' ? '' : 'amber';
      add(hc, orb, hcCopy, badge(st, stKind));
      stack.append(hc);
    });
    side.append(stack);
  }

  const hBadges = el('div', 'health-badges');
  const remLabel = s.settings.remindersCalendar
    ? `Reminders: ${ctx.calendarName(s.settings.remindersCalendar.connectionId, s.settings.remindersCalendar.calendarId)}`
    : 'Reminders: Off';
  add(
    hBadges,
    badge(remLabel, s.settings.remindersCalendar ? 'teal wrap' : 'wrap'),
    badge(s.settings.automationEnabled ? 'Automation: Active' : 'Automation: Paused', s.settings.automationEnabled ? 'teal' : ''),
    badge(
      s.settings.aiEnabled && s.settings.aiConsent && isAiLiveConfigured(s)
        ? `AI: ${ctx.providerLabel(getAiStatus(s)?.provider || getAiSettings(s).aiProvider)}`
        : s.app.mode === 'demo'
          ? 'AI: Demo simulation'
          : 'AI is off',
      'purple'
    ),
    badge(syncInfo.text, syncInfo.warn ? 'amber' : 'blue')
  );
  add(side, hBadges, actionButton('Manage connected accounts', () => ctx.onNavigate('Accounts'), ctx.isBusy, 'button secondary full'));

  add(grid, upNext, side);
  host.append(grid);

  // 4. 9 Google Workspace Apps Quick-Access Strip
  const appsCard = el('section', 'bento-card workspace-apps-card');
  const appsHead = el('div', 'week-head');
  add(
    appsHead,
    el('h2', '', 'Connected Google Workspace · 9 apps'),
    actionButton('Manage permissions →', () => ctx.onNavigate('Accounts'), ctx.isBusy, 'text-button')
  );
  const appsGrid = el('div', 'workspace-apps-grid');
  const appDefs: { name: string; glyph: IconName; tone: string; active: boolean; mode: string; target: UiView }[] = [
    {
      name: 'Gmail',
      glyph: 'replies',
      tone: 'coral',
      active: allCaps.has('mail.read') || allCaps.has('mail.send'),
      mode: allCaps.has('mail.send') ? 'Read & Send*' : allCaps.has('mail.read') ? 'Read-only' : 'Opt-in',
      target: 'Replies',
    },
    {
      name: 'Calendar',
      glyph: 'calendar',
      tone: 'azure',
      active: allCaps.has('calendar.list') || allCaps.has('calendar.read') || allCaps.has('calendar.write'),
      mode: allCaps.has('calendar.write')
        ? 'Read & Write'
        : allCaps.has('calendar.read')
          ? 'Read-only'
          : allCaps.has('calendar.list')
            ? 'List only'
            : 'Opt-in',
      target: 'Routing',
    },
    {
      name: 'Classroom',
      glyph: 'cap',
      tone: 'teal',
      active: allCaps.has('classroom.read'),
      mode: allCaps.has('classroom.read') ? 'Read-only' : 'Opt-in',
      target: 'Tasks',
    },
    {
      name: 'Tasks',
      glyph: 'tasks',
      tone: 'azure',
      active: allCaps.has('tasks.read') || allCaps.has('tasks.write'),
      mode: allCaps.has('tasks.write') ? 'Read & Write' : allCaps.has('tasks.read') ? 'Read-only' : 'Opt-in',
      target: 'Tasks',
    },
    {
      name: 'Drive',
      glyph: 'folder',
      tone: 'amber',
      active: allCaps.has('drive.read'),
      mode: allCaps.has('drive.read') ? 'Read-only' : 'Opt-in',
      target: 'Accounts',
    },
    {
      name: 'Docs',
      glyph: 'doc',
      tone: 'info',
      active: allCaps.has('docs.read') || allCaps.has('docs.write'),
      mode: allCaps.has('docs.write') ? 'Read & Write' : allCaps.has('docs.read') ? 'Read-only' : 'Opt-in',
      target: 'Accounts',
    },
    {
      name: 'Sheets',
      glyph: 'table',
      tone: 'teal',
      active: allCaps.has('sheets.read') || allCaps.has('sheets.write'),
      mode: allCaps.has('sheets.write') ? 'Read & Write' : allCaps.has('sheets.read') ? 'Read-only' : 'Opt-in',
      target: 'Accounts',
    },
    {
      name: 'Contacts',
      glyph: 'contacts',
      tone: 'muted',
      active: allCaps.has('contacts.read'),
      mode: allCaps.has('contacts.read') ? 'Read-only' : 'Opt-in',
      target: 'Accounts',
    },
    {
      name: 'Slides',
      glyph: 'slides',
      tone: 'amber',
      active: allCaps.has('slides.read'),
      mode: allCaps.has('slides.read') ? 'Read-only' : 'Opt-in',
      target: 'Accounts',
    },
  ];
  appDefs.forEach(def => {
    const tileBtn = actionButton(
      '',
      () => ctx.onNavigate(def.target),
      ctx.isBusy,
      `ws-app-tile ${def.active ? 'active' : ''}`,
      `${def.name}: ${def.mode}`
    );
    const ico = el('div', `ws-app-icon ${def.tone}`);
    ico.append(icon(def.glyph, 16));
    const txt = el('div', 'ws-app-copy');
    add(txt, el('span', 'ws-app-name', def.name), el('span', 'ws-app-mode', def.mode));
    add(tileBtn, ico, txt);
    appsGrid.append(tileBtn);
  });
  add(appsCard, appsHead, appsGrid);
  host.append(appsCard);
}
