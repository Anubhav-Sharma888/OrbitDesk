import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AiUsageSummary, Command, UiState } from '../../src/shared/contracts';
import { demoState, now } from './fixtures';

const ARTIFACT_DIR = 'C:/Users/anubh/.gemini/antigravity/brain/9525038d-0a9f-44b0-9376-84cd1835dad7';
const HONEST_NOTE = 'Tracked from provider token responses; exact billing balance lives in your provider console.';

type UsageSummaryFixture = AiUsageSummary;

type FixtureState = UiState & { aiUsage?: UsageSummaryFixture };

class UsageMockRpc {
  state: FixtureState;
  commands: Command[] = [];

  constructor(options?: { warn?: boolean; allOkTraces?: boolean; includeUsage?: boolean }) {
    const base = demoState();
    const warn = Boolean(options?.warn);
    const includeUsage = options?.includeUsage !== false;
    this.state = {
      ...base,
      app: {
        ...base.app,
        mode: includeUsage ? 'live' : 'demo',
        aiConfigured: includeUsage,
        ai: {
          provider: 'gemini',
          model: 'gemini-3.1-flash-lite',
          tier: 'free',
          configured: includeUsage,
          freePlanConfirmed: includeUsage,
          paygConfirmed: false,
          availableModels: ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
          configuredProviders: includeUsage ? ['gemini'] : [],
          managedPaygAvailable: false,
        },
      },
      settings: {
        ...base.settings,
        aiEnabled: includeUsage,
        aiConsent: includeUsage,
      },
      messages: [
        {
          id: 'msg-user-1',
          conversationId: 'chat-1',
          role: 'user',
          text: 'Check my accounts, inbox, Classroom deadlines, and draft status.',
          version: 1,
          createdAt: now,
        },
        {
          id: 'msg-assistant-1',
          conversationId: 'chat-1',
          role: 'assistant',
          text: '**Status:** Checked your connected accounts, recent emails, and Classroom assignments. No messages were sent.',
          version: 1,
          createdAt: now,
          agentMeta: {
            provider: 'gemini',
            model: 'gemini-3.1-flash-lite',
            mode: includeUsage ? 'live' : 'demo',
            ...(includeUsage ? { usage: { promptTokens: 980, completionTokens: 260, totalTokens: 1240, thoughtsTokens: 40 } } : {}),
          } as any,
          toolTraces: [
            {
              id: 'tr-1',
              tool: 'list_accounts',
              args: { activeOnly: true },
              summary: 'Listed 2 connected Google accounts',
              status: 'ok',
            },
            {
              id: 'tr-2',
              tool: 'list_sources',
              args: { type: 'gmail', limit: 8 },
              summary: 'Read 8 recent inbox threads',
              status: 'ok',
            },
            {
              id: 'tr-3',
              tool: 'list_sources',
              args: { type: 'classroom', limit: 5 },
              summary: 'Read 5 Classroom assignments',
              status: 'ok',
            },
            {
              id: 'tr-4',
              tool: 'get_email_body',
              args: { sourceId: 'mail-1', includeAttachments: false },
              summary: options?.allOkTraces ? 'Read email body cleanly' : 'Rate limited on fallback attempt',
              status: options?.allOkTraces ? 'ok' : 'error',
            },
          ],
        },
      ],
      ...(includeUsage
        ? {
            aiUsage: {
              dateKey: '2026-12-23',
              monthKey: '2026-12',
              activeProvider: 'gemini',
              activeModel: 'gemini-3.1-flash-lite',
              activeTier: 'free',
              contextWindowLimit: 1_048_576,
              lastTurnTokens: 1_240,
              lastPromptTokens: 980,
              lastCompletionTokens: 260,
              requestsToday: warn ? 1320 : 42,
              tokensToday: warn ? 980_000 : 14_200,
              requestsMonth: warn ? 4200 : 312,
              tokensMonth: warn ? 9_100_000 : 420_000,
              dailyRequestLimit: 1500,
              monthlyTokenLimit: 10_000_000,
              dailyRequestPct: warn ? 88 : 2.8,
              monthlyTokenPct: warn ? 91 : 4.2,
              contextPct: warn ? 86 : 0.12,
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
                  model: 'gemini-3.1-flash-lite',
                  tier: 'free',
                  requestsToday: warn ? 1320 : 36,
                  tokensToday: warn ? 980_000 : 11_400,
                  requestsMonth: warn ? 4100 : 280,
                  tokensMonth: warn ? 8_950_000 : 380_000,
                  promptTokensMonth: warn ? 6_200_000 : 290_000,
                  completionTokensMonth: warn ? 2_500_000 : 80_000,
                  thoughtsTokensMonth: warn ? 250_000 : 10_000,
                  errors429Today: 2,
                  errors503Today: 1,
                },
                {
                  provider: 'groq',
                  model: 'openai/gpt-oss-120b',
                  tier: 'free',
                  requestsToday: 6,
                  tokensToday: 2_800,
                  requestsMonth: 32,
                  tokensMonth: 40_000,
                  promptTokensMonth: 31_000,
                  completionTokensMonth: 9_000,
                  thoughtsTokensMonth: 0,
                  errors429Today: 0,
                  errors503Today: 0,
                },
              ],
              note: HONEST_NOTE,
            },
          }
        : {}),
    };
  }

  async attach(context: BrowserContext) {
    await context.route('**/api/rpc', async route => {
      const command = route.request().postDataJSON() as Command;
      this.commands.push(command);
      const p = command.payload as Record<string, any>;
      let value: unknown;

      if (command.type === 'ai.usage.budget.save' && this.state.aiUsage) {
        const daily = Number(p.dailyRequestLimit ?? this.state.aiUsage.budget.dailyRequestLimit);
        const monthly = Number(p.monthlyTokenLimit ?? this.state.aiUsage.budget.monthlyTokenLimit);
        const overrideRaw = p.contextWindowOverride;
        const override =
          overrideRaw === null || overrideRaw === '' || overrideRaw === undefined
            ? undefined
            : Number(overrideRaw);
        const contextLimit = override ?? 1_048_576;
        this.state.aiUsage = {
          ...this.state.aiUsage,
          dailyRequestLimit: daily,
          monthlyTokenLimit: monthly,
          contextWindowLimit: contextLimit,
          dailyRequestPct: Math.min(100, (this.state.aiUsage.requestsToday / daily) * 100),
          monthlyTokenPct: Math.min(100, (this.state.aiUsage.tokensMonth / monthly) * 100),
          contextPct: Math.min(100, ((this.state.aiUsage.lastPromptTokens + this.state.aiUsage.lastCompletionTokens) / contextLimit) * 100),
          budget: {
            dailyRequestLimit: daily,
            monthlyTokenLimit: monthly,
            ...(override ? { contextWindowOverride: override } : {}),
          },
        };
        value = { budget: this.state.aiUsage.budget };
      }

      await route.fulfill({ json: { ok: true, state: this.state, value } });
    });
  }
}

