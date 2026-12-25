import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { Command, UiState } from '../../src/shared/contracts';
import { demoState } from './fixtures';

function makeLiveState(customize?: (s: UiState) => void): UiState {
  const base = demoState();
  const state: UiState = {
    ...base,
    app: {
      ...base.app,
      mode: 'live',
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
        availableModels: ['gemini-3.8-flash'],
        configuredProviders: ['gemini'],
        managedPaygAvailable: false,
      },
    },
    settings: {
      ...base.settings,
      aiEnabled: true,
      aiConsent: true,
      automationEnabled: true,
    },
    accounts: [...base.accounts],
    messages: [...base.messages],
  };
  customize?.(state);
  return state;
}

async function attachMockRpc(context: BrowserContext, state: UiState, commands: Command[] = []) {
  await context.route('**/api/rpc', async route => {
    const command = route.request().postDataJSON() as Command;
    commands.push(command);
    await route.fulfill({ json: { ok: true, state } });
  });
}

async function openSettingsWorkspace(page: Page) {
  const railSettings = page.locator('.haven-rail').getByRole('button', { name: 'Settings', exact: true });
  if (await railSettings.isVisible()) {
    await railSettings.click();
  } else {
    await page.getByRole('button', { name: 'Open menu', exact: true }).click();
    await page.getByTestId('chat-drawer').getByRole('button', { name: 'Settings', exact: true }).click();
  }
  await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
  await expect(page.locator('.setup-checklist')).toBeVisible();
}

test('setupChecklistShows6StepsLegalLinksAdminPolicyAndDeleteModalGating', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic Wave 3 mock fixture');
  const state = makeLiveState();
  await attachMockRpc(context, state);

  await context.route('**/api/push/status', async route => {
    await route.fulfill({
      json: { ok: true, hasPushSubscription: false, pushSubscriptionCount: 0 },
    });
  });

  let deleteCalls = 0;
  let capturedConfirmHeader = '';
  let capturedBody: Record<string, unknown> | null = null;
  await context.route('**/api/account', async route => {
    if (route.request().method() === 'DELETE') {
      deleteCalls += 1;
      capturedConfirmHeader = route.request().headers()['x-orbitdesk-confirm'] ?? '';
      capturedBody = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({ json: { ok: true, deleted: true } });
      return;
    }
    await route.abort();
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await openSettingsWorkspace(page);

  const checklist = page.locator('.setup-checklist');
  await expect(checklist.locator('.setup-step')).toHaveCount(6);
  for (const stepId of ['server', 'storage', 'accounts', 'ai', 'cron', 'push']) {
    await expect(checklist.locator(`.setup-step[data-step="${stepId}"]`)).toBeVisible();
  }

  // First 5 steps Ready in live state with automationEnabled & AI configured; push is Optional/off
  await expect(checklist.locator('.setup-step[data-step="server"]')).toHaveClass(/is-done/);
  await expect(checklist.locator('.setup-step[data-step="storage"]')).toHaveClass(/is-done/);
  await expect(checklist.locator('.setup-step[data-step="accounts"]')).toHaveClass(/is-done/);
  await expect(checklist.locator('.setup-step[data-step="ai"]')).toHaveClass(/is-done/);
  await expect(checklist.locator('.setup-step[data-step="cron"]')).toHaveClass(/is-done/);
  await expect(checklist.locator('.setup-step[data-step="push"]')).not.toHaveClass(/is-done/);
  await expect(checklist.locator('.setup-progress-badge')).toContainText('5 / 6 ready');

  // Legal links
  const privacyLink = checklist.getByRole('link', { name: 'Privacy Policy' });
  const termsLink = checklist.getByRole('link', { name: 'Terms of Service' });
  await expect(privacyLink).toHaveAttribute('href', '/privacy');
  await expect(privacyLink).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(termsLink).toHaveAttribute('href', '/terms');
  await expect(termsLink).toHaveAttribute('rel', 'noopener noreferrer');

  // Collapsible admin_policy_enforced troubleshooting card
  const adminCard = checklist.locator('.admin-policy-card');
  await expect(adminCard).not.toHaveAttribute('open', '');
  await adminCard.locator('.admin-policy-summary').click();
  await expect(adminCard).toHaveAttribute('open', '');
  await expect(adminCard).toContainText('Manage Third-Party App Access');

  // Zero horizontal overflow on desktop
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Danger Zone typed DELETE modal gating
  await checklist.getByRole('button', { name: 'Delete My Data', exact: true }).click();
  const dialog = page.locator('dialog.danger-delete-modal');
  await expect(dialog).toBeVisible();
  const confirmInput = dialog.getByRole('textbox', { name: 'Type DELETE to confirm' });
  const confirmBtn = dialog.getByRole('button', { name: 'Permanently Delete My Data', exact: true });

  await expect(confirmBtn).toBeDisabled();
  await confirmInput.fill('delete');
  await expect(confirmBtn).toBeDisabled();
  await confirmInput.fill('DELET');
  await expect(confirmBtn).toBeDisabled();
  await confirmInput.fill('DELETE');
  await expect(confirmBtn).toBeEnabled();

  await confirmBtn.click();
  await expect.poll(() => deleteCalls).toBe(1);
  expect(capturedConfirmHeader).toBe('DELETE');
  expect(capturedBody).toEqual({ confirm: 'DELETE' });
  await expect(page.locator('.auth-screen')).toBeVisible();
  await expect(page.locator('#toast-region')).toContainText('permanently deleted');
});

test('deleteMyDataFailsClosedInDemoMode', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic Demo mock fixture');
  const state = demoState();
  await attachMockRpc(context, state);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openSettingsWorkspace(page);

  const checklist = page.locator('.setup-checklist');
  await expect(checklist.locator('.setup-step[data-step="server"]')).not.toHaveClass(/is-done/);
  await expect(checklist.locator('.setup-step[data-step="storage"]')).not.toHaveClass(/is-done/);
  await checklist.getByRole('button', { name: 'Delete My Data', exact: true }).click();
  const dialog = page.locator('dialog.danger-delete-modal');
  await dialog.getByRole('textbox', { name: 'Type DELETE to confirm' }).fill('DELETE');
  await dialog.getByRole('button', { name: 'Permanently Delete My Data', exact: true }).click();

  await expect(dialog.locator('[role="alert"]')).toContainText('disabled in Demo mode');
  await expect(dialog).toBeVisible();
});

