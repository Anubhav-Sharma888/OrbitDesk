import { createHash } from 'node:crypto';
import { expect, test, type BrowserContext } from '@playwright/test';
import type { Command, UiState } from '../../src/shared/contracts';
import { demoState, now } from './fixtures';

type ExtendedState = UiState;

function makeLiveState(customize?: (s: ExtendedState) => void): ExtendedState {
  const base = demoState();
  const state: ExtendedState = {
    ...base,
    app: {
      ...base.app,
      mode: 'live',
      aiConfigured: true,
      ai: {
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        tier: 'free',
        configured: true,
        freePlanConfirmed: true,
        paygConfirmed: false,
        availableModels: ['gemini-3.8-flash'],
        configuredProviders: ['gemini'],
        managedPaygAvailable: false,
      },
    },
    settings: {
      ...base.settings,
      aiEnabled: true,
      aiConsent: true,
    },
    accounts: [...base.accounts],
    messages: [...base.messages],
  };
  customize?.(state);
  return state;
}

async function attachMockRpc(
  context: BrowserContext,
  state: ExtendedState,
  commands: Command[],
  options?: { failConfirmActionId?: string }
) {
  await context.route('**/api/rpc', async route => {
    const command = route.request().postDataJSON() as Command;
    commands.push(command);
    const p = command.payload as Record<string, unknown>;
    let value: unknown;

    if (command.type === 'agent.action.confirm') {
      const id = String(p.id || '');
      if (options?.failConfirmActionId && id === options.failConfirmActionId) {
        await route.fulfill({
          json: {
            ok: false,
            error: { code: 'ACTION_FAILED', message: 'Calendar permission missing.' },
            state,
          },
        });
        return;
      }
      const approve = Boolean(p.approve);
      value = {
        id,
        status: approve ? 'approved' : 'dismissed',
        allowCalendarWrite: Boolean(p.allowCalendarWrite),
        summary: approve ? 'Routine saved.' : 'Action dismissed.',
      };
      // Reflect resolution on the matching pending action inside state
      for (const msg of state.messages) {
        const list = msg.pendingActions;
        if (!Array.isArray(list)) continue;
        for (const act of list) {
          if (act.kind === 'confirm_agent_action' && act.id === id) {
            act.status = approve ? 'executed' : 'dismissed';
          }
        }
      }
    } else if (command.type === 'draft.send') {
      const draft = state.drafts.find(d => d.id === p.id);
      if (draft) {
        draft.status = 'sent';
        draft.version += 1;
      }
    } else if (command.type === 'conversation.create') {
      const ts = new Date(Date.now() + 1000).toISOString();
      const conv = {
        id: `chat-${state.conversations.length + 1}`,
        title: String(p.title || 'New chat'),
        version: 1,
        createdAt: ts,
        updatedAt: ts,
      };
      state.conversations.push(conv);
      value = conv;
    }

    await route.fulfill({ json: { ok: true, state, value } });
  });
}

async function openChatByTitle(page: import('@playwright/test').Page, title = 'Weekly planning') {
  const railChats = page.locator('.haven-rail-chats');
  if (await railChats.isVisible()) {
    await railChats.getByRole('button', { name: title, exact: true }).click();
    return;
  }
  await page.getByRole('button', { name: 'Open menu', exact: true }).click();
  await page.getByTestId('chat-drawer').getByRole('button', { name: title, exact: true }).click();
}

async function openAccountsView(page: import('@playwright/test').Page) {
  const railBtn = page.locator('.haven-rail').getByRole('button', { name: 'Accounts', exact: true });
  if (await railBtn.isVisible()) {
    await railBtn.click();
    return;
  }
  await page.locator('.haven-mobile-nav').getByRole('button', { name: 'Accounts', exact: true }).click();
}

