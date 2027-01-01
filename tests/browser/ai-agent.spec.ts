import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { Command, UiState } from '../../src/shared/contracts';
import { demoState, now } from './fixtures';

type AiStateFixture = Omit<UiState, 'app'> & {
  app: Omit<UiState['app'], 'ai'> & {
    ai?: {
      provider:
        | 'gemini'
        | 'openai'
        | 'anthropic'
        | 'groq'
        | 'openrouter'
        | 'deepseek'
        | 'mistral'
        | 'xai'
        | 'together'
        | 'fireworks'
        | 'custom';
      model: string;
      tier: 'free' | 'byok_payg';
      configured: boolean;
      freePlanConfirmed: boolean;
      paygConfirmed: boolean;
      availableModels: string[];
      configuredProviders: (
        | 'gemini'
        | 'openai'
        | 'anthropic'
        | 'groq'
        | 'openrouter'
        | 'deepseek'
        | 'mistral'
        | 'xai'
        | 'together'
        | 'fireworks'
        | 'custom'
      )[];
      managedPaygAvailable: false;
    };
  };
};

class AgentMockRpc {
  state: AiStateFixture;
  commands: Command[] = [];

  constructor(configureAi = true, mode: 'demo' | 'live' = 'demo') {
    const base = demoState();
    this.state = {
      ...base,
      app: {
        ...base.app,
        mode,
        aiConfigured: configureAi,
        ai: {
          provider: 'gemini',
          model: 'gemini-3.8-flash',
          tier: 'free',
          configured: configureAi,
          freePlanConfirmed: configureAi,
          paygConfirmed: false,
          availableModels: [
            'gemini-3.8-flash',
            'gemini-4-hydrogen',
            'gemini-3.5-flash-lite',
            'gemini-3.1-flash-lite',
          ],
          configuredProviders: configureAi ? ['gemini'] : [],
          managedPaygAvailable: false,
        },
      },
      settings: {
        ...base.settings,
        aiEnabled: configureAi,
        aiConsent: configureAi,
      },
    };
  }

  async attach(context: BrowserContext) {
    await context.route('**/api/rpc', async route => {
      const command = route.request().postDataJSON() as Command;
      this.commands.push(command);
      const p = command.payload as Record<string, any>;
      let value: unknown;

      if (command.type === 'conversation.create') {
        const ts = new Date(Date.now() + 1000 * (this.state.conversations.length + 1)).toISOString();
        const conv = {
          id: `chat-${this.state.conversations.length + 1}`,
          title: String(p.title || 'New chat'),
          version: 1,
          createdAt: ts,
          updatedAt: ts,
          ...(Array.isArray(p.allowedConnectionIds) ? { allowedConnectionIds: [...p.allowedConnectionIds] } : {}),
        };
        this.state.conversations.push(conv);
        value = conv;
      } else if (command.type === 'agent.run') {
        const userMsg = {
          id: `msg-${this.state.messages.length + 1}`,
          conversationId: String(p.conversationId),
          role: 'user' as const,
          text: String(p.text),
          version: 1,
          createdAt: now,
        };
        const assistantMsg = {
          id: `msg-${this.state.messages.length + 2}`,
          conversationId: String(p.conversationId),
          role: 'assistant' as const,
          text: '**Summary:** I reviewed your *read-only* Classroom & Gmail items using `list_sources` and prepared a reply draft for your approval. Nothing has been sent.',
          version: 1,
          createdAt: now,
          agentMeta: {
            provider: 'gemini',
            model: 'gemini-3.8-flash',
            mode: this.state.app.mode,
          },
          toolTraces: [
            {
              id: 'trace-1',
              tool: 'list_sources',
              args: { type: 'all', limit: 10 },
              summary: 'Checked 2 Classroom & Gmail items',
              status: 'ok',
            },
            {
              id: 'trace-2',
              tool: 'add_to_calendar',
              args: { calendarId: 'readonly', title: 'Circuits lab' },
              summary: 'Blocked write to read-only calendar',
              status: 'error',
            },
            {
              id: 'trace-3',
              tool: 'create_reply_draft',
              args: { sourceId: 'mail-1', subject: 'Re: Project catch-up' },
              summary: 'Prepared reply draft awaiting human approval',
              status: 'needs_confirmation',
            },
          ],
          pendingActions: [
            {
              kind: 'confirm_send_draft',
              draftId: 'draft-1',
              to: ['colleague@example.test'],
              subject: 'Re: Project catch-up',
              bodyPreview: 'Thanks for checking in — the prototype is on track and ready for review.',
              version: 1,
            },
          ],
        };
        this.state.messages.push(userMsg as any, assistantMsg as any);
        value = { message: assistantMsg };
      } else if (command.type === 'settings.save') {
        this.state.settings = { ...this.state.settings, ...(p.settings || {}) };
        if (this.state.app.ai && p.settings) {
          this.state.app.ai = {
            ...this.state.app.ai,
            provider: p.settings.aiProvider || this.state.app.ai.provider,
            model: p.settings.aiModel || this.state.app.ai.model,
            tier: p.settings.aiBillingTier || this.state.app.ai.tier,
          };
        }
      } else if (command.type === 'message.append') {
        this.state.messages.push({
          id: `msg-${this.state.messages.length + 1}`,
          conversationId: String(p.conversationId),
          role: 'user',
          text: String(p.text),
          version: 1,
          createdAt: now,
        });
      }

      await route.fulfill({ json: { ok: true, state: this.state, value } });
    });
  }
}