test('offlineBannerShowsOnOfflineEventAndReconnectedOnOnlineEvent', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Simulates window offline/online events');
  const state = demoState();
  await attachMockRpc(context, state);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.getByTestId('offline-banner')).toHaveCount(0);

  await page.evaluate(() => {
    window.dispatchEvent(new Event('offline'));
  });
  const banner = page.getByTestId('offline-banner');
  await expect(banner).toBeVisible();
  await expect(banner).not.toHaveClass(/is-reconnected/);
  await expect(banner).toContainText("You're offline — showing cached view. Actions will resume when reconnected.");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.evaluate(() => {
    window.dispatchEvent(new Event('online'));
  });
  await expect(banner).toBeVisible();
  await expect(banner).toHaveClass(/is-reconnected/);
  await expect(banner).toContainText('Back online');
});

test('voiceMicHiddenWhenSpeechRecognitionAbsentZeroConsoleErrors', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Tests SpeechRecognition feature detection');
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    delete w.SpeechRecognition;
    delete w.webkitSpeechRecognition;
  });

  const state = demoState();
  await attachMockRpc(context, state);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expect(page.locator('[data-focus-key="chat-composer-textarea"]')).toBeVisible();
  await expect(page.locator('.voice-mic-btn')).toHaveCount(0);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('voiceMicDictationTogglesAndAppendsTranscriptWhenSupported', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Tests mocked SpeechRecognition dictation flow');
  await page.addInitScript(() => {
    type MockRec = {
      lang: string;
      continuous: boolean;
      interimResults: boolean;
      onresult: ((ev: unknown) => void) | null;
      onerror: ((ev: unknown) => void) | null;
      onend: (() => void) | null;
      start: () => void;
      stop: () => void;
    };
    const w = window as unknown as Record<string, unknown>;
    w.__mockSpeechInstances = [];
    w.SpeechRecognition = class {
      lang = '';
      continuous = false;
      interimResults = false;
      onresult: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      constructor() {
        (w.__mockSpeechInstances as MockRec[]).push(this);
      }
      start() {
        w.__mockSpeechStarted = true;
      }
      stop() {
        w.__mockSpeechStopped = true;
        this.onend?.();
      }
    };
  });

  const state = demoState();
  await attachMockRpc(context, state);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');

  const composer = page.locator('[data-focus-key="chat-composer-textarea"]');
  await composer.fill('Draft reply:');

  const micBtn = page.locator('.voice-mic-btn');
  await expect(micBtn).toBeVisible();
  await expect(micBtn).toHaveAttribute('aria-pressed', 'false');

  await micBtn.click();
  await expect(micBtn).toHaveClass(/is-listening/);
  await expect(micBtn).toHaveAttribute('aria-pressed', 'true');

  // Simulate recognized speech transcript
  await page.evaluate(() => {
    const w = window as unknown as {
      __mockSpeechInstances: Array<{ onresult: ((ev: unknown) => void) | null }>;
    };
    const rec = w.__mockSpeechInstances[w.__mockSpeechInstances.length - 1];
    rec.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, length: 1, 0: { transcript: 'see you tomorrow morning' } }],
    });
  });

  await expect(composer).toHaveValue('Draft reply: see you tomorrow morning');

  // Click again to stop dictation
  await micBtn.click();
  await expect(micBtn).not.toHaveClass(/is-listening/);
  await expect(micBtn).toHaveAttribute('aria-pressed', 'false');
});
