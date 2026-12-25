import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { Command, UiState } from '../../src/shared/contracts';
import { demoState, now } from './fixtures';

class WorkspaceAppsMockRpc {
  state: UiState;
  commands: Command[] = [];

  constructor(extraCaps: string[] = []) {
    const base = demoState();
    this.state = {
      ...base,
      accounts: [
        {
          ...base.accounts[0],
          capabilities: [
            ...base.accounts[0].capabilities,
            ...extraCaps,
          ] as UiState['accounts'][0]['capabilities'],
          lastSync: now,
        },
        base.accounts[1],
      ],
    };
  }

  async attach(context: BrowserContext) {
    await context.route('**/api/rpc', async route => {
      const command = route.request().postDataJSON() as Command;
      this.commands.push(command);
      await route.fulfill({ json: { ok: true, state: this.state, value: undefined } });
    });
  }
}

async function openView(page: Page, view: string) {
  const railLabels: Record<string, string> = {
    Dashboard: 'Today',
    Chat: 'Assistant',
    Replies: 'Inbox & Drafts',
    Routines: 'Scheduled Tasks',
    Accounts: 'Accounts & Apps',
    Settings: 'Settings',
    Tasks: 'Task triage',
    Routing: 'Routing rules',
    Activity: 'Activity log',
  };
  const rail = page.locator('.haven-rail');
  if (await rail.isVisible()) {
    await rail.getByRole('button', { name: railLabels[view] ?? view, exact: true }).click();
    return;
  }
  if (view === 'Chat') {
    await page.getByRole('button', { name: 'OrbitDesk', exact: true }).click();
    return;
  }
  const drawerLabels: Record<string, string> = {
    Dashboard: 'Today',
    Chat: 'Assistant',
    Replies: 'Inbox & Drafts',
    Routines: 'Scheduled Tasks',
    Accounts: 'Accounts & Apps',
    Settings: 'Settings',
  };
  const legacyViews = new Set(['Tasks', 'Routing', 'Activity']);
  await page.getByRole('button', { name: 'Open menu', exact: true }).click();
  const drawer = page.getByTestId('chat-drawer');
  if (legacyViews.has(view)) {
    await drawer.locator('details', { hasText: 'Workspace Views' }).locator('summary').click();
  }
  await drawer.getByRole('button', { name: drawerLabels[view] ?? view, exact: true }).click();
}

test('desktopWorkspacePickerRendersAll9AppsPresetsAndWriteWarning', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic mock state for 15-capability account.connect contract');
  const rpc = new WorkspaceAppsMockRpc([
    'classroom.read',
    'tasks.read',
    'tasks.write',
    'drive.read',
    'docs.read',
    'docs.write',
    'sheets.read',
    'sheets.write',
    'contacts.read',
    'slides.read',
  ]);
  await rpc.attach(context);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await openView(page, 'Accounts');

  // Verify concise readable capability badges for all 9 Workspace apps
  for (const label of [
    'Gmail: Read & Reply',
    'Calendar: Read & Write',
    'Classroom: Read-only',
    'Tasks: Read & Write',
    'Drive: Read-only',
    'Docs: Read & Write',
    'Sheets: Read & Write',
    'Contacts: Read-only',
    'Slides: Read-only',
  ]) {
    await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
  }

  await page.getByRole('button', { name: 'Connect Google account', exact: true }).click();
  const dialog = page.getByRole('dialog');

  // Verify read-only apps strictly restrict options to Off + Read only
  for (const roLabel of [
    'Google Classroom access',
    'Google Drive access',
    'Google Contacts access',
    'Google Slides access',
  ]) {
    const opts = await dialog.getByLabel(roLabel, { exact: true }).locator('option').allTextContents();
    expect(opts).toEqual(['Off', 'Read only']);
  }

  // Work (read-only) preset hides write warning
  await dialog.getByRole('button', { name: 'Work (read-only)', exact: true }).click();
  await expect(dialog.locator('.perm-write-warn')).toBeHidden();
  await expect(dialog.getByLabel('Gmail access', { exact: true })).toHaveValue('read');
  await expect(dialog.getByLabel('Google Drive access', { exact: true })).toHaveValue('read');
  await expect(dialog.getByLabel('Google Docs access', { exact: true })).toHaveValue('read');
  await expect(dialog.getByLabel('Google Sheets access', { exact: true })).toHaveValue('read');
  await expect(dialog.getByLabel('Google Contacts access', { exact: true })).toHaveValue('read');
  await expect(dialog.getByLabel('Google Slides access', { exact: true })).toHaveValue('read');

  // Full Workspace preset shows explicit write warning and submits all 15 capabilities
  await dialog.getByLabel('Google account email').fill('full@example.test');
  await dialog.getByRole('button', { name: 'Full Workspace', exact: true }).click();
  await expect(dialog.locator('.perm-write-warn')).toBeVisible();
  await expect(dialog.locator('.perm-write-warn')).toContainText('Internal OrbitDesk storage Sheets remain protected');
  await expect(dialog.locator('.perm-write-warn')).toContainText('Gmail sending always requires explicit human approval');

  await dialog.getByRole('button', { name: 'Begin Google authorization', exact: true }).click();
  await expect
    .poll(() => rpc.commands.find(c => c.type === 'account.connect')?.payload)
    .toMatchObject({
      email: 'full@example.test',
      workflow: 'manual',
      capabilities: [
        'mail.read',
        'mail.send',
        'calendar.list',
        'calendar.read',
        'calendar.write',
        'classroom.read',
        'tasks.read',
        'tasks.write',
        'drive.read',
        'docs.read',
        'docs.write',
        'sheets.read',
        'sheets.write',
        'contacts.read',
        'slides.read',
      ],
    });
});

test('mobileWorkspacePickerRendersCleanlyWithoutOverflow', async ({ page, context }) => {
  test.skip(Boolean(process.env.ORBITDESK_BASE_URL), 'Uses deterministic mock state for mobile 9-app picker check');
  const rpc = new WorkspaceAppsMockRpc(['tasks.read', 'drive.read', 'docs.read']);
  await rpc.attach(context);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await openView(page, 'Accounts');

  await page.getByRole('button', { name: 'Apps & access', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Google Tasks access', { exact: true })).toHaveValue('read');
  await expect(dialog.getByLabel('Google Drive access', { exact: true })).toHaveValue('read');
  await expect(dialog.getByLabel('Google Docs access', { exact: true })).toHaveValue('read');
  await dialog.getByRole('button', { name: 'Personal', exact: true }).click();
  await expect(dialog.getByLabel('Google Tasks access', { exact: true })).toHaveValue('read_write');
  await expect(dialog.getByLabel('Google Contacts access', { exact: true })).toHaveValue('read');

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const dialogOverflow = await dialog.evaluate(el => el.scrollWidth > el.clientWidth + 1);
  expect(dialogOverflow).toBe(false);
});