test('confirmAgentActionCardsApproveDismissAndCalendarOptIn', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic Wave 2B mock fixture');
  const commands: Command[] = [];
  const state = makeLiveState(s => {
    s.messages = [
      {
        id: 'msg-confirm-1',
        conversationId: 'chat-1',
        role: 'assistant',
        text: 'Please review these proposed actions before I run them.',
        version: 1,
        createdAt: now,
        pendingActions: [
          {
            kind: 'confirm_agent_action',
            id: 'act-sched-1',
            tool: 'schedule_task_create',
            title: 'Morning Digest Routine',
            summary: 'Runs daily at 08:00 Asia/Kolkata to summarize priority mail.',
            args: { title: 'Morning Digest', frequency: 'daily', timeOfDay: '08:00' },
            status: 'pending',
          },
          {
            kind: 'confirm_agent_action',
            id: 'act-docs-1',
            tool: 'docs_append_text',
            title: 'Append Meeting Notes',
            summary: 'Adds recap lines to your project doc.',
            args: { documentId: 'doc-123', text: 'Next steps captured.' },
            status: 'pending',
          },
          {
            kind: 'confirm_agent_action',
            id: 'act-cal-fail',
            tool: 'calendar_upsert_event_live',
            title: 'Add Lab Deadline',
            summary: 'Creates a 1-hour Calendar block.',
            args: { summary: 'Lab 4 due', start: '2026-12-28T10:00:00Z' },
            status: 'pending',
          },
        ],
      },
    ];
  });
  await attachMockRpc(context, state, commands, { failConfirmActionId: 'act-cal-fail' });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openChatByTitle(page, 'Weekly planning');

  const schedCard = page.locator('[data-action-id="act-sched-1"]');
  const docsCard = page.locator('[data-action-id="act-docs-1"]');
  const failCard = page.locator('[data-action-id="act-cal-fail"]');

  await expect(schedCard).toBeVisible();
  await expect(schedCard).toContainText('schedule_task_create');
  await expect(schedCard).toContainText('Morning Digest');

  // Unchecked by default — LLM can never pre-authorize Calendar writes
  const calCheckbox = schedCard.getByLabel('Allow Calendar writes when this routine runs');
  await expect(calCheckbox).toBeVisible();
  await expect(calCheckbox).not.toBeChecked();

  // Docs card must NOT show the routine Calendar write checkbox
  await expect(docsCard.getByLabel('Allow Calendar writes when this routine runs')).toHaveCount(0);

  // Approve schedule_task_create WITH explicit opt-in checked
  await calCheckbox.check();
  await schedCard.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(schedCard).toHaveAttribute('data-action-status', 'approved');
  await expect(schedCard).toContainText('Approved');
  expect(commands.find(c => c.type === 'agent.action.confirm' && c.payload.id === 'act-sched-1')?.payload).toEqual({
    id: 'act-sched-1',
    approve: true,
    allowCalendarWrite: true,
  });

  // Dismiss docs action
  await docsCard.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(docsCard).toHaveAttribute('data-action-status', 'dismissed');
  await expect(docsCard).toContainText('Dismissed');
  expect(commands.find(c => c.type === 'agent.action.confirm' && c.payload.id === 'act-docs-1')?.payload).toEqual({
    id: 'act-docs-1',
    approve: false,
    allowCalendarWrite: false,
  });

  // Error path updates card state + shows toast
  await failCard.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(failCard).toHaveAttribute('data-action-status', 'failed');
  await expect(failCard).toContainText('Calendar permission missing.');
  await expect(page.locator('#toast-region')).toContainText('Calendar permission missing.');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('confirmReplyIncludesCanonicalSha256BodyHash', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic Wave 2B SHA-256 fixture');
  const commands: Command[] = [];
  const state = makeLiveState(s => {
    s.drafts[0] = {
      ...s.drafts[0],
      id: 'draft-hash',
      version: 3,
      to: ['Zed@Example.com', 'alice@example.com'],
      subject: '  Sync notes  ',
      userContent: 'Line 1\r\nLine 2',
      body: 'Line 1\r\nLine 2\n',
      status: 'draft',
    };
    s.messages = [
      {
        id: 'msg-draft-1',
        conversationId: 'chat-1',
        role: 'assistant',
        text: 'Draft ready.',
        version: 1,
        createdAt: now,
        pendingActions: [
          {
            kind: 'confirm_send_draft',
            draftId: 'draft-hash',
            to: ['Zed@Example.com', 'alice@example.com'],
            subject: '  Sync notes  ',
            bodyPreview: 'Line 1',
            version: 3,
          },
        ],
      },
    ];
  });
  await attachMockRpc(context, state, commands);

  await page.goto('/');
  await openChatByTitle(page, 'Weekly planning');
  await page.getByRole('button', { name: 'Approve & Send', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('I authorize this exact message').check();
  await dialog.getByRole('button', { name: 'Send this exact reply', exact: true }).click();

  const expectedHash = createHash('sha256')
    .update('alice@example.com,zed@example.com\0Sync notes\0Line 1\nLine 2')
    .digest('hex');

  await expect
    .poll(() => commands.find(c => c.type === 'draft.send')?.payload)
    .toEqual({
      id: 'draft-hash',
      version: 3,
      instruction: 'send',
      to: ['Zed@Example.com', 'alice@example.com'],
      subject: '  Sync notes  ',
      bodyHash: expectedHash,
    });
});

test('progressiveSseStreamingRendersTraceAndDeltas', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic SSE streaming fixture');
  const commands: Command[] = [];
  const state = makeLiveState();
  await attachMockRpc(context, state, commands);

  let streamHit = false;
  await context.route('**/api/agent/stream', async route => {
    streamHit = true;
    const reqBody = route.request().postDataJSON() as Command;
    const convId = String(reqBody.payload.conversationId || 'chat-1');
    const finalState: ExtendedState = {
      ...state,
      messages: [
        ...state.messages,
        {
          id: 'msg-u-stream',
          conversationId: convId,
          role: 'user',
          text: String(reqBody.payload.text || ''),
          version: 1,
          createdAt: now,
        },
        {
          id: 'msg-a-stream',
          conversationId: convId,
          role: 'assistant',
          text: 'Hello from streamed Edge agent!',
          version: 1,
          createdAt: now,
          toolTraces: [
            {
              id: 'tr-stream-1',
              tool: 'gmail_list_live',
              args: {},
              summary: 'Fetched 2 emails',
              status: 'ok',
            },
          ],
          agentMeta: { provider: 'gemini', model: 'gemini-3.8-flash', mode: 'live' },
        },
      ],
    };

    const sseBody = [
      'event: trace',
      `data: ${JSON.stringify({ id: 'tr-stream-1', tool: 'gmail_list_live', summary: 'Fetched 2 emails', status: 'ok' })}`,
      '',
      'event: delta',
      `data: ${JSON.stringify({ text: 'Hello from ' })}`,
      '',
      'event: delta',
      `data: ${JSON.stringify({ text: 'streamed Edge agent!' })}`,
      '',
      'event: done',
      `data: ${JSON.stringify({ state: finalState })}`,
      '',
      '',
    ].join('\n');

    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream; charset=utf-8',
      body: sseBody,
    });
  });

  await page.goto('/');
  await openChatByTitle(page, 'Weekly planning');
  const composer = page.locator('textarea[data-focus-key="chat-composer-textarea"]');
  await composer.fill('Check my inbox');
  await page.getByRole('button', { name: 'Ask AI Agent', exact: true }).click();

  await expect.poll(() => streamHit).toBe(true);
  await expect(page.getByText('Hello from streamed Edge agent!', { exact: false })).toBeVisible();
  await expect(page.locator('.trace-group-summary')).toContainText('1 action');
  expect(commands.filter(c => c.type === 'agent.run')).toHaveLength(0);
});