async function openView(page: Page, view: string) {
  const railLabels: Record<string, string> = {
    Dashboard: 'Today',
    Chat: 'Ask AI',
    Replies: 'Drafts',
    Routines: 'Schedule',
    Accounts: 'Accounts',
    Settings: 'Settings',
    Tasks: 'Task Triage',
    Routing: 'Routing Rules',
    Activity: 'Activity Log',
  };
  const rail = page.locator('.haven-rail');
  if (await rail.isVisible()) {
    await rail.getByRole('button', { name: railLabels[view] ?? view, exact: true }).click();
    return;
  }
  const dockLabels: Record<string, string> = {
    Dashboard: 'Today',
    Chat: 'Ask AI',
    Replies: 'Drafts',
    Routines: 'Schedule',
    Accounts: 'Accounts',
  };
  if (dockLabels[view]) {
    await page.locator('.haven-mobile-nav').getByRole('button', { name: new RegExp(`^${dockLabels[view]}(\\s*\\(|$)`) }).click();
    return;
  }
  const drawerLabels: Record<string, string> = {
    Tasks: 'Task Triage',
    Routing: 'Routing Rules',
    Activity: 'Activity Log',
    Settings: 'Settings',
  };
  await page.getByRole('button', { name: 'Open menu', exact: true }).click();
  const drawer = page.getByTestId('chat-drawer');
  await drawer.getByRole('button', { name: drawerLabels[view] ?? view, exact: true }).click();
}

