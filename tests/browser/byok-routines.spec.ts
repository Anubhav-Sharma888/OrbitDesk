import { expect, test, type BrowserContext } from '@playwright/test';
import type { AiKeyPoolEntryMeta, Command, ScheduledRoutine, UiState } from '../../src/shared/contracts';
import { demoState, now } from './fixtures';

class VaultRoutinesMockRpc {
  state: UiState;
  commands: Command[] = [];
  savedSecretTexts: string[] = [];

  constructor() {
    this.state = demoState();
    this.state.app = {
      ...this.state.app,
      mode: 'live',
      aiConfigured: false,
      ai: {
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        tier: 'free',
        configured: false,
        freePlanConfirmed: false,
        paygConfirmed: false,
        availableModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite'],
        configuredProviders: [],
        managedPaygAvailable: false,
      },
    };
    this.state.aiKeyMeta = [
      {
        provider: 'gemini',
        configured: false,
        keyCount: 0,
        tier: 'free',
        baseUrlConfigured: false,
        source: 'none',
        freePlanConfirmed: false,
        paygConfirmed: false,
      },
      {
        provider: 'openai',
        configured: true,
        keyCount: 1,
        tier: 'byok_payg',
        baseUrlConfigured: false,
        source: 'server_env',
        freePlanConfirmed: false,
        paygConfirmed: true,
      },
    ];
    this.state.routines = [];
  }

  async attach(context: BrowserContext) {
    await context.route('**/api/rpc', async route => {
      const command = route.request().postDataJSON() as Command;
      this.commands.push(command);
      const p = command.payload as Record<string, any>;
      let value: unknown;

      if (command.type === 'ai.key.save') {
        const provider = String(p.provider);
        const keys = Array.isArray(p.apiKeys) ? p.apiKeys.map(String) : [];
        this.savedSecretTexts.push(...keys);
        const meta: AiKeyPoolEntryMeta = {
          provider: provider as AiKeyPoolEntryMeta['provider'],
          configured: true,
          keyCount: keys.length,
          tier: p.tier === 'byok_payg' ? 'byok_payg' : 'free',
          baseUrlConfigured: Boolean(p.baseUrl),
          source: 'user_vault',
          freePlanConfirmed: p.freePlanConfirmed === true,
          paygConfirmed: p.paygConfirmed === true,
          updatedAt: now,
        };
        const rest = (this.state.aiKeyMeta ?? []).filter(m => m.provider !== provider);
        this.state.aiKeyMeta = [meta, ...rest];
        value = { provider, keyCount: keys.length, tier: meta.tier, updatedAt: now };
      } else if (command.type === 'ai.key.remove') {
        const provider = String(p.provider);
        this.state.aiKeyMeta = (this.state.aiKeyMeta ?? []).map(m =>
          m.provider === provider
            ? { ...m, configured: false, keyCount: 0, source: 'none', freePlanConfirmed: false, paygConfirmed: false }
            : m
        );
        value = { provider, removed: true };
      } else if (command.type === 'routine.save') {
        const routines = this.state.routines ?? [];
        if (p.id) {
          const idx = routines.findIndex(r => r.id === p.id);
          if (idx >= 0) {
            const next: ScheduledRoutine = {
              ...routines[idx],
              ...p,
              version: routines[idx].version + 1,
              updatedAt: now,
            };
            routines[idx] = next;
            value = next;
          }
        } else {
          const created: ScheduledRoutine = {
            id: `routine-${routines.length + 1}`,
            version: 1,
            title: String(p.title),
            prompt: String(p.prompt),
            enabled: p.enabled !== false,
            frequency: p.frequency,
            timeOfDay: String(p.timeOfDay),
            ...(p.dayOfWeek !== undefined ? { dayOfWeek: Number(p.dayOfWeek) } : {}),
            timeZone: String(p.timeZone || this.state.settings.timeZone),
            createdAt: now,
            updatedAt: now,
          };
          routines.push(created);
          value = created;
        }
        this.state.routines = routines;
      } else if (command.type === 'routine.runNow') {
        const target = (this.state.routines ?? []).find(r => r.id === p.id);
        if (target) {
          target.lastRunAt = now;
          target.lastRunDateKey = '2026-12-23';
          target.lastRunStatus = 'success';
          target.lastRunSummary = 'Checked 2 unread emails — zero sends made.';
          target.version += 1;
          value = { routine: target };
        }
      } else if (command.type === 'routine.delete') {
        this.state.routines = (this.state.routines ?? []).filter(r => r.id !== p.id);
      } else if (command.type === 'settings.save') {
        this.state.settings = { ...this.state.settings, ...(p.settings || {}) };
      }

      await route.fulfill({ json: { ok: true, state: this.state, value } });
    });
  }
}

