import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AiUsageSummary, Command, ScheduledRoutine, UiState } from '../../src/shared/contracts';
import { demoState, now } from './fixtures';

const ARTIFACT_DIR = 'C:/Users/anubh/.gemini/antigravity/brain/a7454b41-fe96-4622-934b-005aa25f025d';

function makePaygUsage(overrides: Partial<AiUsageSummary> = {}): AiUsageSummary {
  return {
    dateKey: '2026-12-25',
    monthKey: '2026-12',
    activeProvider: 'openai',
    activeModel: 'gpt-6.2-sol',
    activeTier: 'byok_payg',
    contextWindowLimit: 128_000,
    lastTurnTokens: 2_400,
    lastPromptTokens: 1_900,
    lastCompletionTokens: 500,
    requestsToday: 18,
    tokensToday: 42_000,
    requestsMonth: 120,
    tokensMonth: 320_000,
    dailyRequestLimit: 1500,
    monthlyTokenLimit: 10_000_000,
    dailyRequestPct: 1.2,
    monthlyTokenPct: 3.2,
    contextPct: 1.88,
    budget: {
      dailyRequestLimit: 1500,
      monthlyTokenLimit: 10_000_000,
      currency: 'INR',
      inrPerUsd: 85,
      weeklySpendCapEnabled: true,
      weeklySpendCapAmount: 200,
    },
    currency: 'INR',
    inrPerUsd: 85,
    weekKey: '2026-W52',
    weekStartIso: '2026-12-21T00:00:00.000Z',
    weekResetLabel: 'Auto-resets Monday 00:00 (Asia/Kolkata)',
    weeklySpendUsd: 1.67, // ~ ₹142
    weeklyCapEnabled: true,
    weeklyCapAmount: 200,
    weeklyCapUsd: 200 / 85,
    weeklyRemainingUsd: Math.max(0, 200 / 85 - 1.67),
    weeklySpendPct: 71,
    weeklyCapReached: false,
    nextMilestoneUsd: 2,
    notifiedMilestonesUsd: [1],
    activeSpendAlerts: [
      {
        id: 'alert-1',
        milestoneUsd: 1,
        spendUsd: 1.67,
        currency: 'INR',
        inrPerUsd: 85,
        weekKey: '2026-W52',
        createdAt: now,
      },
    ],
    providers: [
      {
        provider: 'openai',
        model: 'gpt-6.2-sol',
        tier: 'byok_payg',
        requestsToday: 18,
        tokensToday: 42_000,
        requestsMonth: 120,
        tokensMonth: 320_000,
        promptTokensMonth: 240_000,
        completionTokensMonth: 80_000,
        thoughtsTokensMonth: 0,
        errors429Today: 0,
        errors503Today: 0,
      },
    ],
    note: 'Tracked from provider token responses; exact billing balance lives in your provider console.',
    ...overrides,
  };
}

class V24MockRpc {
  state: UiState;
  commands: Command[] = [];

  constructor(customize?: (s: UiState) => void) {
    const base = demoState();
    this.state = {
      ...base,
      app: {
        ...base.app,
        mode: 'live',
        aiConfigured: true,
        ai: {
          provider: 'openai',
          model: 'gpt-6.2-sol',
          tier: 'byok_payg',
          configured: true,
          freePlanConfirmed: false,
          paygConfirmed: true,
          availableModels: ['gpt-6.2-sol', 'gpt-6-luna'],
          configuredProviders: ['openai'],
          managedPaygAvailable: false,
        },
      },
      settings: {
        ...base.settings,
        aiEnabled: true,
        aiConsent: true,
        aiProvider: 'openai',
        aiModel: 'gpt-6.2-sol',
        aiBillingTier: 'byok_payg',
      },
      aiUsage: makePaygUsage(),
      routines: [
        {
          id: 'routine-existing',
          version: 1,
          title: 'Daily Inbox Pulse',
          prompt: 'Summarize unread priority emails.',
          enabled: true,
          frequency: 'daily',
          timeOfDay: '08:00',
          timeZone: 'Asia/Kolkata',
          allowCalendarWrite: false,
          conversationId: 'chat-1',
          lastRunAt: now,
          lastRunStatus: 'success',
          lastRunSummary: 'Summarized 3 unread emails.',
          nextRunAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
          runHistory: [
            { runAt: now, status: 'ok', summary: 'Summarized 3 unread emails.', conversationId: 'chat-1' },
            { runAt: now, status: 'error', summary: 'Transient timeout on secondary inbox.' },
          ],
          createdAt: now,
          updatedAt: now,
        },
      ],
      activity: [
        ...base.activity,
        {
          id: 'act-warn-1',
          at: now,
          kind: 'sync.now',
          message: 'Synced 2 account(s) with 1 warning(s) for anubhav17826@gmail.com.',
          status: 'warning',
        },
      ],
    };
    customize?.(this.state);
  }

