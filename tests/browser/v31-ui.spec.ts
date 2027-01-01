import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { Command, Settings, UiState } from '../../src/shared/contracts';
import { demoState, now } from './fixtures';

type SettingsWithQuarantine = Settings & { strictQuarantineReader?: boolean };

function makeLiveState(customize?: (s: UiState) => void): UiState {
  const base = demoState();
  const state: UiState = {
    ...base,
    app: {
      ...base.app,
      mode: 'live',
      owner: 'alice@example.test',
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
    conversations: [...base.conversations],
    messages: [...base.messages],
    activity: [
      {
        id: 'act-v31-1',
        at: now,
        kind: 'sync',
        message: 'Workspace synced cleanly.',
        status: 'success',
      },
      {
        id: 'act-v31-2',
        at: now,
        kind: 'auth',
        message: 'Reconnect warning on school account.',
        status: 'warning',
      },
    ],
  };
  customize?.(state);
  return state;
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

async function openChatByTitle(page: Page, title = 'Weekly planning') {
  const railChats = page.locator('.haven-rail-chats');
  if (await railChats.isVisible()) {
    await railChats.getByRole('button', { name: title, exact: true }).click();
    return;
  }
  await page.getByRole('button', { name: 'Open menu', exact: true }).click();
  await page.getByTestId('chat-drawer').getByRole('button', { name: title, exact: true }).click();
}

test('swrCacheInstantBootBackgroundRefreshAndFullWipeOnSignOut', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic v3.1 SWR fixture');
  const initialState = makeLiveState(s => {
    s.conversations = [
      { id: 'chat-cached', version: 1, title: 'Cached SWR Chat', createdAt: now, updatedAt: now },
    ];
    s.messages = [
      {
        id: 'msg-cached',
        conversationId: 'chat-cached',
        role: 'assistant',
        text: 'Loaded from cached snapshot.',
        version: 1,
        createdAt: now,
      },
    ];
  });

  const refreshedState = makeLiveState(s => {
    s.conversations = [
      { id: 'chat-fresh', version: 1, title: 'Fresh Server Chat', createdAt: now, updatedAt: now },
      { id: 'chat-cached', version: 1, title: 'Cached SWR Chat', createdAt: now, updatedAt: now },
    ];
    s.messages = [
      {
        id: 'msg-fresh',
        conversationId: 'chat-fresh',
        role: 'assistant',
        text: 'Updated live from server.',
        version: 1,
        createdAt: now,
      },
    ];
  });

  let stateGetCount = 0;
  let releaseSecondStateGet: () => void = () => {};
  const secondStateGetGate = new Promise<void>(resolve => {
    releaseSecondStateGet = resolve;
  });
  let logoutCalls = 0;

  await context.route('**/api/push/status', async route => {
    await route.fulfill({ json: { ok: true, hasPushSubscription: false, pushSubscriptionCount: 0 } });
  });

  await context.route('**/api/rpc', async route => {
    const command = route.request().postDataJSON() as Command;
    if (command.type === 'state.get') {
      stateGetCount += 1;
      if (stateGetCount === 1) {
        await route.fulfill({ json: { ok: true, state: initialState } });
        return;
      }
      await secondStateGetGate;
      await route.fulfill({ json: { ok: true, state: refreshedState } });
      return;
    }
    if (command.type === 'auth.logout') {
      logoutCalls += 1;
      await route.fulfill({ json: { ok: true } });
      return;
    }
    await route.fulfill({ json: { ok: true, state: refreshedState } });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');

  // First boot populates live state + persists SWR snapshot & actor hint in localStorage
  await expect(page.locator('.haven-rail-chats').getByRole('button', { name: 'Cached SWR Chat', exact: true })).toBeVisible();
  const storedAfterBoot = await page.evaluate(() => {
    const swrKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith('workenvoy_swr_v1:')) swrKeys.push(k);
    }
    return {
      lastActor: localStorage.getItem('workenvoy_last_actor'),
      swrKeys,
    };
  });
  expect(storedAfterBoot.lastActor).toBe('alice@example.test');
  expect(storedAfterBoot.swrKeys.length).toBe(1);
  expect(storedAfterBoot.swrKeys[0]).toContain('alice@example.test');

  // Reload while second state.get is held pending: SWR snapshot renders workspace immediately with Syncing…
  await page.reload();
  await expect(page.locator('.haven-rail-chats').getByRole('button', { name: 'Cached SWR Chat', exact: true })).toBeVisible();
  const syncingPill = page.getByTestId('swr-syncing-indicator');
  await expect(syncingPill).toBeVisible();
  await expect(syncingPill).toContainText('Syncing…');

  // Release background state.get: fresh server state swaps in & Syncing… clears
  releaseSecondStateGet();
  await expect(syncingPill).toHaveCount(0);
  await expect(page.locator('.haven-rail-chats').getByRole('button', { name: 'Fresh Server Chat', exact: true })).toBeVisible();

  // Sign out wipes ALL workenvoy_swr_v1:* keys and workenvoy_last_actor immediately
  await page.locator('.haven-rail').getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.poll(() => logoutCalls).toBe(1);
  await expect(page.locator('.auth-screen')).toBeVisible();

  const storedAfterSignOut = await page.evaluate(() => {
    const swrKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith('workenvoy_swr_v1:')) swrKeys.push(k);
    }
    return {
      lastActor: localStorage.getItem('workenvoy_last_actor'),
      swrKeys,
    };
  });
  expect(storedAfterSignOut.lastActor).toBeNull();
  expect(storedAfterSignOut.swrKeys).toEqual([]);
});