test('desktopChatStarterChipRunsAgentAndRendersTracesAndApprovalCard', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic mock agent.run fixture for UI contract verification');
  const rpc = new AgentMockRpc(true, 'live');
  rpc.state.drafts[0] = {
    ...rpc.state.drafts[0],
    body: 'Thanks for checking in — the prototype is on track and ready for review.',
    userContent: 'The prototype is on track and ready for review.',
  };
  await rpc.attach(context);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openView(page, 'Chat');

  // Agent header status pill shows active provider, model, and tier
  await expect(page.getByTestId('agent-status-pill')).toContainText('Gemini · gemini-3.8-flash · Free tier');

  // Click starter prompt chip from fresh New Chat -> creates conversation then calls agent.run
  await page.getByRole('button', { name: 'Summarize my Classroom & Gmail', exact: true }).click();
  await expect.poll(() => rpc.commands.find(c => c.type === 'conversation.create')?.payload).toMatchObject({
    title: 'Summarize my Classroom & Gmail',
  });
  await expect.poll(() => rpc.commands.find(c => c.type === 'agent.run')?.payload).toEqual({
    conversationId: 'chat-2',
    text: 'Summarize my Classroom & Gmail',
    allowedConnectionIds: ['personal'],
  });

  // Collapsible tool trace group starts collapsed as a calm summary pill
  await expect(page.locator('.message.assistant strong', { hasText: 'Summary:' })).toBeVisible();
  await expect(page.locator('.message.assistant em', { hasText: 'read-only' })).toBeVisible();
  await expect(page.locator('.message.assistant code.inline-code', { hasText: 'list_sources' })).toBeVisible();
  const traceGroup = page.locator('.trace-group').first();
  await expect(traceGroup).toBeVisible();
  expect(await traceGroup.getAttribute('open')).toBeNull();
  await expect(traceGroup.locator('.trace-group-summary')).toContainText('3 actions');
  await expect(traceGroup.locator('.trace-group-summary')).toContainText('View details');
  await expect(page.locator('.trace-card').first()).not.toBeVisible();

  // Expanding the trace group reveals individual traces without raw JSON dump by default
  await traceGroup.locator('.trace-group-summary').click();
  await expect(page.getByText('list_sources', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Checked 2 Classroom & Gmail items', { exact: true })).toBeVisible();
  await expect(page.getByText('Blocked write to read-only calendar', { exact: true })).toBeVisible();
  await expect(page.getByText('needs confirmation', { exact: true })).toBeVisible();
  await expect(page.locator('.trace-args').first()).not.toBeVisible();

  // Expanding a trace reveals formatted args JSON
  await page.locator('.trace-card').first().locator('summary').click();
  await expect(page.locator('.trace-args').first()).toContainText('"limit": 10');

  // Human approval reply card renders recipient, subject, body preview, and Approve & Send opens inline modal in Chat
  const card = page.locator('.approval-card');
  await expect(card).toContainText('colleague@example.test');
  await expect(card).toContainText('Re: Project catch-up');
  await expect(card).toContainText('prototype is on track');
  await card.getByRole('button', { name: 'Approve & Send', exact: true }).click();

  // Opens exact-version confirmation dialog inside Chat and NEVER calls draft.send automatically
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('colleague@example.test');
  await expect(dialog).toContainText('prototype is on track');
  await expect(dialog.getByRole('button', { name: 'Send this exact reply', exact: true })).toBeDisabled();
  expect(rpc.commands.filter(c => c.type === 'draft.send')).toHaveLength(0);
});

test('mobileChatAgentRendersCleanlyWithoutOverflow', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic mock agent.run fixture for UI contract verification');
  const rpc = new AgentMockRpc(true, 'demo');
  await rpc.attach(context);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await openView(page, 'Chat');

  await page.getByRole('button', { name: 'Draft a reply to the latest email', exact: true }).click();
  const mobileTraceGroup = page.locator('.trace-group').first();
  await expect(mobileTraceGroup).toBeVisible();
  await expect(mobileTraceGroup.locator('.trace-group-summary')).toContainText('3 actions');
  await mobileTraceGroup.locator('.trace-group-summary').click();
  await expect(page.locator('.trace-card').first()).toBeVisible();
  await expect(page.locator('.approval-card')).toBeVisible();
  expect(rpc.commands.some(c => c.type === 'agent.run')).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('unconfiguredLiveChatShowsByokSetupBannerAndJumpsToSettings', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic unconfigured live state fixture');
  const rpc = new AgentMockRpc(false, 'live');
  await rpc.attach(context);

  await page.goto('/');
  await openView(page, 'Chat');

  await expect(page.getByText('Bring Your Own API Key', { exact: true })).toBeVisible();
  await expect(page.getByTestId('agent-status-pill')).toContainText('Setup required');
  await page.getByRole('button', { name: 'Configure AI Provider →', exact: true }).click();
  await expect(page.locator('#ai-provider-card')).toBeVisible();
});

test('settingsByokAiCardSavesFieldsWithoutRawKeyInputOrCheckout', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic mock state to verify AI settings payload contract');
  const rpc = new AgentMockRpc(true, 'live');
  await rpc.attach(context);

  await page.goto('/');
  await openView(page, 'Settings');

  const card = page.locator('#ai-provider-card');
  await expect(card).toBeVisible();
  await expect(card.getByText('Gemini: Configured', { exact: true })).toBeVisible();
  const otherProvidersToggle = card.locator('.provider-pills-summary');
  await expect(otherProvidersToggle).toBeVisible();
  await expect(card.getByText('Groq: Not configured', { exact: true })).toHaveCount(0);
  await otherProvidersToggle.click();
  await expect(card.getByText('Groq: Not configured', { exact: true })).toBeVisible();
  await expect(card.getByText('Managed Pay-As-You-Go (Coming soon)', { exact: true })).toBeVisible();

  // Script Property instructions present inside Advanced details, copy-friendly
  await card.locator('.script-props-summary').click();
  await expect(card.getByText('GEMINI_API_KEY', { exact: true })).toBeVisible();
  await expect(card.getByText('GEMINI_FREE_PLAN_CONFIRMED=\'true\'', { exact: true })).toBeVisible();

  // STRICT SAFETY CHECKS: no raw API key input and no fake checkout / UPI button
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.locator('input[name*="key" i], input[placeholder*="AIza" i], input[placeholder*="gsk_" i]')).toHaveCount(0);
  await expect(card.getByRole('button', { name: /checkout|pay now|upi|subscribe|upgrade/i })).toHaveCount(0);

  // Verify all 11 providers are selectable
  const providerSelect = card.getByLabel('AI provider', { exact: true });
  const providerValues = await providerSelect.locator('option').evaluateAll(opts => opts.map(o => (o as HTMLOptionElement).value));
  expect(providerValues).toEqual([
    'gemini',
    'openai',
    'anthropic',
    'groq',
    'openrouter',
    'deepseek',
    'mistral',
    'xai',
    'together',
    'fireworks',
    'custom',
  ]);

  // Dynamic switching: Anthropic -> Claude models & ANTHROPIC_API_KEY
  await providerSelect.selectOption('anthropic');
  await expect(card.getByText('ANTHROPIC_API_KEY', { exact: true })).toBeVisible();
  await expect(card.getByLabel('AI model', { exact: true })).toHaveValue(/claude-/);

  // Dynamic switching: Custom -> reveals Custom model ID + AI_BASE_URL hint & SSRF note
  await providerSelect.selectOption('custom');
  await expect(card.getByText('AI_BASE_URL', { exact: true })).toBeVisible();
  await expect(card.locator('.custom-url-note')).toContainText('SSRF-guarded');
  await expect(card.getByLabel('Custom model ID')).toBeVisible();

  // Dynamic switching: OpenRouter -> allows model IDs with `/` and `:free`
  await providerSelect.selectOption('openrouter');
  await expect(card.getByText('OPENROUTER_API_KEY', { exact: true })).toBeVisible();
  await card.getByLabel('AI model', { exact: true }).selectOption('openai/gpt-oss-120b:free');
  await card.getByLabel('Billing tier', { exact: true }).selectOption('byok_payg');
  await card.getByLabel('Auto-extract tasks & deadlines on sync').check();
  await card.getByRole('button', { name: 'Save AI settings', exact: true }).click();

  await expect(page.getByRole('status')).toContainText('Settings saved.');
  const saveCmd = rpc.commands.find(c => c.type === 'settings.save');
  expect((saveCmd?.payload as any)?.settings).toMatchObject({
    aiEnabled: true,
    aiConsent: true,
    aiProvider: 'openrouter',
    aiModel: 'openai/gpt-oss-120b:free',
    aiBillingTier: 'byok_payg',
    aiAutoExtract: true,
  });
});