  async attach(context: BrowserContext) {
    await context.route('**/api/rpc', async route => {
      const command = route.request().postDataJSON() as Command;
      this.commands.push(command);
      const p = command.payload as Record<string, any>;
      let value: unknown;

      if (command.type === 'auth.logout') {
        await route.fulfill({ json: { ok: true, value: { loggedOut: true } } });
        return;
      }

      if (command.type === 'ai.usage.alerts.dismiss' && this.state.aiUsage) {
        const alertId = p.alertId;
        this.state.aiUsage.activeSpendAlerts = alertId
          ? this.state.aiUsage.activeSpendAlerts.filter(a => a.id !== alertId)
          : [];
        value = { dismissed: 1 };
      } else if (command.type === 'ai.usage.week.reset' && this.state.aiUsage) {
        this.state.aiUsage = {
          ...this.state.aiUsage,
          weeklySpendUsd: 0,
          weeklySpendPct: 0,
          weeklyCapReached: false,
          weeklyRemainingUsd: this.state.aiUsage.weeklyCapUsd,
          nextMilestoneUsd: 1,
          notifiedMilestonesUsd: [],
          activeSpendAlerts: [],
        };
        value = { weekKey: this.state.aiUsage.weekKey, weeklySpendUsd: 0 };
      } else if (command.type === 'ai.usage.budget.save' && this.state.aiUsage) {
        const currency = p.currency === 'USD' ? 'USD' : 'INR';
        const inrPerUsd = Number(p.inrPerUsd ?? 85);
        const capEnabled = Boolean(p.weeklySpendCapEnabled);
        const capAmount = capEnabled && p.weeklySpendCapAmount ? Number(p.weeklySpendCapAmount) : null;
        const capUsd = capAmount !== null ? (currency === 'INR' ? capAmount / inrPerUsd : capAmount) : null;
        const spendPct = capUsd && capUsd > 0 ? Math.min(100, (this.state.aiUsage.weeklySpendUsd / capUsd) * 100) : 0;
        this.state.aiUsage = {
          ...this.state.aiUsage,
          currency,
          inrPerUsd,
          weeklyCapEnabled: capEnabled,
          weeklyCapAmount: capAmount,
          weeklyCapUsd: capUsd,
          weeklyRemainingUsd: capUsd !== null ? Math.max(0, capUsd - this.state.aiUsage.weeklySpendUsd) : null,
          weeklySpendPct: spendPct,
          weeklyCapReached: capUsd !== null && this.state.aiUsage.weeklySpendUsd >= capUsd,
          budget: {
            ...this.state.aiUsage.budget,
            dailyRequestLimit: Number(p.dailyRequestLimit ?? this.state.aiUsage.dailyRequestLimit),
            monthlyTokenLimit: Number(p.monthlyTokenLimit ?? this.state.aiUsage.monthlyTokenLimit),
            currency,
            inrPerUsd,
            weeklySpendCapEnabled: capEnabled,
            ...(capAmount !== null ? { weeklySpendCapAmount: capAmount } : {}),
          },
        };
        value = { budget: this.state.aiUsage.budget };
      } else if (command.type === 'routine.save') {
        const list = this.state.routines ?? [];
        const created: ScheduledRoutine = {
          id: p.id || `routine-${list.length + 1}`,
          version: p.id ? 2 : 1,
          title: String(p.title),
          prompt: String(p.prompt),
          enabled: p.enabled !== false,
          frequency: p.frequency,
          timeOfDay: String(p.timeOfDay || '08:00'),
          ...(p.runDate ? { runDate: String(p.runDate) } : {}),
          ...(p.intervalHours ? { intervalHours: Number(p.intervalHours) } : {}),
          ...(p.dayOfWeek !== undefined ? { dayOfWeek: Number(p.dayOfWeek) } : {}),
          ...(p.dayOfMonth !== undefined ? { dayOfMonth: Number(p.dayOfMonth) } : {}),
          allowCalendarWrite: Boolean(p.allowCalendarWrite),
          timeZone: String(p.timeZone || 'Asia/Kolkata'),
          ...(Array.isArray(p.allowedConnectionIds) ? { allowedConnectionIds: p.allowedConnectionIds } : {}),
          nextRunAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
          createdAt: now,
          updatedAt: now,
        };
        this.state.routines = [...list.filter(r => r.id !== created.id), created];
        value = created;
      } else if (command.type === 'conversation.create') {
        const c = {
          id: `chat-${this.state.conversations.length + 1}`,
          title: String(p.title || 'New chat'),
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        this.state.conversations.push(c);
        value = c;
      }

      await route.fulfill({ json: { ok: true, state: this.state, value } });
    });
  }
}

test('signInGoogleButtonSilentRefreshSignOutAndSwitchServer', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic auth & native bridge fixture');
  mkdirSync(ARTIFACT_DIR, { recursive: true });

  // 1. Unauthenticated Quiet Studio Google Sign-In screen with native bridge Switch server
  await context.route('**/api/rpc', async route => {
    await route.fulfill({
      status: 401,
      json: { ok: false, error: { code: 'UNAUTHENTICATED', message: 'Sign in required.' } },
    });
  });

  await page.addInitScript(() => {
    (window as any).__serverDialogs = 0;
    (window as any).__themeModes = [];
    (window as any).OrbitDeskNative = {
      isNative: () => true,
      getServerUrl: () => 'https://orbitdesk-edge.example.workers.dev',
      getSessionToken: () => '',
      openServerDialog: () => {
        (window as any).__serverDialogs += 1;
      },
      setThemeMode: (mode: string) => {
        (window as any).__themeModes.push(mode);
      },
    };
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in with Google', exact: true })).toBeVisible();
  const googleBtn = page.getByRole('button', { name: 'Continue with Google', exact: true });
  await expect(googleBtn).toBeVisible();
  await expect(googleBtn.locator('svg.google-mark-svg')).toBeVisible();
  await expect(page.getByTestId('auth-server-pill')).toContainText('orbitdesk-edge.example.workers.dev');
  await page.getByRole('button', { name: 'Switch server', exact: true }).click();
  expect(await page.evaluate(() => (window as any).__serverDialogs)).toBe(1);
  await page.screenshot({ path: join(ARTIFACT_DIR, 'v24-signin-light.png'), fullPage: true });

  // 2. HTTP 401 triggers single silent refreshSession() retry and succeeds!
  await context.unroute('**/api/rpc');
  const rpc = new V24MockRpc();
  let authHeaders: string[] = [];
  await context.route('**/api/rpc', async route => {
    const auth = route.request().headers()['authorization'] || '';
    authHeaders.push(auth);
    if (auth === 'Bearer expired-token') {
      await route.fulfill({
        status: 401,
        json: { ok: false, error: { code: 'UNAUTHENTICATED', message: 'Expired' } },
      });
      return;
    }
    const cmd = route.request().postDataJSON() as Command;
    rpc.commands.push(cmd);
    if (cmd.type === 'auth.logout') {
      await route.fulfill({ json: { ok: true, value: { loggedOut: true } } });
      return;
    }
    await route.fulfill({ json: { ok: true, state: rpc.state } });
  });

  await page.addInitScript(() => {
    (window as any).__refreshCalls = 0;
    (window as any).__signOutCalls = 0;
    (window as any).__serverDialogs = 0;
    (window as any).__token = 'expired-token';
    (window as any).OrbitDeskNative = {
      isNative: () => true,
      getServerUrl: () => 'https://orbitdesk-edge.example.workers.dev',
      getSessionToken: () => (window as any).__token,
      refreshSession: () => {
        (window as any).__refreshCalls += 1;
        (window as any).__token = 'fresh-30d-token';
        return 'fresh-30d-token';
      },
      signOut: () => {
        (window as any).__signOutCalls += 1;
      },
      openServerDialog: () => {
        (window as any).__serverDialogs += 1;
      },
      setThemeMode: () => {},
    };
  });

  await page.goto('/');
  await expect(page.getByTestId('compose-accounts-trigger')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__refreshCalls)).toBe(1);
  expect(authHeaders).toEqual(['Bearer expired-token', 'Bearer fresh-30d-token']);

  // Drawer footer (mobile 390x844) has Switch server & Sign out
  await page.getByRole('button', { name: 'Open menu', exact: true }).click();
  const drawer = page.getByTestId('chat-drawer');
  await expect(drawer.getByRole('button', { name: 'Switch server', exact: true })).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  await drawer.getByRole('button', { name: 'Switch server', exact: true }).click();
  expect(await page.evaluate(() => (window as any).__serverDialogs)).toBe(1);

  // Settings -> Session sub-tab has Switch server & Sign out
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Session', exact: true }).click();
  const sessionCard = page.locator('#settings-session-card');
  await expect(sessionCard).toContainText('orbitdesk-edge.example.workers.dev');
  await sessionCard.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.poll(() => rpc.commands.some(c => c.type === 'auth.logout')).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).__signOutCalls)).toBe(1);
});

