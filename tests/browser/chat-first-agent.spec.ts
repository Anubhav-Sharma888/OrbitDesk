import { expect, test, type BrowserContext } from '@playwright/test';
import type { ChatMessage, Command, UiState } from '../../src/shared/contracts';
import { demoState, now } from './fixtures';

class ChatFirstMockRpc {
  state: UiState;
  commands: Command[] = [];

  constructor(customize?: (s: UiState) => void) {
    this.state = demoState();
    this.state.app = {
      ...this.state.app,
      mode: 'live',
      aiConfigured: true,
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
    };
    this.state.settings = {
      ...this.state.settings,
      aiEnabled: true,
      aiConsent: true,
    };
    customize?.(this.state);
  }

  async attach(context: BrowserContext) {
    await context.route('**/api/rpc', async route => {
      const command = route.request().postDataJSON() as Command;
      this.commands.push(command);
      const p = command.payload as Record<string, any>;
      let value: unknown;

      if (command.type === 'agent.run') {
        const conv = this.state.conversations.find(c => c.id === p.conversationId);
        if (conv && Array.isArray(p.allowedConnectionIds)) {
          conv.allowedConnectionIds = [...p.allowedConnectionIds];
        }
        const userMsg: ChatMessage = {
          id: `msg-${this.state.messages.length + 1}`,
          conversationId: String(p.conversationId),
          role: 'user',
          text: String(p.text),
          version: 1,
          createdAt: now,
        };
        const assistantMsg: ChatMessage = {
          id: `msg-${this.state.messages.length + 2}`,
          conversationId: String(p.conversationId),
          role: 'assistant',
          text: 'Done — checked your scoped accounts.',
          version: 1,
          createdAt: now,
          agentMeta: { provider: 'gemini', model: 'gemini-3.8-flash', mode: 'live' },
        };
        this.state.messages.push(userMsg, assistantMsg);
        value = { message: assistantMsg };
      } else if (command.type === 'settings.save') {
        this.state.settings = { ...this.state.settings, ...(p.settings || {}) };
      } else if (command.type === 'draft.send') {
        const draft = this.state.drafts.find(d => d.id === p.id);
        if (draft) {
          draft.status = 'sent';
          draft.version += 1;
        }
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

test('opensDirectlyToChatFirstScreen', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic Chat-First mock fixture');
  const rpc = new ChatFirstMockRpc();
  await rpc.attach(context);

  // Desktop light & dark
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');

  await expect(page.getByRole('button', { name: 'Open menu', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'OrbitDesk', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New chat', exact: true })).toBeVisible();
  await expect(page.getByTestId('theme-toggle')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByTestId('account-access-bar')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Summarize my Classroom & Gmail', exact: true })).toBeVisible();

  // No 8-tab bar visible until drawer opens
  await expect(page.getByTestId('chat-drawer')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Dashboard', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Routing', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Activity', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Accounts', exact: true })).toHaveCount(0);

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);

  await page.getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(darkBg).not.toBe(lightBg);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Mobile dark & light
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('togglesAccountChipsAndPassesAllowedConnectionIds', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic multi-account mock fixture');
  const rpc = new ChatFirstMockRpc(s => {
    s.accounts = [
      {
        id: 'personal',
        email: 'anubhav@gmail.com',
        label: 'Personal',
        status: 'active',
        capabilities: ['mail.read', 'mail.send', 'calendar.list', 'calendar.read', 'calendar.write'],
        paused: false,
        lastSync: now,
      },
      {
        id: 'bmu',
        email: 'anubhav.26ece@bmu.edu.in',
        label: 'BMU Edu',
        status: 'active',
        capabilities: ['mail.read', 'classroom.read'],
        paused: false,
        lastSync: now,
      },
      {
        id: 'stale',
        email: 'stale@example.test',
        label: 'Reconnect',
        status: 'reconnect',
        capabilities: ['mail.read'],
        paused: false,
        error: 'Expired',
      },
      {
        id: 'paused-acc',
        email: 'paused@example.test',
        label: 'Paused',
        status: 'active',
        capabilities: ['mail.read'],
        paused: true,
      },
    ];
  });
  await rpc.attach(context);

  await page.goto('/');
  const bar = page.getByTestId('account-access-bar');
  await expect(bar).toBeVisible();

  const personalChip = bar.getByRole('button', { name: /anubhav@gmail\.com/i });
  const bmuChip = bar.getByRole('button', { name: /bmu\.edu\.in/i });
  await expect(personalChip).toHaveAttribute('aria-pressed', 'true');
  await expect(bmuChip).toHaveAttribute('aria-pressed', 'true');
  await expect(bar.getByText(/stale@example\.test/i)).toHaveCount(0);
  await expect(bar.getByText(/paused@example\.test/i)).toHaveCount(0);
  await expect(bar.getByRole('button', { name: '+ Add', exact: true })).toBeVisible();

  // Toggle off bmu.edu.in
  await bmuChip.click();
  await expect(bmuChip).toHaveAttribute('aria-pressed', 'false');

  await page.getByRole('button', { name: 'What needs my review?', exact: true }).click();
  await expect
    .poll(() => {
      const runs = rpc.commands.filter(c => c.type === 'agent.run');
      return runs.length ? runs[runs.length - 1].payload : undefined;
    })
    .toEqual({
      conversationId: 'chat-1',
      text: 'What needs my review?',
      allowedConnectionIds: ['personal'],
    });

  // Reload persists allowedConnectionIds from conversation state
  await page.reload();
  const barAfter = page.getByTestId('account-access-bar');
  await expect(barAfter.getByRole('button', { name: /anubhav@gmail\.com/i })).toHaveAttribute('aria-pressed', 'true');
  await expect(barAfter.getByRole('button', { name: /bmu\.edu\.in/i })).toHaveAttribute('aria-pressed', 'false');

  await page.getByRole('button', { name: 'Summarize my Classroom & Gmail', exact: true }).click();
  await expect
    .poll(() => rpc.commands.filter(c => c.type === 'agent.run').length)
    .toBe(2);
  expect(rpc.commands.filter(c => c.type === 'agent.run')[1].payload).toEqual({
    conversationId: 'chat-1',
    text: 'Summarize my Classroom & Gmail',
    allowedConnectionIds: ['personal'],
  });

  // + Add chip navigates to Accounts
  await page.getByTestId('account-access-bar').getByRole('button', { name: '+ Add', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Connected Orbit', exact: true })).toBeVisible();
});

test('showsOneTapAiActivationBannerWhenKeyReady', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic AI activation mock fixture');
  const rpc = new ChatFirstMockRpc(s => {
    s.settings = {
      ...s.settings,
      aiEnabled: false,
      aiConsent: false,
    };
  });
  await rpc.attach(context);

  await page.goto('/');
  const banner = page.getByTestId('ai-activate-banner');
  await expect(banner).toBeVisible();
  await expect(page.getByText('Bring Your Own API Key', { exact: true })).toHaveCount(0);
  await expect(banner.locator('p')).toHaveCSS('color', 'rgb(63, 72, 80)');
  await page.getByTestId('theme-toggle').click();
  await expect(banner.locator('p')).toHaveCSS('color', 'rgb(191, 199, 210)');
  await page.getByTestId('theme-toggle').click();

  await banner.getByRole('button', { name: 'Enable OrbitDesk Agent', exact: true }).click();
  await expect
    .poll(() => rpc.commands.find(c => c.type === 'settings.save')?.payload)
    .toMatchObject({
      settings: {
        aiEnabled: true,
        aiConsent: true,
      },
    });
  await expect(page.getByTestId('ai-activate-banner')).toHaveCount(0);
});

test('rendersActionCardsAndAttachmentsXssSafely', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic action card & XSS fixture');
  const xssImg = '<img src=x onerror="window.xssHit=true">';
  const xssScript = '<script>window.xssHit=true</script>';

  const rpc = new ChatFirstMockRpc(s => {
    s.drafts[0] = {
      ...s.drafts[0],
      id: 'draft-1',
      version: 2,
      to: ['prof@bmu.edu.in'],
      subject: `Lab update ${xssScript}`,
      userContent: 'Full draft body line 1\nFull draft body line 2',
      body: 'Full draft body line 1\nFull draft body line 2',
      status: 'draft',
      gmailDraftId: 'g-draft-1',
      gmailDraftUrl: 'https://mail.google.com/mail/#drafts?compose=abc',
    };
    s.messages = [
      {
        id: 'msg-action-cards',
        conversationId: 'chat-1',
        role: 'assistant',
        text: 'Prepared your draft, updated Calendar, and linked your Classroom items.',
        version: 1,
        createdAt: now,
        agentMeta: { provider: 'gemini', model: 'gemini-3.8-flash', mode: 'live' },
        toolTraces: [
          {
            id: 'tr-1',
            tool: 'read_attachment',
            args: { filename: `notes-${xssImg}.pdf` },
            summary: `Parsed attachment notes-${xssImg}.pdf`,
            status: 'ok',
          },
        ],
        pendingActions: [
          {
            kind: 'confirm_send_draft',
            draftId: 'draft-1',
            to: ['prof@bmu.edu.in'],
            subject: `Lab update ${xssScript}`,
            bodyPreview: 'Full draft body line 1',
            version: 2,
            gmailDraftId: 'g-draft-1',
            gmailDraftUrl: 'https://mail.google.com/mail/#drafts?compose=abc',
          },
          {
            kind: 'calendar_event_saved',
            connectionId: 'personal',
            calendarId: 'primary',
            calendarSummary: 'Personal calendar',
            eventId: 'evt-1',
            summary: `Submit lab ${xssImg}`,
            start: '2026-12-23T14:30:00.000Z',
            end: '2026-12-23T15:30:00.000Z',
            timeZone: 'Asia/Kolkata',
            action: 'created',
            htmlLink: 'javascript:window.xssHit=true',
          },
          {
            kind: 'calendar_event_saved',
            connectionId: 'personal',
            calendarId: 'primary',
            calendarSummary: 'Personal calendar',
            eventId: 'evt-2',
            summary: 'Office hours',
            start: '2026-12-24T05:30:00.000Z',
            end: '2026-12-24T06:30:00.000Z',
            timeZone: 'Asia/Kolkata',
            action: 'updated',
            htmlLink: 'https://calendar.google.com/calendar/event?eid=xyz',
          },
          {
            kind: 'calendar_event_saved',
            connectionId: 'personal',
            calendarId: 'primary',
            calendarSummary: 'Personal calendar',
            eventId: 'evt-3',
            summary: 'Insecure http event',
            start: '2026-12-24T07:00:00.000Z',
            end: '2026-12-24T08:00:00.000Z',
            timeZone: 'Asia/Kolkata',
            action: 'created',
            htmlLink: 'http://calendar.google.com/calendar/event?eid=insecure',
          },
          {
            kind: 'calendar_event_saved',
            connectionId: 'personal',
            calendarId: 'primary',
            calendarSummary: 'Personal calendar',
            eventId: 'evt-4',
            summary: 'Userinfo spoof event',
            start: '2026-12-24T09:00:00.000Z',
            end: '2026-12-24T10:00:00.000Z',
            timeZone: 'Asia/Kolkata',
            action: 'created',
            htmlLink: 'https://calendar.google.com@evil.example/phish',
          },
          {
            kind: 'classroom_turn_in_link',
            connectionId: 'personal',
            courseName: 'Circuits 101',
            title: `Assignment 3 ${xssImg}`,
            submissionState: 'CREATED',
            late: true,
            dueText: 'Dec 25, 11:59 PM',
            url: 'https://classroom.google.com/c/1/a/2',
          },
          {
            kind: 'classroom_turn_in_link',
            connectionId: 'personal',
            courseName: 'Signals 201',
            title: 'Quiz 2',
            submissionState: 'NEW',
            url: 'javascript:alert(1)',
          },
          {
            kind: 'classroom_turn_in_link',
            connectionId: 'personal',
            courseName: 'Lab 401',
            title: 'Lab 4',
            submissionState: 'RECLAIMED_BY_STUDENT',
            url: 'https://classroom.google.com/c/1/a/4',
          },
        ],
      },
    ];
  });
  await rpc.attach(context);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');

  // XSS check: zero script execution and literal text rendering
  expect(await page.evaluate(() => (window as any).xssHit)).toBeUndefined();
  expect(await page.locator('img[src="x"]').count()).toBe(0);
  expect(await page.locator('a[href^="javascript:"]').count()).toBe(0);
  expect(await page.locator('a[href^="http://"]').count()).toBe(0);
  expect(await page.locator('a[href*="evil.example"]').count()).toBe(0);
  await expect(page.getByText(`Parsed attachment notes-${xssImg}.pdf`, { exact: true })).toBeVisible();
  await expect(page.getByText(`Lab update ${xssScript}`, { exact: true })).toBeVisible();
  await expect(page.getByText(`Submit lab ${xssImg}`, { exact: true })).toBeVisible();
  await expect(page.getByText(`Assignment 3 ${xssImg}`, { exact: true })).toBeVisible();

  // Gmail Drafts safe link
  const gmailLink = page.getByRole('link', { name: 'Open in Gmail Drafts', exact: true });
  await expect(gmailLink).toHaveAttribute('href', 'https://mail.google.com/mail/#drafts?compose=abc');
  await expect(gmailLink).toHaveAttribute('rel', 'noopener noreferrer');

  // Calendar cards: Created + Updated, toast fires, javascript:/http:/userinfo rejected, https:// rendered
  await expect(page.getByText('Created', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Updated', { exact: true })).toBeVisible();
  const calLinks = page.getByRole('link', { name: 'View in Calendar', exact: true });
  await expect(calLinks).toHaveCount(1);
  await expect(calLinks).toHaveAttribute('href', 'https://calendar.google.com/calendar/event?eid=xyz');

  const toasts = page.locator('[role="status"]');
  const initialToastCount = await toasts.count();
  expect(initialToastCount).toBeGreaterThan(0);

  // Unrelated re-render (theme toggle) must NOT duplicate calendar toasts
  await page.getByTestId('theme-toggle').click();
  expect(await toasts.count()).toBe(initialToastCount);

  // Classroom turn-in cards
  await expect(page.getByText('Attached · Not turned in', { exact: true })).toBeVisible();
  await expect(page.getByText('Missing', { exact: true })).toBeVisible();
  await expect(page.getByText('Reclaimed', { exact: true })).toBeVisible();
  await expect(page.getByText('Late', { exact: true })).toBeVisible();
  const turnInLinks = page.getByRole('link', { name: 'Open Assignment to Turn In', exact: true });
  await expect(turnInLinks).toHaveCount(2);

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Approve & Send opens confirmReply modal right inside Chat and requires checkbox
  await page.getByRole('button', { name: 'Approve & Send', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('account-access-bar')).toBeAttached();
  await expect(dialog).toContainText('Full draft body line 2');
  const sendBtn = dialog.getByRole('button', { name: 'Send this exact reply', exact: true });
  await expect(sendBtn).toBeDisabled();
  expect(rpc.commands.filter(c => c.type === 'draft.send')).toHaveLength(0);

  await dialog.getByLabel('I authorize this exact message').check();
  await expect(sendBtn).toBeEnabled();
  await sendBtn.click();
  await expect
    .poll(() => rpc.commands.find(c => c.type === 'draft.send')?.payload)
    .toEqual({ id: 'draft-1', version: 2, instruction: 'send' });
});

test('drawerListsPrimaryLinksAndCollapsedLegacyViews', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic drawer navigation fixture');
  const rpc = new ChatFirstMockRpc();
  await rpc.attach(context);

  await page.goto('/');
  const menuBtn = page.getByRole('button', { name: 'Open menu', exact: true });
  await menuBtn.click();

  const drawer = page.getByTestId('chat-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole('button', { name: '+ New chat', exact: true })).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Weekly planning', exact: true })).toBeVisible();

  // Top-level primary entries
  await expect(drawer.getByRole('button', { name: 'Accounts', exact: true })).toBeVisible();
  const pendingDraftsBtn = drawer.getByRole('button', { name: 'Pending Drafts', exact: true });
  await expect(pendingDraftsBtn).toBeVisible();
  await expect(pendingDraftsBtn).toContainText('1');
  await expect(drawer.getByRole('button', { name: 'AI & Settings', exact: true })).toBeVisible();

  // Legacy views sit inside a collapsed <details> element
  const legacyGroup = drawer.locator('details', { hasText: 'Workspace Views' });
  await expect(legacyGroup).toBeVisible();
  expect(await legacyGroup.getAttribute('open')).toBeNull();
  for (const label of ['Dashboard', 'Tasks', 'Routing', 'Activity']) {
    await expect(legacyGroup.getByRole('button', { name: label, exact: true })).toBeHidden();
  }

  // Expanding reveals them
  await legacyGroup.locator('summary').click();
  for (const label of ['Dashboard', 'Tasks', 'Routing', 'Activity']) {
    await expect(legacyGroup.getByRole('button', { name: label, exact: true })).toBeVisible();
  }

  // Escape closes drawer and restores focus to Open menu
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chat-drawer')).toHaveCount(0);
  await expect(menuBtn).toBeFocused();
});
