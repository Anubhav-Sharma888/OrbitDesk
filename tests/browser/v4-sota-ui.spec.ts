import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AiUsageSummary, Command, UiState } from '../../src/shared/contracts';
import { demoState, now } from './fixtures';

const DEFAULT_AUDIT_DIR =
  'C:/Users/anubh/.gemini/antigravity/brain/7430ebe3-e6cb-4ce4-91f9-31a0df33340e/scratch/v4_audit';
const SHOULD_CAPTURE =
  process.env.V4_CAPTURE_SCREENSHOTS === '1' ||
  (process.platform === 'win32' && !process.env.CI);
const AUDIT_DIR = process.env.V4_AUDIT_DIR || DEFAULT_AUDIT_DIR;

async function snap(page: Page, filename: string) {
  if (!SHOULD_CAPTURE) return;
  mkdirSync(AUDIT_DIR, { recursive: true });
  await page.screenshot({ path: join(AUDIT_DIR, filename), fullPage: false });
}

function makeRichV4State(customize?: (s: UiState) => void): UiState {
  const base = demoState();
  const futureDate = new Date(Date.now() + 24 * 3600_000).toISOString().slice(0, 10);
  const futureInstant = new Date(Date.now() + 5 * 3600_000).toISOString();
  const usage: AiUsageSummary = {
    dateKey: '2026-12-28',
    monthKey: '2026-12',
    activeProvider: 'gemini',
    activeModel: 'gemini-3.8-flash',
    activeTier: 'free',
    contextWindowLimit: 1_048_576,
    lastTurnTokens: 1_706,
    lastPromptTokens: 1_280,
    lastCompletionTokens: 426,
    requestsToday: 24,
    tokensToday: 38_400,
    requestsMonth: 248,
    tokensMonth: 412_000,
    dailyRequestLimit: 1500,
    monthlyTokenLimit: 10_000_000,
    dailyRequestPct: 1.6,
    monthlyTokenPct: 4.1,
    contextPct: 12,
    budget: {
      dailyRequestLimit: 1500,
      monthlyTokenLimit: 10_000_000,
      currency: 'INR',
      inrPerUsd: 85,
      weeklySpendCapEnabled: false,
    },
    currency: 'INR',
    inrPerUsd: 85,
    weekKey: '2026-W52',
    weekStartIso: '2026-12-21T00:00:00.000Z',
    weekResetLabel: 'Auto-resets Monday 00:00 (Asia/Kolkata)',
    weeklySpendUsd: 0,
    weeklyCapEnabled: false,
    weeklyCapAmount: null,
    weeklyCapUsd: null,
    weeklyRemainingUsd: null,
    weeklySpendPct: 0,
    weeklyCapReached: false,
    nextMilestoneUsd: 1,
    notifiedMilestonesUsd: [],
    activeSpendAlerts: [],
    providers: [
      {
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        tier: 'free',
        requestsToday: 24,
        tokensToday: 38_400,
        requestsMonth: 248,
        tokensMonth: 412_000,
        promptTokensMonth: 310_000,
        completionTokensMonth: 92_000,
        thoughtsTokensMonth: 10_000,
        errors429Today: 0,
        errors503Today: 0,
      },
    ],
    note: 'Tracked from provider token responses; exact billing balance lives in your provider console.',
  };

  const state: UiState = {
    ...base,
    app: {
      ...base.app,
      mode: 'live',
      owner: 'anubhav17826@gmail.com',
      storageReady: true,
      aiConfigured: true,
      setupRequired: [],
      ai: {
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        tier: 'free',
        configured: true,
        freePlanConfirmed: true,
        paygConfirmed: false,
        availableModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
        configuredProviders: ['gemini'],
        managedPaygAvailable: false,
      },
    },
    settings: {
      ...base.settings,
      timeZone: 'Asia/Kolkata',
      automationEnabled: true,
      aiEnabled: true,
      aiConsent: true,
    },
    accounts: [
      {
        id: 'personal',
        email: 'anubhav17826@gmail.com',
        label: 'Personal',
        status: 'active',
        capabilities: [
          'mail.read',
          'mail.send',
          'calendar.list',
          'calendar.read',
          'calendar.write',
          'classroom.read',
          'tasks.read',
          'tasks.write',
          'drive.read',
          'docs.read',
          'docs.write',
          'sheets.read',
          'sheets.write',
          'contacts.read',
          'slides.read',
        ],
        paused: false,
        backgroundReady: true,
        lastSync: now,
      },
      {
        id: 'school',
        email: 'anubhav.26ece@bmu.edu.in',
        label: 'University',
        status: 'reconnect',
        capabilities: ['mail.read', 'classroom.read', 'calendar.read'],
        paused: false,
        error: 'Authorization expired — reconnect to resume sync.',
      },
      {
        id: 'zoho:work',
        provider: 'zoho',
        email: 'anubhav@aviwork.zoho.in',
        label: 'Work Zoho',
        status: 'active',
        capabilities: ['mail.read'],
        paused: false,
        lastSync: now,
      },
    ],
    calendars: [
      { connectionId: 'personal', id: 'primary', summary: 'Personal calendar', writable: true, accessRole: 'owner' },
      { connectionId: 'personal', id: 'readonly', summary: 'University timetable', writable: false, accessRole: 'reader' },
    ],
    tasks: [
      {
        id: 'task-1',
        version: 1,
        title: 'DSP Lab 4 Submission & Viva Prep',
        notes: 'Attach MATLAB plots and filter coefficients.',
        status: 'open',
        kind: 'classroom',
        category: 'assignment',
        officialDue: { kind: 'instant', at: futureInstant, zone: 'Asia/Kolkata' },
        sourceRefs: [{ connectionId: 'school', type: 'classroom', id: 'src-1', courseId: 'dsp', courseworkId: 'lab-4' }],
        confidence: 'clear',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'task-2',
        version: 1,
        title: 'Review Signals Midterm Seating Chart',
        notes: 'Confirm lab room number from coordinator email.',
        status: 'open',
        kind: 'gmail',
        category: 'exam',
        officialDue: { kind: 'date', date: futureDate },
        flagReason: 'Due time unspecified — review before adding to Calendar.',
        sourceRefs: [{ connectionId: 'personal', type: 'gmail', id: 'mail-1' }],
        confidence: 'review',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'task-3',
        version: 1,
        title: 'Submit Circuits Lab 3 Notebook',
        notes: 'Signed off by TA.',
        status: 'complete',
        kind: 'classroom',
        category: 'assignment',
        officialDue: { kind: 'date', date: futureDate },
        sourceRefs: [],
        confidence: 'clear',
        createdAt: now,
        updatedAt: now,
      },
    ],
    drafts: [
      {
        id: 'draft-1',
        version: 2,
        connectionId: 'personal',
        sourceId: 'mail-1',
        threadId: 'th-1',
        messageId: 'rfc-1',
        references: '',
        subject: 'Re: DSP Lab 4 Submission Guidelines',
        to: ['prof.sharma@bmu.edu.in'],
        userContent: 'Thank you Professor — I will upload the MATLAB plots before 5 PM today.',
        body: 'Dear Professor Sharma,\n\nThank you for the update. I will upload the finalized MATLAB plots and lab report before 5 PM today.\n\nBest regards,\nAnubhav',
        status: 'draft',
        rephrased: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'draft-2',
        version: 1,
        connectionId: 'personal',
        sourceId: 'mail-2',
        threadId: 'th-2',
        messageId: 'rfc-2',
        references: '',
        subject: 'Project Sync Agenda',
        to: ['team@aviwork.example'],
        userContent: 'Sharing tomorrow’s sprint priorities.',
        body: 'Hi team,\n\nHere are the three items for tomorrow’s sync.\n\nThanks,\nAnubhav',
        status: 'draft',
        rephrased: false,
        createdAt: now,
        updatedAt: now,
      },
    ],
    sources: [
      {
        connectionId: 'personal',
        id: 'mail-1',
        type: 'gmail',
        title: 'DSP Lab 4 Submission Guidelines',
        text: 'Please submit your lab report and plots by 5 PM.',
        sender: 'prof.sharma@bmu.edu.in',
        threadId: 'th-1',
        receivedAt: now,
        updatedAt: now,
      },
      {
        connectionId: 'personal',
        id: 'mail-2',
        type: 'gmail',
        title: 'Project Sync Agenda',
        text: 'Can you share tomorrow’s sprint priorities?',
        sender: 'team@aviwork.example',
        threadId: 'th-2',
        receivedAt: now,
        updatedAt: now,
      },
    ],
    conversations: [
      {
        id: 'chat-active',
        version: 1,
        title: 'DSP Lab 4 & Reply Draft',
        createdAt: '2026-12-28T08:00:00.000Z',
        updatedAt: '2026-12-28T09:15:00.000Z',
      },
      {
        id: 'chat-confirm',
        version: 1,
        title: 'Calendar Block & Routine',
        createdAt: '2026-12-28T07:00:00.000Z',
        updatedAt: '2026-12-28T08:15:00.000Z',
      },
      {
        id: 'chat-older',
        version: 1,
        title: 'Semester Study Plan',
        createdAt: '2026-12-27T07:00:00.000Z',
        updatedAt: '2026-12-27T18:00:00.000Z',
      },
    ],
    messages: [
      {
        id: 'm-a-1',
        conversationId: 'chat-active',
        role: 'user',
        text: 'Check my DSP Lab 4 email and draft a concise reply to Prof. Sharma.',
        version: 1,
        createdAt: now,
      },
      {
        id: 'm-a-2',
        conversationId: 'chat-active',
        role: 'assistant',
        text: '### DSP Lab 4 Summary\n- Deadline is **today at 5:00 PM IST**.\n- I prepared a reply draft to `prof.sharma@bmu.edu.in` awaiting your explicit approval below.',
        version: 1,
        createdAt: now,
        agentMeta: {
          provider: 'gemini',
          model: 'gemini-3.8-flash',
          mode: 'live',
          usage: { promptTokens: 1280, completionTokens: 426, totalTokens: 1706 },
        },
        toolTraces: [
          { id: 't1', tool: 'gmail_list_live', args: { q: 'DSP Lab 4' }, summary: 'Found 1 matching Gmail thread', status: 'ok' },
          { id: 't2', tool: 'create_reply_draft', args: { draftId: 'draft-1' }, summary: 'Prepared reply draft awaiting approval', status: 'needs_confirmation' },
        ],
        pendingActions: [
          {
            kind: 'confirm_send_draft',
            draftId: 'draft-1',
            to: ['prof.sharma@bmu.edu.in'],
            subject: 'Re: DSP Lab 4 Submission Guidelines',
            bodyPreview: 'Dear Professor Sharma, Thank you for the update. I will upload the finalized MATLAB plots before 5 PM today.',
            version: 2,
          },
        ],
      },
      {
        id: 'm-c-1',
        conversationId: 'chat-confirm',
        role: 'user',
        text: 'Block 2 hours tomorrow for DSP Lab 4 review and set up a weekday morning brief.',
        version: 1,
        createdAt: now,
      },
      {
        id: 'm-c-2',
        conversationId: 'chat-confirm',
        role: 'assistant',
        text: 'I prepared both write actions for your review. Nothing runs until you explicitly approve.',
        version: 1,
        createdAt: now,
        agentMeta: {
          provider: 'gemini',
          model: 'gemini-3.8-flash',
          mode: 'live',
          usage: { promptTokens: 900, completionTokens: 210, totalTokens: 1110 },
        },
        pendingActions: [
          {
            kind: 'confirm_agent_action',
            id: 'act-cal-1',
            tool: 'calendar_upsert_event_live',
            title: 'Create Calendar Block',
            summary: 'Adds a focused 2-hour study block on your Primary calendar.',
            args: {
              connectionId: 'personal',
              calendarId: 'primary',
              summary: 'DSP Lab 4 Review & Plots',
              start: '2026-12-29T10:00:00+05:30',
              end: '2026-12-29T12:00:00+05:30',
              location: 'ECE Lab 204',
              timeZone: 'Asia/Kolkata',
            },
            status: 'pending',
          },
          {
            kind: 'confirm_agent_action',
            id: 'act-fail-1',
            tool: 'docs_append_text',
            title: 'Append Notes to Lab Doc',
            summary: 'Appends your checklist to the shared lab document.',
            args: {
              connectionId: 'personal',
              documentId: 'doc-dsp-lab4',
              text: 'Verify FFT windowing plots before submission.',
            },
            status: 'pending',
          },
        ],
      },
    ],
    routines: [
      {
        id: 'routine-1',
        version: 1,
        title: 'Morning Email & Classroom Brief',
        prompt: 'Summarize unread priority emails and upcoming Classroom assignments.',
        enabled: true,
        frequency: 'weekdays',
        timeOfDay: '08:15',
        timeZone: 'Asia/Kolkata',
        allowCalendarWrite: false,
        lastRunAt: now,
        lastRunStatus: 'success',
        lastRunSummary: 'Reviewed 6 messages and 2 assignments.',
        nextRunAt: futureInstant,
        createdAt: now,
        updatedAt: now,
      },
    ],
    activity: [
      { id: 'act-1', at: now, kind: 'sync', message: 'Synced Personal & Work Zoho accounts.', status: 'success' },
      { id: 'act-2', at: now, kind: 'auth', message: 'University account requires reconnection.', status: 'warning' },
    ],
    aiUsage: usage,
  };
  customize?.(state);
  return state;
}