test('swrCacheWipedOnUnauthenticatedAndSwitchServer', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic v3.1 SWR cache invalidation fixture');
  const liveState = makeLiveState();
  let stateGetCount = 0;

  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__switchServerOpened = 0;
    w.WorkEnvoyNative = {
      isNative: () => true,
      getServerUrl: () => location.origin,
      getSessionToken: () => 'native-token',
      clearSession: () => {},
      openServerDialog: () => {
        w.__switchServerOpened = Number(w.__switchServerOpened || 0) + 1;
      },
    };
  });

  await context.route('**/api/push/status', async route => {
    await route.fulfill({ json: { ok: true, hasPushSubscription: false, pushSubscriptionCount: 0 } });
  });
  await context.route('**/api/rpc', async route => {
    const command = route.request().postDataJSON() as Command;
    if (command.type === 'state.get') {
      stateGetCount += 1;
      if (stateGetCount >= 2) {
        await route.fulfill({
          status: 401,
          json: { ok: false, error: { code: 'UNAUTHENTICATED', message: 'Session expired' } },
        });
        return;
      }
    }
    await route.fulfill({ json: { ok: true, state: liveState } });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expect(page.locator('.haven-rail')).toBeVisible();

  // Clicking Switch server wipes SWR keys + actor hint before opening server dialog
  await page.locator('.haven-rail').getByRole('button', { name: 'Switch server', exact: true }).click();
  const afterSwitch = await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const swrKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith('workenvoy_swr_v1:')) swrKeys.push(k);
    }
    return {
      opened: w.__switchServerOpened,
      lastActor: localStorage.getItem('workenvoy_last_actor'),
      swrKeys,
    };
  });
  expect(afterSwitch.opened).toBe(1);
  expect(afterSwitch.lastActor).toBeNull();
  expect(afterSwitch.swrKeys).toEqual([]);

  // Seed cache again, reload, and let background state.get return UNAUTHENTICATED -> cache wiped & auth screen shown
  await page.evaluate(state => {
    const key = `workenvoy_swr_v1:${location.origin}:alice@example.test`;
    localStorage.setItem('workenvoy_last_actor', 'alice@example.test');
    localStorage.setItem(key, JSON.stringify({ v: 1, savedAtMs: Date.now(), state }));
  }, liveState);

  await page.reload();
  await expect(page.locator('.auth-screen')).toBeVisible();
  const afterUnauth = await page.evaluate(() => {
    const swrKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith('workenvoy_swr_v1:')) swrKeys.push(k);
    }
    return {
      lastActor: localStorage.getItem('workenvoy_last_actor'),
      swrKeys,
    };
  });
  expect(afterUnauth.lastActor).toBeNull();
  expect(afterUnauth.swrKeys).toEqual([]);
});

