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
  await expect(banner).toContainText('Offline — showing cached view.');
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

  // Verify continuous + interimResults enabled for tap-to-toggle & 10s silence resilience
  const flags = await page.evaluate(() => {
    const w = window as unknown as {
      __mockSpeechInstances: Array<{ continuous: boolean; interimResults: boolean }>;
    };
    const r = w.__mockSpeechInstances[0];
    return { continuous: r?.continuous, interimResults: r?.interimResults };
  });
  expect(flags).toEqual({ continuous: true, interimResults: true });

  // Simulate recognized speech transcript (auto-punctuated!)
  await page.evaluate(() => {
    const w = window as unknown as {
      __mockSpeechInstances: Array<{
        onresult: ((ev: unknown) => void) | null;
        onend: (() => void) | null;
      }>;
    };
    const rec = w.__mockSpeechInstances[w.__mockSpeechInstances.length - 1];
    rec.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, length: 1, 0: { transcript: 'see you tomorrow morning' } }],
    });
  });

  await expect(composer).toHaveValue('Draft reply: see you tomorrow morning.');

  // Simulate premature Android WebView onend after ~2s silence: mic MUST stay active & restart!
  await page.evaluate(() => {
    const w = window as unknown as {
      __mockSpeechInstances: Array<{ onend: (() => void) | null }>;
    };
    w.__mockSpeechInstances[w.__mockSpeechInstances.length - 1].onend?.();
  });
  await page.waitForTimeout(250);
  await expect(micBtn).toHaveClass(/is-listening/);
  await expect(micBtn).toHaveAttribute('aria-pressed', 'true');
  const instanceCount = await page.evaluate(
    () => (window as unknown as { __mockSpeechInstances: unknown[] }).__mockSpeechInstances.length
  );
  expect(instanceCount).toBeGreaterThanOrEqual(2);

  // Spoken punctuation & question mark formatting on restarted instance
  await page.evaluate(() => {
    const w = window as unknown as {
      __mockSpeechInstances: Array<{ onresult: ((ev: unknown) => void) | null }>;
    };
    const rec = w.__mockSpeechInstances[w.__mockSpeechInstances.length - 1];
    rec.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, length: 1, 0: { transcript: 'can we meet at 5 question mark' } }],
    });
  });
  await expect(composer).toHaveValue('Draft reply: see you tomorrow morning. Can we meet at 5?');

  // Click again to stop dictation manually
  await micBtn.click();
  await expect(micBtn).not.toHaveClass(/is-listening/);
  await expect(micBtn).toHaveAttribute('aria-pressed', 'false');
});