async function attachMockApi(
  context: BrowserContext,
  state: UiState,
  opts?: { failConfirmActionId?: string }
) {
  await context.route('**/api/push/status', async route => {
    await route.fulfill({ json: { ok: true, hasPushSubscription: false, pushSubscriptionCount: 0 } });
  });
  await context.route('**/api/rpc', async route => {
    const command = route.request().postDataJSON() as Command;
    const p = (command.payload || {}) as Record<string, unknown>;
    if (command.type === 'agent.action.confirm') {
      const id = String(p.id || '');
      if (opts?.failConfirmActionId && id === opts.failConfirmActionId) {
        await route.fulfill({
          json: {
            ok: false,
            error: { code: 'ACTION_FAILED', message: 'Document write permission is unavailable.' },
            state,
          },
        });
        return;
      }
      const approve = Boolean(p.approve);
      for (const m of state.messages) {
        for (const a of m.pendingActions ?? []) {
          if (a.kind === 'confirm_agent_action' && a.id === id) {
            a.status = approve ? 'executed' : 'dismissed';
          }
        }
      }
      await route.fulfill({
        json: {
          ok: true,
          state,
          value: { id, status: approve ? 'approved' : 'dismissed', summary: approve ? 'Saved to Calendar.' : 'Dismissed.' },
        },
      });
      return;
    }
    await route.fulfill({ json: { ok: true, state } });
  });
}