test('zohoConnectCardRegionsAndChipBadgeAcrossViewports', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic Zoho Mail fixture');
  const commands: Command[] = [];
  const state = makeLiveState(s => {
    s.accounts.push({
      id: 'zoho:acct-1',
      provider: 'zoho',
      email: 'team@zoho.in',
      label: 'Zoho Mail',
      status: 'active',
      capabilities: ['mail.read'],
      paused: false,
      lastSync: now,
    });
  });
  await attachMockRpc(context, state, commands);

  // Desktop: verify Zoho chip badge in Chat + Zoho Connect Card in Accounts & Apps
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');

  const accessBar = page.getByTestId('account-access-bar');
  await expect(accessBar.getByText('ZOHO · Draft-only', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await openAccountsView(page);
  const zohoCard = page.getByTestId('zoho-connect-card');
  await expect(zohoCard).toBeVisible();
  await expect(zohoCard).toContainText('Connect Zoho Mail (Read + Draft Only)');
  await expect(zohoCard).toContainText('ZOHO_CLIENT_ID');
  await expect(zohoCard).toContainText('ZOHO_CLIENT_SECRET');
  await expect(page.locator('.zoho-account-card')).toContainText('ZOHO · Draft-only');

  const regionSelect = page.getByTestId('zoho-region-select');
  const connectLink = page.getByTestId('zoho-connect-link');
  const expectedRegions = ['zoho.in', 'zoho.com', 'zoho.eu', 'zoho.com.au', 'zoho.jp', 'zoho.sa', 'zohocloud.ca'];
  for (const region of expectedRegions) {
    await regionSelect.selectOption(region);
    await expect(connectLink).toHaveAttribute('href', `/oauth/zoho/link?region=${encodeURIComponent(region)}`);
  }

  // Microsoft / Outlook & M365 connect card (personal + institute Entra ID)
  const msCard = page.getByTestId('microsoft-connect-card');
  await expect(msCard).toBeVisible();
  await expect(msCard).toContainText('Connect Outlook / Microsoft 365');
  await expect(msCard).toContainText('MICROSOFT_CLIENT_ID');
  await expect(msCard).toContainText('MICROSOFT_CLIENT_SECRET');
  const msTenantSelect = page.getByTestId('microsoft-tenant-select');
  const msConnectLink = page.getByTestId('microsoft-connect-link');
  for (const tenant of ['common', 'consumers', 'organizations']) {
    await msTenantSelect.selectOption(tenant);
    await expect(msConnectLink).toHaveAttribute('href', `/oauth/microsoft/link?tenant=${encodeURIComponent(tenant)}`);
  }

  // Mobile 390x844 overflow check
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(zohoCard).toBeVisible();
  await expect(msCard).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('mentionPickerOpensOnAtFiltersInsertsOnEnterAndFitsMobile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?demo=1');
  const composer = page.locator('textarea[data-focus-key="chat-composer-textarea"]');
  await expect(composer).toBeVisible();

  const picker = page.getByTestId('mention-picker');
  await composer.click();
  await composer.fill('@');
  await expect(picker).toBeVisible();
  await expect(picker).toContainText('@WorkEnvoy');
  await expect(picker).toContainText('@Calendar');

  // Filter and insert via Enter
  await composer.fill('@work');
  await expect(picker).toContainText('@WorkEnvoy');
  await composer.press('Enter');
  await expect(composer).toHaveValue('@WorkEnvoy ');
  await expect(picker).toBeHidden();

  // Filter Workspace app and close with Escape
  await composer.fill('@WorkEnvoy @cal');
  await expect(picker).toBeVisible();
  await expect(picker).toContainText('@Calendar');
  await composer.press('Escape');
  await expect(picker).toBeHidden();

  // Mobile 390x844 overflow check with picker open
  await page.setViewportSize({ width: 390, height: 844 });
  await composer.fill('@');
  await expect(picker).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
