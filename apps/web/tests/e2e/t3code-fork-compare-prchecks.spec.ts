import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { openProjects } from './helpers/navigation.js';

const MOCK_BASE_URL = process.env.PARASAUR_MOCK_BASE_URL ?? 'http://127.0.0.1:3774';

async function selectScenario(request: APIRequestContext, name: 'normal'): Promise<void> {
  const response = await request.post(`${MOCK_BASE_URL}/api/mock/scenario`, { data: { name } });
  expect(response.ok(), await response.text()).toBe(true);
}

async function openChat(page: Page): Promise<void> {
  await page.goto('/?page=chat&profile=fixture&chat=default');
  await expect(page.getByPlaceholder(/Message the manager/)).toBeVisible();
}

test.describe.configure({ mode: 'serial' });

test('Pinned chats stay at the top, PR checks popover sends failing checks to agent, and Fork creates a sibling chat', async ({ page, request }) => {
  await selectScenario(request, 'normal');
  await openChat(page);

  await openProjects(page);
  const chatsNav = page.getByRole('navigation', { name: 'Chats', exact: true });
  await chatsNav.getByRole('button', { name: /Mock session/ }).click();

  // Pin the active session from the rail.
  const pinBtn = chatsNav.getByRole('button', { name: 'Pin chat', exact: true }).first();
  await pinBtn.click();
  await expect(chatsNav.getByRole('button', { name: 'Unpin chat', exact: true })).toBeVisible();

  // PR checks badge renders in header and its popover can send failing check to agent.
  const prBadge = page.getByTestId('pr-checks-badge');
  await expect(prBadge).toBeVisible({ timeout: 5_000 });
  await expect(prBadge).toContainText('PR #42');
  await expect(prBadge).toContainText('1 failed');
  await prBadge.click();

  const popover = page.getByTestId('pr-checks-popover');
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('e2e');
  await popover.getByRole('button', { name: /Fix/i }).click();
  await expect(page.getByText(/CI check "e2e"/)).toBeVisible({ timeout: 5_000 });
  await expect(page.getByText(/Mock turn complete/)).toBeVisible({ timeout: 5_000 });

  // Fork the session from the Chat tools menu.
  await page.getByRole('button', { name: 'Chat tools', exact: true }).click();
  await page.getByRole('button', { name: /Fork chat/i }).click();
  await expect(chatsNav.getByRole('button', { name: /Mock session \(fork\)/ })).toBeVisible({ timeout: 5_000 });
});

test('Multi-model Compare launches linked sibling worktree chats with a CompareStrip switcher', async ({ page, request }) => {
  await selectScenario(request, 'normal');
  await openChat(page);

  await page.getByRole('button', { name: 'New chat' }).click();
  await page.getByRole('tab', { name: /Compare/i }).click();
  await page.getByLabel(/Comparison title/i).fill('Cache benchmark');
  await page.getByRole('button', { name: /Start compare \(2\)/i }).click();

  const strip = page.getByTestId('compare-strip');
  await expect(strip).toBeVisible({ timeout: 5_000 });
  await expect(strip).toContainText('Compare (2)');
  const buttons = strip.getByRole('button');
  await expect(buttons).toHaveCount(2);
  await buttons.nth(1).click();
  await expect(buttons.nth(1)).toHaveAttribute('aria-current', 'page');
});