async function addMockSpeech(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.SpeechRecognition = class {
      lang = '';
      continuous = false;
      interimResults = false;
      onresult: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start() {}
      stop() {
        this.onend?.();
      }
    };
  });
}

async function setTheme(page: Page, target: 'light' | 'dark') {
  const current = await page.locator('html').getAttribute('data-theme');
  if (current === target) return;
  const railBtn = page.locator('.haven-rail').getByTestId('theme-toggle');
  if (await railBtn.isVisible()) {
    await railBtn.click();
  } else {
    await page.locator('.app-topbar').getByTestId('theme-toggle').click();
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', target);
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(dims.scrollWidth, `${label}: horizontal overflow ${dims.scrollWidth} > ${dims.innerWidth}`).toBeLessThanOrEqual(
    dims.innerWidth
  );
}

test('v4Desktop1440LightAndDarkProgrammaticChecksAndAuditScreenshots', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic Haven v4.0 audit fixture');
  const state = makeRichV4State();
  await addMockSpeech(page);
  await attachMockApi(context, state, { failConfirmActionId: 'act-fail-1' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  // 1. Desktop Left Rail footer compact (<= 72px) & pinned inside 900px viewport
  const railFooterMetrics = await page.evaluate(() => {
    const footer = document.querySelector('.haven-rail-footer')?.getBoundingClientRect();
    const spend = document.querySelector('.haven-spend-anchor')?.getBoundingClientRect();
    const accounts = document.querySelector('.haven-rail-accounts')?.getBoundingClientRect();
    const scrollEl = document.querySelector('.haven-rail-scroll');
    const h1Count = Array.from(document.querySelectorAll('h1')).filter(el => (el as HTMLElement).offsetParent !== null).length;
    return {
      footerHeight: footer?.height ?? 999,
      footerBottom: footer?.bottom ?? 9999,
      spendTop: spend?.top ?? 9999,
      spendBottom: spend?.bottom ?? 9999,
      footerTop: footer?.top ?? 0,
      accountsBottom: accounts?.bottom ?? 9999,
      railScrollHeight: scrollEl?.scrollHeight ?? 0,
      railClientHeight: scrollEl?.clientHeight ?? 0,
      visibleH1OnChat: h1Count,
    };
  });
  console.log('[v4-telemetry] desktop 1440x900 rail:', JSON.stringify(railFooterMetrics));
  expect.soft(railFooterMetrics.footerHeight, 'Desktop left rail footer <= 72px').toBeLessThanOrEqual(72);
  expect.soft(railFooterMetrics.footerBottom, 'Desktop left rail footer inside 900px').toBeLessThanOrEqual(900.5);
  expect.soft(railFooterMetrics.spendBottom, 'Desktop left rail USAGE & CAPS unclipped above footer').toBeLessThanOrEqual(
    railFooterMetrics.footerTop + 1
  );

  // Composer disabled when empty, enabled when typed, focus-within changes border/shadow
  const sendBtn = page.getByTestId('compose-send-btn');
  const composerArea = page.locator('[data-focus-key="chat-composer-textarea"]');
  await expect(sendBtn).toBeDisabled();

  const beforeFocus = await page.locator('.chat-compose').evaluate(el => {
    const cs = getComputedStyle(el);
    return { border: cs.borderColor, shadow: cs.boxShadow };
  });
  await composerArea.focus();
  const afterFocus = await page.locator('.chat-compose').evaluate(el => {
    const cs = getComputedStyle(el);
    return { border: cs.borderColor, shadow: cs.boxShadow };
  });
  expect(afterFocus.border !== beforeFocus.border || afterFocus.shadow !== beforeFocus.shadow).toBe(true);

  await composerArea.fill('Draft an update for DSP Lab 4');
  await expect(sendBtn).toBeEnabled();
  await composerArea.fill('');
  await expect(sendBtn).toBeDisabled();
  await composerArea.blur();

  // Desktop >=1024px hides duplicate .compose-accounts-trigger in favor of .account-access-bar
  await expect(page.getByTestId('account-access-bar')).toBeVisible();
  await expect(page.getByTestId('compose-accounts-trigger')).toBeHidden();
  await expect(page.getByTestId('account-access-bar')).toContainText('anubhav17826@gmail.com');
  await expect(page.getByTestId('account-access-bar')).toContainText('anubhav@aviwork.zoho.in');

  // Loop Light + Dark across ALL Desktop views for overflow assertions + screenshots
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(page, theme);

    // Ask AI empty
    await page.locator('.haven-rail').getByRole('button', { name: 'Ask AI', exact: true }).click();
    await page.locator('.app-topbar').getByRole('button', { name: 'New chat', exact: true }).click();
    await assertNoHorizontalOverflow(page, `desktop-${theme}-askai-empty`);
    await snap(page, `desktop_${theme}_askai_empty.png`);

    // Ask AI active thread (with confirm_send_draft + deduplicated Pulse rail — single "Reviewing in chat" badge)
    await page.locator('.haven-rail-chats .haven-rail-chat-item', { hasText: 'DSP Lab 4 & Reply Draft' }).click();
    await expect(page.locator('.approval-card')).toBeVisible();
    await expect(page.locator('.haven-pulse-rail')).toContainText('Reviewing in chat');
    await expect(page.locator('.haven-pulse-rail .badge', { hasText: 'Reviewing in chat' })).toHaveCount(1);
    await expect(page.locator('.haven-pulse-rail').getByRole('button', { name: 'Approve & Send', exact: true })).toHaveCount(0);
    await assertNoHorizontalOverflow(page, `desktop-${theme}-askai-active`);
    await snap(page, `desktop_${theme}_askai_active.png`);

    // Ask AI confirm_agent_action card (collapsed JSON by default + .confirm-kv-row human rows)
    await page.locator('.haven-rail-chats .haven-rail-chat-item', { hasText: 'Calendar Block & Routine' }).click();
    const confirmCard = page.locator('[data-action-id="act-cal-1"]');
    await expect(confirmCard).toBeVisible();
    const detailsOpen = await confirmCard.locator('details.confirm-agent-params').evaluate(el => (el as HTMLDetailsElement).open);
    expect(detailsOpen).toBe(false);
    expect(await confirmCard.locator('.confirm-kv-row').count()).toBeGreaterThanOrEqual(3);
    await assertNoHorizontalOverflow(page, `desktop-${theme}-askai-confirm`);
    await snap(page, `desktop_${theme}_askai_confirm.png`);

    // Today: compact briefing strip (<= 140px) + Horizon & Timeline above the fold + unclipped workspace labels
    await page.locator('.haven-rail').getByRole('button', { name: 'Today', exact: true }).click();
    const todayMetrics = await page.evaluate(() => {
      const strip = document.querySelector('.briefing-strip')?.getBoundingClientRect();
      const horizon = document.querySelector('.week-strip')?.getBoundingClientRect();
      const timeline = document.querySelector('.task-list')?.getBoundingClientRect();
      const visibleH1 = Array.from(document.querySelectorAll('h1')).filter(el => (el as HTMLElement).offsetParent !== null).length;
      const clippedLabels = Array.from(document.querySelectorAll('.workspace-apps-grid .ws-app-name, .workspace-apps-grid .ws-app-mode'))
        .map(el => ({ text: el.textContent?.trim() || '', overflow: el.scrollWidth - el.clientWidth }))
        .filter(x => x.overflow > 1);
      return {
        stripHeight: strip?.height ?? 999,
        horizonTop: horizon?.top ?? 9999,
        timelineTop: timeline?.top ?? 9999,
        timelineBottom: timeline?.bottom ?? 9999,
        visibleH1,
        clippedLabels,
      };
    });
    if (theme === 'light') console.log('[v4-telemetry] desktop 1440x900 Today:', JSON.stringify(todayMetrics));
    expect.soft(todayMetrics.stripHeight, 'Today briefing strip <= 140px').toBeLessThanOrEqual(140);
    expect.soft(todayMetrics.horizonTop, 'Today horizon above fold').toBeLessThan(900);
    expect.soft(todayMetrics.timelineTop, 'Today timeline above fold').toBeLessThan(900);
    expect.soft(todayMetrics.visibleH1, 'Today desktop has visible <h1>').toBe(1);
    expect.soft(todayMetrics.clippedLabels, 'Today workspace labels unclipped').toEqual([]);
    await assertNoHorizontalOverflow(page, `desktop-${theme}-today`);
    await snap(page, `desktop_${theme}_today.png`);

    // Drafts
    await page.locator('.haven-rail').getByRole('button', { name: 'Drafts', exact: true }).click();
    await expect(page.locator('.drafts-detail-pane')).toBeVisible();
    await assertNoHorizontalOverflow(page, `desktop-${theme}-drafts`);
    await snap(page, `desktop_${theme}_drafts_list.png`);

    // Schedule
    await page.locator('.haven-rail').getByRole('button', { name: 'Schedule', exact: true }).click();
    await assertNoHorizontalOverflow(page, `desktop-${theme}-schedule`);
    await snap(page, `desktop_${theme}_schedule.png`);

    // Accounts
    await page.locator('.haven-rail').getByRole('button', { name: 'Accounts', exact: true }).click();
    await assertNoHorizontalOverflow(page, `desktop-${theme}-accounts`);
    await snap(page, `desktop_${theme}_accounts.png`);

    // Settings
    await page.locator('.haven-rail').getByRole('button', { name: 'Settings', exact: true }).click();
    await assertNoHorizontalOverflow(page, `desktop-${theme}-settings`);
    await snap(page, `desktop_${theme}_settings.png`);

    // ⌘K / Ctrl+K Command Palette opens, filters views/chats, and navigates on Enter
    await page.keyboard.press('Control+k');
    const cmdk = page.getByTestId('command-palette-dialog');
    await expect(cmdk).toBeVisible();
    await snap(page, `desktop_${theme}_cmdk.png`);
    const cmdkInput = cmdk.getByTestId('cmdk-search-input');
    await cmdkInput.fill('Calendar Block');
    await expect(cmdk.locator('.cmdk-item').first()).toContainText('Calendar Block & Routine');
    await page.keyboard.press('Enter');
    await expect(cmdk).toHaveCount(0);
    await expect(page.locator('[data-action-id="act-cal-1"]')).toBeVisible();
  }

  // Error toast renders .toast.is-error with role="alert" (never green success border)
  await setTheme(page, 'light');
  await page.locator('[data-action-id="act-fail-1"]').getByRole('button', { name: 'Approve', exact: true }).click();
  const errorToast = page.locator('#toast-region .toast.is-error');
  await expect(errorToast).toBeVisible();
  await expect(errorToast).toHaveAttribute('role', 'alert');
  await expect(errorToast).toContainText('Document write permission is unavailable.');
  const toastBorder = await errorToast.evaluate(el => getComputedStyle(el).borderColor);
  expect(toastBorder).not.toBe('rgba(42, 126, 86, 0.28)');
  expect(toastBorder).not.toContain('42, 126, 86');
});

test('v4Mobile390And375LightAndDarkErgonomicsTouchTargetsAndAuditScreenshots', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic Haven v4.0 mobile audit fixture');
  const state = makeRichV4State();
  await addMockSpeech(page);
  await attachMockApi(context, state, { failConfirmActionId: 'act-fail-1' });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');

  // 1. Mobile Ask AI vertical viewport reclamation (>= 56% of 844px) & compact header (<= 64px)
  const mobileAskMetrics = await page.evaluate(() => {
    const topbar = document.querySelector('.app-topbar')?.getBoundingClientRect();
    const header = document.querySelector('.agent-header')?.getBoundingClientRect();
    const wrap = document.querySelector('.chat-messages-wrap')?.getBoundingClientRect();
    const messages = document.querySelector('.chat-messages')?.getBoundingClientRect();
    const dock = document.querySelector('.chat-composer-dock')?.getBoundingClientRect();
    const starters = document.querySelector('.starter-chips-wrap')?.getBoundingClientRect();
    const compose = document.querySelector('.chat-compose')?.getBoundingClientRect();
    const nav = document.querySelector('.haven-mobile-nav')?.getBoundingClientRect();
    const usableH = Math.max(wrap?.height ?? 0, messages?.height ?? 0);
    return {
      topbarHeight: topbar?.height ?? 0,
      headerHeight: header?.height ?? 999,
      usableHeight: usableH,
      usablePct: Number(((usableH / window.innerHeight) * 100).toFixed(1)),
      dockHeight: dock?.height ?? 0,
      startersHeight: starters?.height ?? 0,
      composeHeight: compose?.height ?? 0,
      bottomNavTop: nav?.top ?? 0,
      bottomChromeSpace: window.innerHeight - (dock?.bottom ?? window.innerHeight),
    };
  });
  console.log('[v4-telemetry] mobile 390x844 Ask AI empty:', JSON.stringify(mobileAskMetrics));
  expect.soft(mobileAskMetrics.headerHeight, 'Mobile .agent-header <= 64px').toBeLessThanOrEqual(64);
  expect.soft(mobileAskMetrics.usableHeight, 'Mobile Ask AI usable viewport >= 56% of 844px').toBeGreaterThanOrEqual(844 * 0.56);

  // Composer send button disabled on empty, enabled when typed, focus-within changes border/shadow
  const sendBtn = page.getByTestId('compose-send-btn');
  const composerArea = page.locator('[data-focus-key="chat-composer-textarea"]');
  await expect(sendBtn).toBeDisabled();
  const beforeFocus = await page.locator('.chat-compose').evaluate(el => {
    const cs = getComputedStyle(el);
    return { border: cs.borderColor, shadow: cs.boxShadow };
  });
  await composerArea.focus();
  const afterFocus = await page.locator('.chat-compose').evaluate(el => {
    const cs = getComputedStyle(el);
    return { border: cs.borderColor, shadow: cs.boxShadow };
  });
  expect(afterFocus.border !== beforeFocus.border || afterFocus.shadow !== beforeFocus.shadow).toBe(true);
  await composerArea.fill('Check my deadlines');
  await expect(sendBtn).toBeEnabled();
  await composerArea.fill('');
  await expect(sendBtn).toBeDisabled();
  await composerArea.blur();

  // Zero ghost-sliced pill on mobile: desktop .account-access-bar absent, Accounts (N) trigger opens bottom sheet cleanly
  await expect(page.getByTestId('account-access-bar')).toHaveCount(0);
  const accountsTrigger = page.getByTestId('compose-accounts-trigger');
  await expect(accountsTrigger).toBeVisible();
  await expect(accountsTrigger).toContainText('Accounts (2)');
  await accountsTrigger.click();
  const accountsSheet = page.getByTestId('accounts-popover');
  await expect(accountsSheet).toBeVisible();
  await expect(accountsSheet).toContainText('1 account needs attention');
  await expect(accountsSheet).not.toContainText('+ + Add account');
  await page.waitForTimeout(220);
  await snap(page, 'mobile_light_accounts_sheet.png');
  await assertNoHorizontalOverflow(page, 'mobile-light-accounts-sheet');
  await accountsSheet.getByRole('button', { name: 'Close Accounts for this chat', exact: true }).click();
  await expect(accountsSheet).toHaveCount(0);

  // Mobile Pulse sheet trigger works cleanly
  const pulseTrigger = page.getByTestId('mobile-pulse-trigger');
  await expect(pulseTrigger).toBeVisible();
  await pulseTrigger.click();
  const pulseSheet = page.getByTestId('mobile-pulse-sheet');
  await expect(pulseSheet).toBeVisible();
  const pulseOpacity = await pulseSheet.evaluate(el => Number(getComputedStyle(el).opacity));
  expect.soft(pulseOpacity, 'Mobile pulse sheet stays opaque during slide').toBe(1);
  await page.waitForTimeout(220);
  await snap(page, 'mobile_light_pulse_sheet.png');
  await pulseSheet.getByRole('button', { name: /Close Today/i }).click();
  await expect(pulseSheet).toHaveCount(0);

  // Touch targets on 390x844 (<= 400px): topbar >= 42px, mic & send >= 44px, bottom nav >= 44px
  const checkTouchTargets = async (label: string) => {
    const metrics = await page.evaluate(() => {
      const topbarBtns = Array.from(document.querySelectorAll('.app-topbar button'))
        .filter(el => (el as HTMLElement).offsetParent !== null)
        .map(el => {
          const r = el.getBoundingClientRect();
          return { label: el.getAttribute('aria-label') || el.textContent?.trim(), w: r.width, h: r.height };
        });
      const mic = document.querySelector('.voice-mic-btn')?.getBoundingClientRect();
      const send = document.querySelector('.compose-send-btn')?.getBoundingClientRect();
      const navItems = Array.from(document.querySelectorAll('.haven-mobile-nav-item')).map(el => {
        const r = el.getBoundingClientRect();
        return { label: el.textContent?.trim(), w: r.width, h: r.height };
      });
      return { topbarBtns, mic: mic ? { w: mic.width, h: mic.height } : null, send: send ? { w: send.width, h: send.height } : null, navItems };
    });
    for (const b of metrics.topbarBtns) {
      expect.soft(b.w, `${label} topbar ${b.label} width`).toBeGreaterThanOrEqual(41.5);
      expect.soft(b.h, `${label} topbar ${b.label} height`).toBeGreaterThanOrEqual(41.5);
    }
    expect.soft(metrics.mic?.w, `${label} mic width`).toBeGreaterThanOrEqual(44);
    expect.soft(metrics.mic?.h, `${label} mic height`).toBeGreaterThanOrEqual(44);
    expect.soft(metrics.send?.w, `${label} send width`).toBeGreaterThanOrEqual(44);
    expect.soft(metrics.send?.h, `${label} send height`).toBeGreaterThanOrEqual(44);
    for (const n of metrics.navItems) {
      expect.soft(n.w, `${label} nav ${n.label} width`).toBeGreaterThanOrEqual(44);
      expect.soft(n.h, `${label} nav ${n.label} height`).toBeGreaterThanOrEqual(44);
    }
  };
  await checkTouchTargets('mobile-390');

  // Narrow check at 375x812 (zero overflow + touch targets >= 42px/44px)
  await page.setViewportSize({ width: 375, height: 812 });
  await assertNoHorizontalOverflow(page, 'mobile-375-askai-empty');
  await checkTouchTargets('mobile-375');

  // Return to 390x844 and loop Light + Dark across ALL views + Drawer + Drafts detail + Confirm card
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(page, theme);

    // Ask AI empty
    await page.locator('.haven-mobile-nav').getByRole('button', { name: /^Ask AI/ }).click();
    await page.locator('.app-topbar').getByRole('button', { name: 'New chat', exact: true }).click();
    await assertNoHorizontalOverflow(page, `mobile-${theme}-askai-empty`);
    await snap(page, `mobile_${theme}_askai_empty.png`);

    // Mobile Drawer: Sign out completely visible inside 844px viewport, zero duplicate bottom-dock tabs, body.drawer-open scroll lock
    await page.getByRole('button', { name: 'Open menu', exact: true }).click();
    const drawer = page.getByTestId('chat-drawer');
    await expect(drawer).toBeVisible();
    await expect(page.locator('body')).toHaveClass(/drawer-open/);
    expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).toBe('hidden');
    for (const dup of ['Today', 'Ask AI', 'Drafts', 'Schedule', 'Accounts']) {
      await expect(drawer.getByRole('button', { name: dup, exact: true })).toHaveCount(0);
    }
    const signOutBox = await drawer.getByRole('button', { name: 'Sign out', exact: true }).boundingBox();
    expect(signOutBox).not.toBeNull();
    expect(signOutBox!.y + signOutBox!.height).toBeLessThanOrEqual(844);
    await snap(page, `mobile_${theme}_drawer.png`);

    // Ask AI active thread via Drawer
    await drawer.locator('.drawer-conv-item', { hasText: 'DSP Lab 4 & Reply Draft' }).click();
    await expect(page.locator('.approval-card')).toBeVisible();
    if (theme === 'light') {
      const activeMetrics = await page.evaluate(() => {
        const wrap = document.querySelector('.chat-messages-wrap')?.getBoundingClientRect();
        const messages = document.querySelector('.chat-messages')?.getBoundingClientRect();
        const usableH = Math.max(wrap?.height ?? 0, messages?.height ?? 0);
        return { usableHeight: usableH, usablePct: Number(((usableH / window.innerHeight) * 100).toFixed(1)) };
      });
      console.log('[v4-telemetry] mobile 390x844 Ask AI active:', JSON.stringify(activeMetrics));
    }
    await assertNoHorizontalOverflow(page, `mobile-${theme}-askai-active`);
    await snap(page, `mobile_${theme}_askai_active.png`);

    // Ask AI confirm_agent_action card: collapsed JSON, human KV rows, [Dismiss]/[Approve] side-by-side
    await page.getByRole('button', { name: 'Open menu', exact: true }).click();
    await page.getByTestId('chat-drawer').locator('.drawer-conv-item', { hasText: 'Calendar Block & Routine' }).click();
    const confirmCard = page.locator('[data-action-id="act-cal-1"]');
    await expect(confirmCard).toBeVisible();
    await confirmCard.scrollIntoViewIfNeeded();
    const detailsOpen = await confirmCard.locator('details.confirm-agent-params').evaluate(el => (el as HTMLDetailsElement).open);
    expect(detailsOpen).toBe(false);
    expect(await confirmCard.locator('.confirm-kv-row').count()).toBeGreaterThanOrEqual(3);
    const dismissBox = await confirmCard.getByRole('button', { name: 'Dismiss', exact: true }).boundingBox();
    const approveBox = await confirmCard.getByRole('button', { name: 'Approve', exact: true }).boundingBox();
    expect(dismissBox && approveBox).toBeTruthy();
    expect(Math.abs(dismissBox!.y - approveBox!.y)).toBeLessThanOrEqual(4);
    expect(approveBox!.x).toBeGreaterThanOrEqual(dismissBox!.x + dismissBox!.width - 1);
    // Jump-to-approval pill must stay hidden when a pending approval card is already visible in viewport
    await expect(page.getByTestId('jump-approval-pill')).toBeHidden();
    // Accounts (N) trigger label must stay unclipped in active thread toolbar
    const activeAccountsClip = await page.getByTestId('compose-accounts-trigger').evaluate(el => {
      const lbl = el.querySelector<HTMLElement>('.compose-accounts-label');
      return lbl ? lbl.scrollWidth - lbl.clientWidth : 0;
    });
    expect.soft(activeAccountsClip, `mobile-${theme} Accounts (N) label unclipped`).toBeLessThanOrEqual(1);
    await assertNoHorizontalOverflow(page, `mobile-${theme}-askai-confirm`);
    await snap(page, `mobile_${theme}_askai_confirm.png`);

    // Today
    await page.locator('.haven-mobile-nav').getByRole('button', { name: /^Today/ }).click();
    await assertNoHorizontalOverflow(page, `mobile-${theme}-today`);
    await snap(page, `mobile_${theme}_today.png`);

    // Drafts mobile: list first, then tap draft -> .drafts-shell.is-detail-open + .draft-back-btn + editor near top
    await page.locator('.haven-mobile-nav').getByRole('button', { name: /^Drafts/ }).click();
    const draftsShell = page.locator('.drafts-shell');
    await expect(draftsShell).not.toHaveClass(/is-detail-open/);
    await expect(page.locator('.drafts-list-pane')).toBeVisible();
    await expect(page.locator('.drafts-detail-pane')).toBeHidden();
    await assertNoHorizontalOverflow(page, `mobile-${theme}-drafts-list`);
    await snap(page, `mobile_${theme}_drafts_list.png`);

    await page.locator('.drafts-list-pane .draft-item').first().click();
    await expect(draftsShell).toHaveClass(/is-detail-open/);
    await expect(page.locator('.draft-back-btn')).toBeVisible();
    const editorTop = await page.locator('.drafts-detail-pane').evaluate(el => el.getBoundingClientRect().top);
    expect(editorTop).toBeLessThan(260);
    await assertNoHorizontalOverflow(page, `mobile-${theme}-drafts-detail`);
    await snap(page, `mobile_${theme}_drafts_detail.png`);

    // Schedule
    await page.locator('.haven-mobile-nav').getByRole('button', { name: /^Schedule/ }).click();
    await assertNoHorizontalOverflow(page, `mobile-${theme}-schedule`);
    await snap(page, `mobile_${theme}_schedule.png`);

    // Accounts
    await page.locator('.haven-mobile-nav').getByRole('button', { name: /^Accounts/ }).click();
    await assertNoHorizontalOverflow(page, `mobile-${theme}-accounts`);
    await snap(page, `mobile_${theme}_accounts.png`);

    // Settings
    await page.locator('.app-topbar').getByRole('button', { name: 'Settings', exact: true }).click();
    await assertNoHorizontalOverflow(page, `mobile-${theme}-settings`);
    await snap(page, `mobile_${theme}_settings.png`);
  }
});