test('strictQuarantineReaderToggleSavesFlagInSettingsWorkspace', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic v3.1 Settings fixture');
  const state = makeLiveState();
  const commands: Command[] = [];

  await context.route('**/api/push/status', async route => {
    await route.fulfill({ json: { ok: true, hasPushSubscription: false, pushSubscriptionCount: 0 } });
  });
  await context.route('**/api/rpc', async route => {
    const command = route.request().postDataJSON() as Command;
    commands.push(command);
    if (command.type === 'settings.save') {
      const next = (command.payload as { settings?: SettingsWithQuarantine }).settings;
      if (next) {
        state.settings = { ...state.settings, ...next };
      }
    }
    await route.fulfill({ json: { ok: true, state } });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openSettingsWorkspace(page);

  const toggle = page.getByRole('checkbox', { name: 'Strict quarantine reader (Dual-LLM)' });
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  await expect(
    page.getByText(
      'Summarizes untrusted emails and Classroom text with a tool-free reader before the assistant plans actions. Off by default.',
      { exact: true }
    )
  ).toBeVisible();

  await toggle.check();
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();

  await expect
    .poll(() => {
      const saved = commands.find(c => c.type === 'settings.save');
      return (saved?.payload as { settings?: SettingsWithQuarantine } | undefined)?.settings?.strictQuarantineReader;
    })
    .toBe(true);
  await expect(page.getByRole('checkbox', { name: 'Strict quarantine reader (Dual-LLM)' })).toBeChecked();
});

test('smoothIncrementalStreamingDeltasPreserveComposerFocus', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic incremental SSE stream');
  const state = makeLiveState();

  await page.addInitScript(() => {
    const origFetch = window.fetch.bind(window);
    const w = window as unknown as Record<string, unknown>;
    const encoder = new TextEncoder();
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

    w.__pushSseFrame = (event: string, data: unknown) => {
      if (!controllerRef) throw new Error('Stream not started');
      const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      controllerRef.enqueue(encoder.encode(chunk));
    };
    w.__closeSseStream = () => {
      if (!controllerRef) throw new Error('Stream not started');
      controllerRef.close();
      controllerRef = null;
    };
    w.__sseStarted = false;

    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/agent/stream')) {
        w.__sseStarted = true;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controllerRef = controller;
          },
        });
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          })
        );
      }
      return origFetch(input, init);
    };
  });

  await context.route('**/api/push/status', async route => {
    await route.fulfill({ json: { ok: true, hasPushSubscription: false, pushSubscriptionCount: 0 } });
  });
  await context.route('**/api/rpc', async route => {
    await route.fulfill({ json: { ok: true, state } });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openChatByTitle(page, 'Weekly planning');

  const composer = page.locator('textarea[data-focus-key="chat-composer-textarea"]');
  await composer.fill('Stream my inbox digest');
  await page.getByRole('button', { name: 'Ask AI Agent', exact: true }).click();

  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as Record<string, unknown>).__sseStarted))).toBe(true);

  // Focus composer while streaming is active and capture exact DOM node identity
  await composer.focus();
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__composerNode = document.querySelector('textarea[data-focus-key="chat-composer-textarea"]');
  });

  // Push trace + first delta chunk
  await page.evaluate(() => {
    const w = window as unknown as { __pushSseFrame: (e: string, d: unknown) => void };
    w.__pushSseFrame('trace', { id: 'tr-1', tool: 'gmail_list_live', summary: 'Checked 3 threads', status: 'ok' });
    w.__pushSseFrame('delta', { text: 'First chunk ' });
  });

  const streamText = page.locator('#agent-stream-bubble-text');
  await expect(streamText).toBeVisible();
  await expect(streamText).toHaveText('First chunk ');

  // Push second + third delta chunks while stream stays open
  await page.evaluate(() => {
    const w = window as unknown as { __pushSseFrame: (e: string, d: unknown) => void };
    w.__pushSseFrame('delta', { text: 'followed smoothly ' });
    w.__pushSseFrame('delta', { text: 'by final tokens.' });
  });

  await expect(streamText).toHaveText('First chunk followed smoothly by final tokens.');

  // Verify ZERO full-page re-render happened during delta chunks and composer never blurred
  const focusCheck = await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const current = document.querySelector('textarea[data-focus-key="chat-composer-textarea"]');
    return {
      sameNode: current === w.__composerNode,
      stillFocused: document.activeElement === current,
    };
  });
  expect(focusCheck).toEqual({ sameNode: true, stillFocused: true });

  // Finish stream with final state
  const finalState: UiState = {
    ...state,
    messages: [
      ...state.messages,
      {
        id: 'msg-u-v31',
        conversationId: 'chat-1',
        role: 'user',
        text: 'Stream my inbox digest',
        version: 1,
        createdAt: now,
      },
      {
        id: 'msg-a-v31',
        conversationId: 'chat-1',
        role: 'assistant',
        text: 'First chunk followed smoothly by final tokens.',
        version: 1,
        createdAt: now,
        agentMeta: { provider: 'gemini', model: 'gemini-3.8-flash', mode: 'live' },
      },
    ],
  };

  await page.evaluate(s => {
    const w = window as unknown as {
      __pushSseFrame: (e: string, d: unknown) => void;
      __closeSseStream: () => void;
    };
    w.__pushSseFrame('done', { state: s });
    w.__closeSseStream();
  }, finalState);

  await expect(page.getByText('First chunk followed smoothly by final tokens.', { exact: false })).toBeVisible();
  await expect(page.getByTestId('agent-stream-bubble')).toHaveCount(0);
});