test('mobileUniversalByokSettingsAndChatHeaderRenderWithoutOverflow', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic mock state for mobile 11-provider BYOK check');
  const rpc = new AgentMockRpc(true, 'live');
  rpc.state.app.ai = {
    ...rpc.state.app.ai!,
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    tier: 'byok_payg',
    configured: true,
    freePlanConfirmed: false,
    paygConfirmed: true,
    availableModels: ['claude-sonnet-5-5', 'claude-haiku-5-5'],
    configuredProviders: ['anthropic'],
  };
  await rpc.attach(context);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openView(page, 'Chat');
  await expect(page.getByTestId('agent-status-pill')).toContainText('Claude · claude-sonnet-5-5 · BYOK pay-as-you-go');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('agent-compact-pill')).toContainText('Claude 5.5');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await openView(page, 'Settings');
  await expect(page.locator('#ai-provider-card')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('unauthenticatedEdge401RendersSignInWithGoogleScreen', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic 401 RPC fixture');
  await context.route('**/api/rpc', async route => {
    await route.fulfill({
      status: 401,
      json: {
        ok: false,
        error: { code: 'UNAUTHENTICATED', message: 'Sign in with Google at /oauth/login to open your WorkEnvoy workspace.' },
      },
    });
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in with Google', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue with Google', exact: true })).toBeVisible();
  await expect(page.getByText('Workspace unavailable', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Your session expired — please sign in again.')).toHaveCount(0);
});

test('unauthenticatedNativeBridgeOnlyClearsStoredSession', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic 401 RPC fixture');
  await context.route('**/api/rpc', async route => {
    await route.fulfill({
      status: 401,
      json: {
        ok: false,
        error: { code: 'UNAUTHENTICATED', message: 'Sign in with Google at /oauth/login to open your WorkEnvoy workspace.' },
      },
    });
  });

  // Case 1: No stored token -> clearSession must NOT be called (avoids reload loop on Android)
  await page.addInitScript(() => {
    (window as any).__clearCalls = 0;
    (window as any).WorkEnvoyNative = {
      isNative: () => true,
      getServerUrl: () => location.origin,
      getSessionToken: () => '',
      clearSession: () => {
        (window as any).__clearCalls += 1;
      },
    };
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in with Google', exact: true })).toBeVisible();
  await expect(page.getByText('Your session expired — please sign in again.')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__clearCalls)).toBe(0);

  // Case 2: Stored token rejected with 401 -> clearSession called once and expired notice shown
  await page.addInitScript(() => {
    (window as any).__clearCalls = 0;
    (window as any).__token = 'stale-token';
    (window as any).WorkEnvoyNative = {
      isNative: () => true,
      getServerUrl: () => location.origin,
      getSessionToken: () => (window as any).__token,
      clearSession: () => {
        (window as any).__clearCalls += 1;
        (window as any).__token = '';
      },
    };
  });
  await page.goto('/');
  await expect(page.getByText('Your session expired — please sign in again.')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__clearCalls)).toBe(1);
});

test('settingsSavesTimeZoneWhenAiDisabledAndCustomModelEmpty', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic mock state for AI-off save validation');
  const rpc = new AgentMockRpc(false, 'live');
  await rpc.attach(context);

  await page.goto('/');
  await openView(page, 'Settings');
  const card = page.locator('#ai-provider-card');
  await card.getByLabel('AI provider', { exact: true }).selectOption('custom');
  await expect(card.getByLabel('Custom model ID')).toHaveValue('');
  await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
  await page.getByLabel('Display time zone').fill('UTC');
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Settings saved.');
  expect((rpc.commands.find(c => c.type === 'settings.save')?.payload as any)?.settings).toMatchObject({
    timeZone: 'UTC',
    aiEnabled: false,
    aiProvider: 'custom',
  });
});

test('unconfiguredLiveChatDisablesAgentButtonAndKeepsSaveMessagePrimary', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic unconfigured live state fixture');
  const rpc = new AgentMockRpc(false, 'live');
  await rpc.attach(context);

  await page.goto('/');
  await openView(page, 'Chat');
  await expect(page.getByRole('button', { name: 'Ask AI Agent', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Save message', exact: true })).toBeEnabled();
});