test('v301MobileOfflineNoFootnoteClipHitBoxesMic44AndDemoDedupe', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic v3.0.1 mobile layout checks');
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

  const state = demoState();
  await attachMockRpc(context, state);

  await page.setViewportSize({ width: 369, height: 732 });
  await page.goto('/');

  // Duplicate demo pill hidden on mobile chat
  await expect(page.locator('.agent-status-pill.is-demo')).toBeHidden();

  // Voice mic 44x44 + explicit ARIA labels
  const micBtn = page.locator('.voice-mic-btn');
  await expect(micBtn).toBeVisible();
  await expect(micBtn).toHaveAttribute('aria-label', 'Dictate message with voice');
  const micBox = await micBtn.boundingBox();
  expect(micBox).not.toBeNull();
  expect(micBox!.width).toBeGreaterThanOrEqual(44);
  expect(micBox!.height).toBeGreaterThanOrEqual(44);
  await micBtn.click();
  await expect(micBtn).toHaveAttribute('aria-label', 'Stop voice dictation');
  await micBtn.click();
  await expect(micBtn).toHaveAttribute('aria-label', 'Dictate message with voice');

  const composer = page.locator('[data-focus-key="chat-composer-textarea"]');
  await expect(composer).toHaveAttribute('aria-label', 'Ask WorkEnvoy');

  // Topbar controls zero overlap at 369px
  const topbarOverlaps = await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('.app-topbar button, .app-topbar a'))
      .filter(el => (el as HTMLElement).offsetParent !== null)
      .map(el => ({ text: (el.getAttribute('aria-label') || el.textContent || '').trim(), r: el.getBoundingClientRect() }));
    const pairs: string[] = [];
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i].r;
        const b = items[j].r;
        if (a.right > b.left + 0.5 && b.right > a.left + 0.5 && a.bottom > b.top + 0.5 && b.bottom > a.top + 0.5) {
          pairs.push(`${items[i].text} <-> ${items[j].text}`);
        }
      }
    }
    return pairs;
  });
  expect(topbarOverlaps).toEqual([]);

  // Bottom nav items zero overlap at 369px + opaque skirt present
  const navOverlaps = await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('.haven-mobile-nav-item'))
      .map(el => ({ text: (el.textContent || '').trim(), r: el.getBoundingClientRect() }));
    const pairs: string[] = [];
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i].r;
        const b = items[j].r;
        if (a.right > b.left + 0.5 && b.right > a.left + 0.5 && a.bottom > b.top + 0.5 && b.bottom > a.top + 0.5) {
          pairs.push(`${items[i].text} <-> ${items[j].text}`);
        }
      }
    }
    return pairs;
  });
  expect(navOverlaps).toEqual([]);
  await expect(page.locator('.haven-mobile-nav-skirt')).toBeAttached();

  // Offline banner does not clip composer behind floating pill dock (redundant .chat-hint removed in v4.0)
  await page.evaluate(() => {
    window.dispatchEvent(new Event('offline'));
  });
  await expect(page.getByTestId('offline-banner')).toBeVisible();
  await expect(page.locator('.chat-hint')).toHaveCount(0);
  const clipCheck = await page.evaluate(() => {
    const compose = document.querySelector('.chat-compose')?.getBoundingClientRect();
    const nav = document.querySelector('.haven-mobile-nav')?.getBoundingClientRect();
    return { composeBottom: compose?.bottom ?? 9999, navTop: nav?.top ?? 0 };
  });
  expect(clipCheck.composeBottom).toBeLessThanOrEqual(clipCheck.navTop + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('v301MobileWorkspaceTimezoneSubtabsAccountsAndSignInLegalLinks', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic v3.0.1 mock state');
  const state = makeLiveState(s => {
    if (s.accounts[0]) {
      s.accounts[0].label = `ANUBHAV SHARMA (${s.accounts[0].email.toUpperCase()})`;
    }
  });
  await attachMockRpc(context, state);

  await page.setViewportSize({ width: 369, height: 732 });
  await page.goto('/');
  await openSettingsWorkspace(page);

  // Settings sub-tabs on single horizontal row (no 3+1 wrap)
  const tabTops = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.settings-subtab')).map(el => Math.round(el.getBoundingClientRect().top))
  );
  expect(tabTops.length).toBe(4);
  expect(Math.max(...tabTops) - Math.min(...tabTops)).toBeLessThanOrEqual(2);

  // Workspace Display time zone vs Use device timezone gap is snug (no ~120dp blank gap)
  const tzGap = await page.evaluate(() => {
    const input = document.querySelector('.tz-input-row input')?.getBoundingClientRect();
    const btn = document.querySelector('.tz-device-btn')?.getBoundingClientRect();
    if (!input || !btn) return 9999;
    return btn.top - input.bottom;
  });
  expect(tzGap).toBeGreaterThanOrEqual(0);
  expect(tzGap).toBeLessThanOrEqual(24);

  // Setup checklist uses currency-neutral 'free' instead of hardcoded INR ₹0
  const checklist = page.locator('.setup-checklist');
  await expect(checklist).not.toContainText('₹0');
  await expect(checklist).toContainText('Push Notifications (Web Push — free)');
  await expect(checklist.locator('.self-host-details').first()).not.toHaveAttribute('open', '');

  // Accounts view deduplicates uppercase email in eyebrow
  await page.locator('.haven-mobile-nav-item', { hasText: 'Accounts' }).click();
  const firstEyebrow = (await page.locator('.account-card .eyebrow').first().textContent())?.trim() || '';
  expect(firstEyebrow).toBe('ANUBHAV SHARMA');
  expect(firstEyebrow.toLowerCase()).not.toContain('@');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Sign-in page legal links visible and fit on 369x732
  await context.route('**/api/rpc', async route => {
    await route.fulfill({
      status: 401,
      json: { ok: false, error: { code: 'UNAUTHENTICATED', message: 'Sign in required' } },
    });
  });
  await page.goto('/');
  const authCard = page.locator('.auth-card');
  await expect(authCard).toBeVisible();
  await expect(authCard.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy');
  await expect(authCard.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('v301DesktopLeftRailFooterPinnedAt1440x900', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic desktop rail state');
  const state = makeLiveState(s => {
    s.conversations = Array.from({ length: 12 }, (_, i) => ({
      id: `conv-${i}`,
      title: `Conversation ${i + 1}`,
      version: 1,
      createdAt: new Date(Date.now() - i * 60_000).toISOString(),
      updatedAt: new Date(Date.now() - i * 60_000).toISOString(),
    }));
  });
  await attachMockRpc(context, state);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  const themeBtn = page.locator('.haven-rail-footer').getByTestId('theme-toggle');
  await expect(themeBtn).toBeVisible();
  const box = await themeBtn.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y + box!.height).toBeLessThanOrEqual(900);
});