async function openSeededChat(page: Page, title = 'Weekly planning') {
  const railChats = page.locator('.haven-rail-chats');
  if (await railChats.isVisible()) {
    await railChats.getByRole('button', { name: title, exact: true }).click();
    return;
  }
  await page.getByRole('button', { name: 'Open menu', exact: true }).click();
  await page.getByTestId('chat-drawer').getByRole('button', { name: title, exact: true }).click();
}

test('weeklySpendingCapValidationMeterMilestoneBannerResetAndMobile369HeaderFix', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic weekly spend fixture');
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  const rpc = new V24MockRpc(s => {
    s.messages = [
      {
        id: 'm1',
        conversationId: 'chat-1',
        role: 'user',
        text: 'Summarize my semester deadlines.',
        version: 1,
        createdAt: now,
      },
      {
        id: 'm2',
        conversationId: 'chat-1',
        role: 'assistant',
        text: '### Upcoming Deadlines\n- Submit **Circuits Lab** via `classroom_read` ([View Event](https://calendar.google.com/event?eid=1))\n- Unsafe link test: [Bad](javascript:alert(1)) and *italic note*',
        version: 1,
        createdAt: now,
        agentMeta: { provider: 'openai', model: 'gpt-6.2-sol', mode: 'live', usage: { promptTokens: 1900, completionTokens: 500, totalTokens: 2400 } },
        pendingActions: [
          {
            kind: 'calendar_event_saved',
            connectionId: 'personal',
            calendarId: 'primary',
            calendarSummary: 'Personal calendar',
            eventId: 'allday-1',
            summary: 'New Year Holiday',
            start: '2026-01-01',
            end: '2026-01-02',
            timeZone: 'Asia/Kolkata',
            action: 'created',
            htmlLink: 'https://calendar.google.com/calendar/event?eid=allday',
          },
        ],
      },
    ];
  });
  await rpc.attach(context);

  // Test on exact live Android device CSS viewport: 369x732
  await page.setViewportSize({ width: 369, height: 732 });
  await page.goto('/');
  await openSeededChat(page);

  // Compact mobile header pill reflects weekly spend percentage & opens Usage & Caps
  const pill = page.getByTestId('agent-compact-pill');
  await expect(pill).toBeVisible();
  await expect(pill).toContainText('71%');

  // Dismissible Spend Milestone Alert Banner
  const banner = page.getByTestId('spend-milestone-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('Paid API spend crossed $1');

  // Markdown rendered cleanly without raw ### or raw [label](url), and All-Day event shows "(All day)"
  await expect(page.locator('.message.assistant h4.md-h3')).toHaveText('Upcoming Deadlines');
  await expect(page.locator('.message.assistant strong')).toHaveText('Circuits Lab');
  await expect(page.locator('.message.assistant code.inline-code')).toHaveText('classroom_read');
  const mdLink = page.locator('.message.assistant a.md-link');
  await expect(mdLink).toHaveCount(1);
  await expect(mdLink).toHaveAttribute('href', 'https://calendar.google.com/event?eid=1');
  await expect(mdLink).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(page.locator('.calendar-action-card')).toContainText('Jan 1 (All day)');
  await expect(page.locator('.calendar-action-card')).not.toContainText('5:30 AM');

  // Composer draft preserved across account toggle in mobile Accounts sheet and theme toggle
  const composer = page.getByLabel('Ask OrbitDesk');
  await composer.fill('Keep this unsent draft safely');
  await page.getByTestId('compose-accounts-trigger').click();
  const accountsSheet = page.getByTestId('accounts-popover');
  await expect(accountsSheet).toBeVisible();
  await accountsSheet.locator('input[type="checkbox"]:not(:disabled)').first().click();
  await accountsSheet.getByRole('button', { name: 'Close Accounts for this chat', exact: true }).click();
  await expect(composer).toHaveValue('Keep this unsent draft safely');
  await page.locator('.app-topbar').getByTestId('theme-toggle').click();
  await expect(composer).toHaveValue('Keep this unsent draft safely');
  await page.locator('.app-topbar').getByTestId('theme-toggle').click();

  // Zero horizontal overflow on 369x732 Chat
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: join(ARTIFACT_DIR, 'v24-chat-mobile-369.png'), fullPage: true });

  // Dismiss spend milestone alert banner
  await banner.getByRole('button', { name: 'Dismiss spend milestone alert', exact: true }).click();
  await expect.poll(() => rpc.commands.some(c => c.type === 'ai.usage.alerts.dismiss')).toBe(true);
  await expect(page.getByTestId('spend-milestone-banner')).toHaveCount(0);

  // Jump via Chat usage pill -> Settings -> Usage & Caps
  await pill.click();
  const usageCard = page.locator('#ai-usage-card');
  await expect(usageCard).toBeVisible();

  // USB QA P0 check: .ai-usage-head-left MUST NOT crush into a narrow column on 369px!
  const headLeftBox = await usageCard.locator('.ai-usage-head-left').boundingBox();
  expect(headLeftBox).not.toBeNull();
  expect(headLeftBox!.width).toBeGreaterThanOrEqual(260);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await usageCard.screenshot({ path: join(ARTIFACT_DIR, 'v24-usage-caps-mobile-369.png') });

  // INR min ₹100 inline validation
  await usageCard.getByLabel('Weekly spending cap', { exact: true }).fill('50');
  await usageCard.getByRole('button', { name: 'Save budget', exact: true }).click();
  await expect(usageCard.getByRole('alert')).toContainText('Minimum weekly spending cap is ₹100');
  expect(rpc.commands.filter(c => c.type === 'ai.usage.budget.save')).toHaveLength(0);

  // Valid INR save
  await usageCard.getByLabel('Weekly spending cap', { exact: true }).fill('500');
  await usageCard.getByRole('button', { name: 'Save budget', exact: true }).click();
  await expect
    .poll(() => rpc.commands.find(c => c.type === 'ai.usage.budget.save')?.payload)
    .toMatchObject({ currency: 'INR', weeklySpendCapEnabled: true, weeklySpendCapAmount: 500 });

  // Reset weekly spend to $0
  await page.getByTestId('reset-weekly-spend-btn').click();
  await expect.poll(() => rpc.commands.some(c => c.type === 'ai.usage.week.reset')).toBe(true);
  await expect(usageCard.locator('#weekly-spend-section')).toContainText('₹0');
});