async function openDrawerNav(page: import('@playwright/test').Page, label: string) {
  const rail = page.locator('.haven-rail');
  if (await rail.isVisible()) {
    await rail.getByRole('button', { name: label, exact: true }).click();
    return;
  }
  await page.getByRole('button', { name: 'Open menu', exact: true }).click();
  await page.getByTestId('chat-drawer').getByRole('button', { name: label, exact: true }).click();
}

test('desktopSettingsEncryptedApiKeyVaultSaveAndRemoveNeverShowsPlaintext', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic mock state for vault UI contract');
  const rpc = new VaultRoutinesMockRpc();
  await rpc.attach(context);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openDrawerNav(page, 'Settings');

  const vaultCard = page.locator('#api-key-vault-card');
  await expect(vaultCard).toBeVisible();
  await expect(vaultCard).toContainText('Server default');

  // Open Save encrypted API key dialog
  await vaultCard.getByRole('button', { name: 'Add API key', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  const secretKey1 = 'AIza_BROWSER_TEST_SECRET_111111';
  const secretKey2 = 'AIza_BROWSER_TEST_SECRET_222222';
  await dialog.getByLabel('Vault provider').selectOption('gemini');
  const keyInput = dialog.locator('input[type="password"][name="apiKeys"]');
  await keyInput.fill(`${secretKey1}, ${secretKey2}`);
  await dialog.getByLabel(/free plan \(zero silent paid fallback\)/i).check();
  await dialog.getByRole('button', { name: 'Save key securely', exact: true }).click();

  await expect(dialog).toBeHidden();
  await expect(vaultCard).toContainText('Saved in your vault · 2 keys');
  const bodyText = await page.locator('body').innerText();
  expect(bodyText).not.toContain(secretKey1);
  expect(bodyText).not.toContain(secretKey2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Dark theme check
  await page.getByTestId('theme-toggle').click();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Remove saved key
  await vaultCard.getByRole('button', { name: 'Remove Google Gemini API key', exact: true }).click();
  const confirmDialog = page.getByRole('dialog');
  await confirmDialog.getByRole('button', { name: 'Remove key', exact: true }).click();
  await expect.poll(() => rpc.commands.some(c => c.type === 'ai.key.remove')).toBe(true);
});

test('desktopAndMobileRoutinesCreateToggleRunDeleteWithoutOverflow', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic mock state for routines UI contract');
  const rpc = new VaultRoutinesMockRpc();
  await rpc.attach(context);

  // Desktop 1280x800
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openDrawerNav(page, 'Schedule');

  await expect(page.locator('.app-topbar-title')).toHaveText('Schedule');
  await expect(page.getByTestId('routine-automation-banner')).toBeVisible();

  // Create scheduled task via single contextual topbar CTA
  await page.locator('.app-topbar').getByRole('button', { name: 'New routine', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Task title').fill('Morning inbox brief');
  await dialog.getByLabel('Prompt').fill('Check unread emails and draft replies only.');
  await dialog.locator('select').first().selectOption('weekdays');
  await dialog.locator('input[type="time"]').fill('08:30');
  await dialog.getByRole('button', { name: 'Save task', exact: true }).click();

  await expect(page.locator('[data-routine-id="routine-1"]')).toContainText('Morning inbox brief');
  await expect(page.locator('[data-routine-id="routine-1"]')).toContainText('Weekdays');
  await expect(page.locator('[data-routine-id="routine-1"]')).toContainText('08:30');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Run now
  await page.locator('[data-routine-id="routine-1"]').getByRole('button', { name: 'Run now', exact: true }).click();
  await expect(page.locator('[data-routine-id="routine-1"]')).toContainText('Checked 2 unread emails');

  // Toggle enabled -> disabled
  await page.locator('[data-routine-id="routine-1"]').locator('input[type="checkbox"]').click();
  await expect.poll(() => rpc.commands.filter(c => c.type === 'routine.save').length).toBeGreaterThanOrEqual(2);

  // Mobile 390x844 (Light + Dark) — zero horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.getByTestId('theme-toggle').click();
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Delete scheduled task
  await page.locator('[data-routine-id="routine-1"]').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete task', exact: true }).click();
  await expect(page.locator('[data-routine-id="routine-1"]')).toHaveCount(0);
});