test('extractedActivityAndRoutingViewsRenderAndPreviewCleanly', async ({ page, context }) => {
  test.skip(Boolean(process.env.WORKENVOY_BASE_URL), 'Uses deterministic extracted view fixture');
  const state = makeLiveState();
  const commands: Command[] = [];
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await context.route('**/api/push/status', async route => {
    await route.fulfill({ json: { ok: true, hasPushSubscription: false, pushSubscriptionCount: 0 } });
  });
  await context.route('**/api/rpc', async route => {
    const command = route.request().postDataJSON() as Command;
    commands.push(command);
    if (command.type === 'route.preview') {
      await route.fulfill({ json: { ok: true, state, value: { matched: 1, destination: 'Personal calendar' } } });
      return;
    }
    await route.fulfill({ json: { ok: true, state } });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#Activity');
  await expect(page.locator('.activity-list .activity-row')).toHaveCount(2);
  await expect(page.locator('.activity-list .badge', { hasText: 'Warning' })).toBeVisible();
  await expect(page.locator('.activity-list .badge', { hasText: 'Success' })).toBeVisible();

  await page.goto('/#Routing');
  await page.getByLabel('Rule name').fill('Midterms to personal');
  await page.getByLabel('Destination calendar').selectOption('personal|primary');
  await page.getByRole('button', { name: 'Preview rule', exact: true }).click();
  await expect(page.getByTestId('route-preview')).toContainText('Personal calendar');
  expect(commands.some(c => c.type === 'route.preview')).toBe(true);
  expect(pageErrors).toEqual([]);
});
