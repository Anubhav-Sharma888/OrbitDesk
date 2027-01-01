import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { AiUsageSummary, Command, UiState } from '../../src/shared/contracts';
import { demoState, now } from './fixtures';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

function makeA11yState(): UiState {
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
    note: 'Tracked from provider token responses.',
  };

  return {
    ...base,
    app: {
      ...base.app,
      mode: 'live',
      owner: 'demo@example.test',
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
        email: 'demo@example.test',
        label: 'Personal',
        status: 'active',
        capabilities: [
          'mail.read',
          'mail.send',
          'calendar.list',
          'calendar.read',
          'calendar.write',
          'classroom.read',
        ],
        paused: false,
        backgroundReady: true,
        lastSync: now,
      },
      {
        id: 'school',
        email: 'student@example.test',
        label: 'University',
        status: 'reconnect',
        capabilities: ['mail.read', 'classroom.read'],
        paused: false,
        error: 'Authorization expired — reconnect to resume sync.',
      },
    ],
    calendars: [
      { connectionId: 'personal', id: 'primary', summary: 'Personal calendar', writable: true, accessRole: 'owner' },
      { connectionId: 'personal', id: 'readonly', summary: 'Shared read-only', writable: false, accessRole: 'reader' },
    ],
    tasks: [
      {
        id: 'task-1',
        version: 1,
        title: 'DSP Lab 4 Submission',
        notes: 'Attach plots and report.',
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
        title: 'Confirm midterm seating chart',
        notes: 'Verify room number from email.',
        status: 'open',
        kind: 'gmail',
        category: 'exam',
        officialDue: { kind: 'date', date: futureDate },
        flagReason: 'Due time unspecified.',
        sourceRefs: [{ connectionId: 'personal', type: 'gmail', id: 'mail-1' }],
        confidence: 'review',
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
        subject: 'Re: DSP Lab 4 Guidelines',
        to: ['prof@example.test'],
        userContent: 'Will upload before 5 PM today.',
        body: 'Dear Professor,\n\nI will upload the lab report before 5 PM today.\n\nBest regards',
        status: 'draft',
        rephrased: false,
        createdAt: now,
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
    ],
    messages: [
      {
        id: 'm-1',
        conversationId: 'chat-active',
        role: 'user',
        text: 'Check my DSP Lab 4 email and draft a reply.',
        version: 1,
        createdAt: now,
      },
      {
        id: 'm-2',
        conversationId: 'chat-active',
        role: 'assistant',
        text: 'I found the deadline for **today at 5:00 PM IST** and prepared a reply draft for your review.',
        version: 1,
        createdAt: now,
        agentMeta: {
          provider: 'gemini',
          model: 'gemini-3.8-flash',
          mode: 'live',
          usage: { promptTokens: 1280, completionTokens: 426, totalTokens: 1706 },
        },
        pendingActions: [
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
      { id: 'act-1', at: now, kind: 'sync', message: 'Synced Personal account.', status: 'success' },
    ],
    aiUsage: usage,
  };
}

async function attachMockApi(
  context: BrowserContext,
  state: UiState,
  opts?: {
    failConfirmActionId?: string;
    holdAgentStream?: () => Promise<void>;
  }
) {
  await context.route('**/api/push/status', async route => {
    await route.fulfill({ json: { ok: true, hasPushSubscription: false, pushSubscriptionCount: 0 } });
  });

  await context.route('**/api/agent/stream', async route => {
    if (opts?.holdAgentStream) {
      await opts.holdAgentStream();
    }
    const payload = [
      `event: delta\ndata: ${JSON.stringify({ text: 'Checked your inbox and calendar.' })}\n\n`,
      `event: done\ndata: ${JSON.stringify({ ok: true, state })}\n\n`,
    ].join('');
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: payload,
    });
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
    }
    if (command.type === 'conversation.create') {
      const created = {
        id: `chat-${state.conversations.length + 1}`,
        title: String(p.title || 'New chat'),
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      state.conversations.push(created);
      await route.fulfill({ json: { ok: true, state, value: created } });
      return;
    }
    if (command.type === 'agent.run' && opts?.holdAgentStream) {
      await opts.holdAgentStream();
    }
    await route.fulfill({ json: { ok: true, state } });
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

type ViewName = 'Today' | 'Ask AI' | 'Drafts' | 'Schedule' | 'Accounts' | 'Settings';

async function navigateDesktop(page: Page, view: ViewName) {
  await page.locator('.haven-rail').getByRole('button', { name: view, exact: true }).click();
  if (view === 'Ask AI') {
    const item = page.locator('.haven-rail-chats .haven-rail-chat-item', { hasText: 'DSP Lab 4 & Reply Draft' });
    if (await item.isVisible()) {
      await item.click();
    }
  }
}

async function navigateMobile(page: Page, view: ViewName) {
  if (view === 'Settings') {
    await page.locator('.app-topbar').getByRole('button', { name: 'Settings', exact: true }).click();
    return;
  }
  await page.locator('.haven-mobile-nav').getByRole('button', { name: new RegExp(`^${view}`) }).click();
}

interface SevereViolation {
  view: string;
  id: string;
  impact: string | null | undefined;
  help: string;
  nodes: Array<{ target: unknown; html: string; failureSummary?: string }>;
}

async function scanSevereA11y(page: Page, label: string): Promise<SevereViolation[]> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  const severe = results.violations.filter(v => v.impact === 'critical' || v.impact === 'serious');
  const formatted: SevereViolation[] = severe.map(v => ({
    view: label,
    id: v.id,
    impact: v.impact,
    help: v.help,
    nodes: v.nodes.map(n => ({
      target: n.target,
      html: n.html,
      failureSummary: n.failureSummary,
    })),
  }));
  console.log(
    `[axe-audit] ${label}: passes=${results.passes.length} severe=${severe.length} totalViolations=${results.violations.length}`
  );
  if (severe.length > 0) {
    console.log(`[axe-violations] ${label}:`, JSON.stringify(formatted, null, 2));
  }
  return formatted;
}

async function assertZeroCriticalOrSeriousA11y(page: Page, label: string) {
  const formatted = await scanSevereA11y(page, label);
  expect(
    formatted,
    `${label} had ${formatted.length} critical/serious WCAG violations:\n${JSON.stringify(formatted, null, 2)}`
  ).toEqual([]);
}

const VIEWS: ViewName[] = ['Today', 'Ask AI', 'Drafts', 'Schedule', 'Accounts', 'Settings'];

for (const theme of ['light', 'dark'] as const) {
  test(`wcagAuditDesktop1440_${theme}_allViews`, async ({ page, context }) => {
    test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic offline a11y fixture');
    test.setTimeout(60_000);
    const state = makeA11yState();
    await attachMockApi(context, state);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await setTheme(page, theme);

    const allSevere: SevereViolation[] = [];
    for (const view of VIEWS) {
      await navigateDesktop(page, view);
      allSevere.push(...(await scanSevereA11y(page, `desktop-1440-${theme}-${view}`)));
      if (view === 'Settings') {
        await page.getByRole('tab', { name: 'Memory', exact: true }).click();
        await expect(page.getByTestId('memory-scope-bar')).toBeVisible();
        allSevere.push(...(await scanSevereA11y(page, `desktop-1440-${theme}-Settings-Memory`)));
      }
    }
    expect(
      allSevere,
      `desktop-1440-${theme} had ${allSevere.length} critical/serious WCAG violation groups:\n${JSON.stringify(allSevere, null, 2)}`
    ).toEqual([]);
  });

  test(`wcagAuditMobile390_${theme}_allViews`, async ({ page, context }) => {
    test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic offline a11y fixture');
    test.setTimeout(60_000);
    const state = makeA11yState();
    await attachMockApi(context, state);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await setTheme(page, theme);

    const allSevere: SevereViolation[] = [];
    for (const view of VIEWS) {
      await navigateMobile(page, view);
      allSevere.push(...(await scanSevereA11y(page, `mobile-390-${theme}-${view}`)));
    }
    expect(
      allSevere,
      `mobile-390-${theme} had ${allSevere.length} critical/serious WCAG violation groups:\n${JSON.stringify(allSevere, null, 2)}`
    ).toEqual([]);
  });
}

test('keyboardNavigationCommandPaletteDialogsFocusRingAndAriaLive', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic offline a11y fixture');

  let releaseStream = () => {};
  let streamGate = new Promise<void>(resolve => {
    releaseStream = resolve;
  });

  const state = makeA11yState();
  await attachMockApi(context, state, {
    failConfirmActionId: 'act-fail-1',
    holdAgentStream: () => streamGate,
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  // 1. Visible focus ring on composer (.chat-compose:focus-within changes border/shadow)
  const composer = page.locator('[data-focus-key="chat-composer-textarea"]');
  await expect(composer).toBeVisible();
  const composeBefore = await page.locator('.chat-compose').evaluate(el => {
    const cs = getComputedStyle(el);
    return { borderColor: cs.borderColor, boxShadow: cs.boxShadow, outline: cs.outline };
  });
  await composer.focus();
  await expect(composer).toBeFocused();
  const composeAfter = await page.locator('.chat-compose').evaluate(el => {
    const cs = getComputedStyle(el);
    return { borderColor: cs.borderColor, boxShadow: cs.boxShadow, outline: cs.outline };
  });
  expect(
    composeAfter.borderColor !== composeBefore.borderColor ||
      composeAfter.boxShadow !== composeBefore.boxShadow ||
      composeAfter.outline !== composeBefore.outline,
    'Composer must display a visible focus ring/highlight when focused'
  ).toBe(true);

  // 2. Command Palette: Control+k opens, focuses combobox, arrow keys move active descendant, Escape closes & restores focus
  await page.keyboard.press('Control+k');
  const cmdk = page.getByTestId('command-palette-dialog');
  await expect(cmdk).toBeVisible();
  const cmdkInput = cmdk.getByTestId('cmdk-search-input');
  await expect(cmdkInput).toBeFocused();
  await expect(cmdkInput).toHaveAttribute('role', 'combobox');
  await expect(cmdkInput).toHaveAttribute('aria-controls', 'cmdk-listbox');

  const firstActive = await cmdkInput.getAttribute('aria-activedescendant');
  expect(firstActive).toBeTruthy();
  await page.keyboard.press('ArrowDown');
  const secondActive = await cmdkInput.getAttribute('aria-activedescendant');
  expect(secondActive).toBeTruthy();
  expect(secondActive).not.toBe(firstActive);

  await assertZeroCriticalOrSeriousA11y(page, 'desktop-1440-light-command-palette');

  await page.keyboard.press('Escape');
  await expect(cmdk).toHaveCount(0);
  await expect(composer).toBeFocused();

  // 3. aria-live presence for streaming/thinking announcements
  await composer.fill('Summarize my upcoming lab deadlines');
  await page.getByTestId('compose-send-btn').click();
  const liveBubble = page.locator('[data-testid="agent-stream-bubble"], .thinking-bubble').first();
  await expect(liveBubble).toBeVisible();
  await expect(liveBubble).toHaveAttribute('role', 'status');
  await expect(liveBubble).toHaveAttribute('aria-live', 'polite');

  releaseStream();
  await expect(liveBubble).toHaveCount(0);

  // 4. aria-live presence for toast announcements (assertive error toast + polite offline/online status)
  await page.locator('.haven-rail-chats .haven-rail-chat-item', { hasText: 'DSP Lab 4 & Reply Draft' }).click();
  await page.locator('[data-action-id="act-fail-1"]').getByRole('button', { name: 'Approve', exact: true }).click();
  const errorToast = page.locator('#toast-region .toast.is-error');
  await expect(errorToast).toBeVisible();
  await expect(errorToast).toHaveAttribute('role', 'alert');
  await expect(errorToast).toHaveAttribute('aria-live', 'assertive');

  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  const offlineBanner = page.getByTestId('offline-banner');
  await expect(offlineBanner).toBeVisible();
  await expect(offlineBanner).toHaveAttribute('aria-live', 'polite');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));

  // 5. Dialog Escape-to-close on Settings -> Workspace -> Danger Zone Delete My Data modal
  await navigateDesktop(page, 'Settings');
  await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
  await page.locator('.setup-checklist').getByRole('button', { name: 'Delete My Data', exact: true }).click();
  const dangerDialog = page.locator('dialog.danger-delete-modal');
  await expect(dangerDialog).toBeVisible();
  await assertZeroCriticalOrSeriousA11y(page, 'desktop-1440-light-danger-dialog');
  await page.keyboard.press('Escape');
  await expect(dangerDialog).toHaveCount(0);

  // Reset gate reference cleanly
  streamGate = Promise.resolve();
});