async function openSeededChat(page: Page, title = 'Weekly planning') {
  const railChats = page.locator('.haven-rail-chats');
  if (await railChats.isVisible()) {
    await railChats.getByRole('button', { name: title, exact: true }).click();
    return;
  }
  await page.getByRole('button', { name: 'Open menu', exact: true }).click();
  await page.getByTestId('chat-drawer').getByRole('button', { name: title, exact: true }).click();
}

test('collapsedTraceGroupExpandsCleanlyAndShowsAgentTokenMeta', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic AI usage & trace fixture');
  const rpc = new UsageMockRpc({ allOkTraces: true });
  await rpc.attach(context);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openSeededChat(page);

  // Active provider/model/tier shown in header and compact token count in quiet message footer
  await expect(page.getByTestId('agent-status-pill')).toContainText('Gemini · gemini-3.1-flash-lite · Free tier');
  await expect(page.locator('.message.assistant .message-footer')).toContainText('1.2k tok');

  // Single collapsed disclosure pill for all 4 ok actions
  const group = page.locator('.trace-group').first();
  await expect(group).toBeVisible();
  expect(await group.getAttribute('open')).toBeNull();
  await expect(group.locator('.trace-group-summary')).toContainText('4 actions');
  await expect(group.locator('.trace-group-summary')).toContainText('View details');
  await expect(group).not.toHaveClass(/has-issue/);
  await expect(page.locator('.trace-card')).toHaveCount(4);
  await expect(page.locator('.trace-card').first()).not.toBeVisible();

  // Expand group -> individual rows visible, Args still collapsed
  await group.locator('.trace-group-summary').click();
  await expect(page.getByText('Listed 2 connected Google accounts', { exact: true })).toBeVisible();
  await expect(page.getByText('Read 8 recent inbox threads', { exact: true })).toBeVisible();
  await expect(page.locator('.trace-args').first()).not.toBeVisible();

  // Expand individual Args >
  await page.locator('.trace-card').first().locator('summary').click();
  await expect(page.locator('.trace-args').first()).toContainText('"activeOnly": true');
});

