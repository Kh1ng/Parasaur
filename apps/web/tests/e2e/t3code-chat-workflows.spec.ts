import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

const MOCK_BASE_URL = process.env.PARASAUR_MOCK_BASE_URL ?? 'http://127.0.0.1:3774';

async function selectScenario(request: APIRequestContext, name: 'normal' | 'slow-cancel-steer'): Promise<void> {
  const response = await request.post(`${MOCK_BASE_URL}/api/mock/scenario`, { data: { name } });
  expect(response.ok(), await response.text()).toBe(true);
}

async function openChat(page: Page): Promise<void> {
  await page.goto('/?page=chat&profile=fixture&chat=default');
  await expect(page.getByPlaceholder(/Message the manager/)).toBeVisible();
}

test.describe.configure({ mode: 'serial' });

test('Plan mode toggles, renders AgentTaskStrip and PlanReviewCard, and Approve & build switches to Build mode', async ({ page, request }) => {
  await selectScenario(request, 'normal');
  await openChat(page);

  const toggle = page.getByTestId('plan-mode-toggle');
  await expect(toggle).toHaveText('Build');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');

  await toggle.click();
  await expect(toggle).toHaveText('Plan');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');

  const input = page.getByPlaceholder(/Message the manager/);
  await input.fill('Draft a plan to optimize caching');
  await page.getByRole('button', { name: 'Send', exact: true }).click();

  // Task progress strip renders live from manager.chat.tasks and expands on click.
  const strip = page.getByTestId('agent-task-strip');
  await expect(strip).toBeVisible({ timeout: 5_000 });
  await expect(strip).toContainText('3/3');
  await strip.getByRole('button').click();
  await expect(strip).toContainText('Inspect repository layout');
  await expect(strip).toContainText('Outline verification commands');

  // Plan review card appears after the completed plan reply.
  const reviewCard = page.getByTestId('plan-review-card');
  await expect(reviewCard).toBeVisible({ timeout: 5_000 });

  // Clicking Approve & build switches back to Build mode and sends the approval prompt.
  await reviewCard.getByRole('button', { name: /Approve & build/i }).click();
  await expect(toggle).toHaveText('Build');
  await expect(page.getByText(/The plan is approved/i)).toBeVisible({ timeout: 5_000 });
});

test('Message queue lets operators queue follow-ups during a busy turn and pauses on manual Stop', async ({ page, request }) => {
  await selectScenario(request, 'slow-cancel-steer');
  await openChat(page);

  const input = page.getByPlaceholder(/Message the manager/);
  await input.fill('Start long investigation');
  await page.getByRole('button', { name: 'Send', exact: true }).click();

  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible({ timeout: 5_000 });

  await input.fill('First queued follow-up');
  await page.getByRole('button', { name: 'Queue message', exact: true }).click();
  await input.fill('Second queued follow-up');
  await page.getByRole('button', { name: 'Queue message', exact: true }).click();

  const tray = page.getByTestId('message-queue-tray');
  await expect(tray).toBeVisible();
  await expect(tray).toContainText('Queued (2)');
  await expect(tray).toContainText('First queued follow-up');
  await expect(tray).toContainText('Second queued follow-up');

  // Reorder second message up.
  await tray.getByRole('button', { name: 'Move queued message up' }).nth(1).click();
  const items = tray.locator('ol > li');
  await expect(items.nth(0)).toContainText('Second queued follow-up');
  await expect(items.nth(1)).toContainText('First queued follow-up');

  // Stopping manually pauses the queue so queued messages do not fire unexpectedly.
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(tray).toContainText('Paused after stop');
  await expect(tray.getByRole('button', { name: /Resume queue/i })).toBeVisible();

  await tray.getByRole('button', { name: 'Clear all' }).click();
  await expect(tray).toHaveCount(0);
});
