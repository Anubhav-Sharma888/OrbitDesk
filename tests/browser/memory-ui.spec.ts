import { expect, test, type Page } from '@playwright/test';

// Both tests share the demo server's in-memory workspace; run serially so
// test 1's pause/resume toggle cannot race with test 2's draft.refine fact write.
test.describe.configure({ mode: 'serial' });

async function openMemorySettings(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.locator('.haven-rail').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Memory', exact: true }).click();
  await expect(page.getByTestId('memory-scope-bar')).toBeVisible();
}

test('Settings Memory tab supports scope switching, profile editing, fact CRUD, pause toggle, and MEMORY.md preview', async ({ page }) => {
  await openMemorySettings(page);

  // Starts on Global scope with active status badge
  await expect(page.getByTestId('memory-status-badge')).toHaveText('Active');
  await expect(page.getByTestId('memory-identity-input')).toHaveValue(/Engineering student/i);

  // Live MEMORY.md preview reflects edits
  await page.getByTestId('memory-md-preview-summary').click();
  await expect(page.getByTestId('memory-md-preview')).toContainText('## Global Profile');

  await page.getByTestId('memory-voice-input').fill('Crisp, friendly, sign off with Thanks, Anubhav.');
  await expect(page.getByTestId('memory-md-preview')).toContainText('Thanks, Anubhav.');
  await page.getByTestId('memory-profile-save').click();
  await expect(page.getByTestId('memory-voice-input')).toHaveValue(/Thanks, Anubhav\./);

  // Switch scope to Education (sample)
  await page.getByTestId('memory-scope-bar').getByRole('tab', { name: /Education/i }).click();
  await expect(page.getByTestId('memory-identity-input')).toHaveValue(/Undergraduate student/i);
  await expect(page.getByTestId('memory-facts-list')).toContainText(/LMS portal/i);

  // Add a fact and delete it
  await page.getByTestId('memory-fact-input').fill('Always include roll number in lab emails.');
  await page.getByTestId('memory-fact-tags').fill('lab, email');
  await page.getByTestId('memory-fact-add-btn').click();
  await expect(page.getByTestId('memory-facts-list')).toContainText('Always include roll number in lab emails.');
  await expect(page.getByTestId('memory-facts-list')).toContainText('#lab');

  const addedRow = page.locator('.memory-fact-row', { hasText: 'Always include roll number in lab emails.' });
  await addedRow.getByTestId('memory-fact-delete').click();
  await expect(page.getByTestId('memory-facts-list')).not.toContainText('Always include roll number in lab emails.');

  // Pause & resume memory
  await page.getByTestId('memory-enabled-toggle').click();
  await expect(page.getByTestId('memory-status-badge')).toHaveText('Paused');
  await page.getByTestId('memory-enabled-toggle').click();
  await expect(page.getByTestId('memory-status-badge')).toHaveText('Active');

  // v5.0.0 — 1-Click "Learn from last 5 Sent emails" on a mail.read account
  await page.getByTestId('memory-scope-bar').getByRole('tab', { name: /Personal/i }).click();
  const learnBtn = page.getByTestId('memory-learn-voice');
  await expect(learnBtn).toBeVisible();
  await expect(learnBtn).toBeEnabled();
  await learnBtn.click();
  await expect(page.getByTestId('memory-voice-input')).toHaveValue(/Best regards/i);
  await expect(page.getByTestId('memory-facts-list')).toContainText(/recent Sent emails/i);
});

test('Drafts 1-tap refinement chips rewrite draft body and record a Tier 2 style fact', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.locator('.haven-rail').getByRole('button', { name: 'Drafts', exact: true }).click();
  await expect(page.getByLabel('Draft body')).toBeVisible();

  // Review & save the seeded imported draft so refine chips unlock
  const contentArea = page.getByLabel('Your reply content');
  const bodyArea = page.getByLabel('Draft body');
  await contentArea.fill('Thanks for reaching out. Let us meet Friday to review the launch plan.');
  await bodyArea.fill('Thanks for reaching out. Let us meet Friday to review the launch plan. I will bring the slides.');
  await page.getByRole('button', { name: 'Review and keep the imported draft', exact: true }).click();
  await expect(page.getByTestId('replies-refine-bar')).toBeVisible();
  await expect(page.getByTestId('replies-refine-bullets')).toBeEnabled();
  await page.getByTestId('replies-refine-bullets').click();
  await expect(bodyArea).toHaveValue(/- Thanks for reaching out/i);

  // Confirm the preference fact was recorded automatically in Settings -> Memory -> Personal
  await page.locator('.haven-rail').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Memory', exact: true }).click();
  await page.getByTestId('memory-scope-bar').getByRole('tab', { name: /Personal/i }).click();
  await expect(page.getByTestId('memory-facts-list')).toContainText(/bullet points/i);
});