test('usageRingChatSettingsCardBudgetSaveAndScreenshots', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic AI usage fixture');
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  const rpc = new UsageMockRpc({ warn: false, allOkTraces: false });
  await rpc.attach(context);

  // Mobile Light (390x844): compact 1-row agent pill
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await openSeededChat(page);

  const mobileCompactPill = page.getByTestId('agent-compact-pill');
  await expect(mobileCompactPill).toBeVisible();
  await expect(mobileCompactPill).toContainText('Gemini 3.1');
  await expect(mobileCompactPill).not.toHaveClass(/is-warn/);
  const group = page.locator('.trace-group').first();
  await expect(group).toHaveClass(/has-issue/);
  await expect(group.locator('.trace-group-summary')).toContainText('4 actions');
  await expect(group.locator('.trace-group-summary')).toContainText('1 error');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: join(ARTIFACT_DIR, 'ai-usage-mobile-light.png'), fullPage: true });

  // Mobile Dark (390x844)
  await page.locator('.app-topbar').getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: join(ARTIFACT_DIR, 'ai-usage-mobile-dark.png'), fullPage: true });

  // Desktop Light (1280x800) -> full chat usage ring pill jumps to Settings #ai-usage-card
  await page.locator('.app-topbar').getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.setViewportSize({ width: 1280, height: 800 });
  const chatPill = page.getByTestId('chat-usage-pill');
  await expect(chatPill).toBeVisible();
  await expect(chatPill).toContainText('42 / 1,500 req');
  await expect(chatPill).toHaveAttribute('data-warn', 'false');
  await expect(chatPill.locator('svg.usage-ring-svg')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await chatPill.click();
  const usageCard = page.locator('#ai-usage-card');
  await expect(usageCard).toBeVisible();
  await expect(usageCard.locator('[data-meter="daily-requests"]')).toContainText('42 / 1,500 · 1,458 remaining');
  await expect(usageCard.locator('[data-meter="monthly-tokens"]')).toContainText('420,000 / 10,000,000 · 9,580,000 remaining');
  await expect(usageCard.locator('[data-meter="context"]')).toContainText('980 + 260 / 1,048,576 tok');
  await expect(usageCard).toContainText('Gemini · gemini-3.1-flash-lite');
  await expect(usageCard).toContainText('290,000 in · 80,000 out · 10,000 thought');
  await expect(usageCard).toContainText('429: 2 · 503: 1');
  await expect(usageCard).toContainText(HONEST_NOTE);

  await usageCard.evaluate(el => el.scrollIntoView({ behavior: 'instant', block: 'start' }));
  await usageCard.screenshot({ path: join(ARTIFACT_DIR, 'ai-usage-desktop-light.png') });

  // Validate inline error for zero cap
  await usageCard.getByLabel('Daily request limit').fill('0');
  await usageCard.getByRole('button', { name: 'Save budget', exact: true }).click();
  await expect(usageCard.getByRole('alert')).toContainText('whole number of 1 or more');
  expect(rpc.commands.filter(c => c.type === 'ai.usage.budget.save')).toHaveLength(0);

  // Save valid updated soft budget caps
  await usageCard.getByLabel('Daily request limit').fill('2000');
  await usageCard.getByLabel('Monthly token limit').fill('15000000');
  await usageCard.getByLabel('Context window override (optional)').fill('256000');
  await usageCard.getByRole('button', { name: 'Save budget', exact: true }).click();

  await expect
    .poll(() => rpc.commands.find(c => c.type === 'ai.usage.budget.save')?.payload)
    .toMatchObject({
      dailyRequestLimit: 2000,
      monthlyTokenLimit: 15000000,
      contextWindowOverride: 256000,
    });
  await expect(usageCard.locator('[data-meter="daily-requests"]')).toContainText('42 / 2,000 · 1,958 remaining');
  await expect(usageCard.locator('[data-meter="monthly-tokens"]')).toContainText('420,000 / 15,000,000 · 14,580,000 remaining');
  await expect(usageCard.locator('[data-meter="context"]')).toContainText('980 + 260 / 256,000 tok');
  await expect(page.getByRole('status').first()).toContainText('Soft AI usage budget saved.');
});

test('highUsageTriggersVermilionWarningInLightAndDarkWithoutOverflow', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic high-usage warning fixture');
  const rpc = new UsageMockRpc({ warn: true });
  await rpc.attach(context);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');

  const compactPill = page.getByTestId('agent-compact-pill');
  await expect(compactPill).toBeVisible();
  await expect(compactPill).toHaveClass(/is-warn/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Desktop ring stroke uses Haven Coral (#C64B55) in Light & Dark
  await page.setViewportSize({ width: 1280, height: 800 });
  const chatPill = page.getByTestId('chat-usage-pill');
  await expect(chatPill).toHaveAttribute('data-warn', 'true');
  const lightStroke = await chatPill.locator('.usage-ring-arc').evaluate(el => getComputedStyle(el).stroke);
  expect(lightStroke).toBe('rgb(198, 75, 85)'); // #C64B55 (Haven Coral)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.locator('.haven-rail').getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const darkStroke = await chatPill.locator('.usage-ring-arc').evaluate(el => getComputedStyle(el).stroke);
  expect(darkStroke).toBe('rgb(198, 75, 85)'); // #C64B55 (Haven Coral)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await chatPill.click();
  const usageCard = page.locator('#ai-usage-card');
  await expect(usageCard).toContainText('Near soft limit');
  await expect(usageCard.locator('.usage-bar-fill.is-warn')).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('demoModeWithoutAiUsageRendersCleanly', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic demo mode fixture without aiUsage');
  const rpc = new UsageMockRpc({ includeUsage: false });
  await rpc.attach(context);

  await page.goto('/');
  await expect(page.getByTestId('chat-usage-pill')).toHaveCount(0);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Usage & Caps', exact: true }).click();
  const usageCard = page.locator('#ai-usage-card');
  await expect(usageCard).toBeVisible();
  await expect(usageCard).toContainText(HONEST_NOTE);
  await expect(usageCard).toContainText('DEMO');
  await expect(usageCard).toContainText('24%');
  await expect(page.locator('.haven-spend-ring-val')).toContainText('24%');
});
