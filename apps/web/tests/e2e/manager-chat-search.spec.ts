import { expect, test, type APIRequestContext } from '@playwright/test';
import { openProjects } from './helpers/navigation.js';

const MOCK_BASE_URL = process.env.PARASAUR_MOCK_BASE_URL ?? 'http://127.0.0.1:3774';

async function selectScenario(request: APIRequestContext, name: string): Promise<void> {
  const response = await request.post(`${MOCK_BASE_URL}/api/mock/scenario`, { data: { name } });
  expect(response.ok(), await response.text()).toBe(true);
}

test('a rail message hit opens the other chat scrolled to that message', async ({ page, request }) => {
  await selectScenario(request, 'normal');
  await openProjects(page);

  // Give the open default chat its own rows with the same sequence numbers,
  // so a target identified by position alone could land on the wrong chat.
  const composer = page.getByPlaceholder(/Message the manager/);
  await composer.fill('hello manager');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText(/Mock turn complete after multiple chunks/)).toBeVisible({ timeout: 10_000 });

  // The hit lives in mock-session-1, whose history is long enough that the
  // target row starts off screen.
  const rail = page.getByRole('complementary', { name: 'Chat navigation' });
  await rail.getByRole('searchbox', { name: 'Filter chats and search message text' }).fill('zebra');
  const matches = rail.getByRole('navigation', { name: 'Message matches' });
  await expect(matches.getByRole('button', { name: /Mock session/ })).toBeVisible();
  const hit = matches.getByRole('button', { name: /zebra migration notes/ });
  await expect(hit.locator('mark')).toHaveText('zebra');
  await hit.click();

  // The chat switches to the hit's own session (not the still-open default's
  // colliding seq:1 row) and the target message is scrolled into view.
  await expect(page).toHaveURL(/[?&]chat=mock-session-1/);
  const target = page.locator('[data-msg-row="seq:1"]');
  await expect(target).toBeVisible({ timeout: 10_000 });
  await expect(target).toContainText('zebra migration notes');
  const viewportHeight = () => page.viewportSize()?.height ?? 800;
  await expect.poll(async () => {
    const box = await target.boundingBox();
    return box !== null && box.y >= 0 && box.y < viewportHeight();
  }, { timeout: 10_000 }).toBe(true);
  // The long destination chat did not just stay scrolled to the bottom: the
  // last filler row is out of view while the target is in view.
  await expect.poll(async () => {
    const box = await page.locator('[data-msg-row="seq:45"]').boundingBox();
    return box === null || box.y < 0 || box.y >= viewportHeight();
  }, { timeout: 10_000 }).toBe(true);
});

test('find-in-chat focuses its input, steps matches with Enter and closes with Escape', async ({ page, request }) => {
  await selectScenario(request, 'normal');
  await page.goto('/?page=chat&profile=fixture&chat=mock-session-1');
  await expect(page.getByRole('complementary', { name: 'Chat navigation' })).toBeVisible();
  // Wait for the seeded history of mock-session-1 to render.
  await expect(page.locator('[data-msg-row="seq:2"]')).toContainText('docs/zebra.md', { timeout: 10_000 });

  const findButton = page.getByRole('button', { name: 'Find in chat', exact: true });
  await findButton.click();
  const input = page.getByRole('searchbox', { name: 'Find in chat' });
  await expect(input).toBeFocused();
  await input.fill('zebra');
  const status = page.getByRole('status').filter({ hasText: /\d+\/\d+/ });
  await expect(status).toHaveText('1/2');
  // Markdown rendering is kept: the matched message is still rendered prose
  // with marks inside, not raw source.
  await expect(page.locator('mark.chat-find-mark').first()).toBeVisible();
  await expect(page.locator('mark.chat-find-current')).toHaveCount(1);
  // Enter advances to the second match (inside the other message)...
  await input.press('Enter');
  await expect(status).toHaveText('2/2');
  // ...Shift+Enter goes back.
  await input.press('Shift+Enter');
  await expect(status).toHaveText('1/2');
  // Escape closes the bar and returns focus to the Find button.
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(findButton).toBeFocused();
});