test('scheduledTasksAll6SchedulesCalendarOptInScheduleFromChatAndUsbFixes', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic Scheduled Tasks & USB QA fixture');
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  const rpc = new V24MockRpc(s => {
    s.messages = [
      {
        id: 'm-sched',
        conversationId: 'chat-1',
        role: 'user',
        text: 'Check my inbox for exam updates every morning.',
        version: 1,
        createdAt: now,
      },
    ];
  });
  await rpc.attach(context);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openSeededChat(page);

  // 1. Schedule button on Chat message pre-fills modal with prompt and active account chip
  await page.getByRole('button', { name: 'Schedule this prompt', exact: true }).first().click();
  const chatSchedDlg = page.getByRole('dialog');
  await expect(chatSchedDlg).toBeVisible();
  await expect(chatSchedDlg.getByLabel('Prompt')).toHaveValue('Check my inbox for exam updates every morning.');
  await chatSchedDlg.getByRole('button', { name: 'Close dialog', exact: true }).click();

  // 2. #Routines hash alias works and opens Schedule view
  await page.evaluate(() => {
    location.hash = 'Routines';
  });
  await expect(page.locator('.app-topbar-title')).toHaveText('Schedule');
  await expect(page.getByTestId('routine-templates')).toBeVisible();
  const existingRow = page.locator('[data-routine-id="routine-existing"]');
  await expect(existingRow).toContainText('Next run in');
  await expect(existingRow.getByRole('button', { name: 'Open last thread', exact: true })).toBeVisible();
  await existingRow.locator('.routine-history-summary').click();
  await expect(existingRow).toContainText('Transient timeout on secondary inbox.');
  await page.screenshot({ path: join(ARTIFACT_DIR, 'v24-scheduled-tasks-desktop.png'), fullPage: true });

  // 3. Starter template + all 6 frequencies + Calendar opt-in toggle
  await page.getByRole('button', { name: 'Use template: Deadline Calendar Sync', exact: true }).click();
  const dlg = page.getByRole('dialog');
  const freqSel = dlg.getByLabel('Schedule frequency', { exact: true });
  const freqVals = await freqSel.locator('option').evaluateAll(opts => opts.map(o => (o as HTMLOptionElement).value));
  expect(freqVals).toEqual(['once', 'hourly', 'daily', 'weekdays', 'weekly', 'monthly']);

  await freqSel.selectOption('once');
  await expect(dlg.getByLabel('Run date')).toBeVisible();
  await freqSel.selectOption('hourly');
  await expect(dlg.getByLabel('Repeat every (hours)')).toBeVisible();
  await freqSel.selectOption('monthly');
  await expect(dlg.getByLabel('Day of month (1–31)')).toBeVisible();
  await dlg.getByLabel('Day of month (1–31)').fill('15');
  await dlg.getByLabel('Time', { exact: true }).fill('09:15');
  const calOptIn = dlg.getByLabel('Allow Google Calendar updates on writable calendars', { exact: true });
  await expect(calOptIn).toBeChecked();
  await dlg.getByRole('button', { name: 'Save task', exact: true }).click();

  await expect
    .poll(() => rpc.commands.find(c => c.type === 'routine.save')?.payload)
    .toMatchObject({
      frequency: 'monthly',
      dayOfMonth: 15,
      allowCalendarWrite: true,
    });

  // 4. USB QA Fixes: #Replies select not blank (after opening collapsible + New draft), #Activity clean Warning badge, 9-App Picker close button on top row on 369px
  await page.setViewportSize({ width: 369, height: 732 });
  await page.evaluate(() => {
    location.hash = 'Replies';
  });
  await page.getByRole('button', { name: 'Create new draft', exact: true }).click();
  const replySelect = page.getByLabel('Message to reply to');
  expect(await replySelect.evaluate(el => (el as HTMLSelectElement).selectedIndex)).toBe(0);

  await page.evaluate(() => {
    location.hash = 'Activity';
  });
  await expect(page.locator('.activity-list .badge', { hasText: 'Warning' }).first()).toBeVisible();
  await expect(page.locator('.activity-list .badge', { hasText: 'unknown' })).toHaveCount(0);

  await page.evaluate(() => {
    location.hash = 'Accounts';
  });
  await page.getByRole('button', { name: 'Apps & access', exact: true }).first().click();
  const pickerDlg = page.getByRole('dialog');
  const titleBox = await pickerDlg.locator('.modal-title').boundingBox();
  const closeBox = await pickerDlg.locator('.modal-close').boundingBox();
  expect(titleBox && closeBox).toBeTruthy();
  // Close button stays on the right side on the top row (not wrapped below onto the left)
  expect(closeBox!.x).toBeGreaterThan(titleBox!.x + titleBox!.width - 4);
  expect(Math.abs(closeBox!.y - titleBox!.y)).toBeLessThan(24);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
