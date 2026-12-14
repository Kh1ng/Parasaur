import { expect, test, type APIRequestContext } from '@playwright/test';
import { openProjects } from './helpers/navigation.js';

const MOCK_BASE_URL = process.env.PARASAUR_MOCK_BASE_URL ?? 'http://127.0.0.1:3774';

async function selectScenario(request: APIRequestContext, name: 'normal'): Promise<void> {
  const response = await request.post(`${MOCK_BASE_URL}/api/mock/scenario`, { data: { name } });
  expect(response.ok(), await response.text()).toBe(true);
}

test.describe.configure({ mode: 'serial' });

test('Workspaces overview displays declarative config, hook policy, and runs setup hooks', async ({ page, request }) => {
  await selectScenario(request, 'normal');
  await page.goto('/?page=git&profile=fixture');
  await page.getByRole('button', { name: /^Worktrees/ }).click();

  const overview = page.getByTestId('workspaces-overview');
  await expect(overview).toBeVisible({ timeout: 5_000 });
  await expect(overview).toContainText('.parasaur/workspace.yaml');
  await expect(overview).toContainText('node_modules');
  await expect(overview).toContainText('dev, test');

  // Switch hook policy and verify persistence.
  const policySelect = overview.getByLabel('Workspace hook policy');
  await expect(policySelect).toHaveValue('ask');
  await policySelect.selectOption('run-by-default');
  await expect(policySelect).toHaveValue('run-by-default');

  // Run setup hook on the live workspace and confirm bounded output renders.
  await overview.getByRole('button', { name: /Run setup/i }).first().click();
  await expect(page.getByTestId('workspace-hook-output')).toContainText('npm ci --prefer-offline');
});

test('Chat displays setup hook approval banner under ask policy and supports 1-click approve', async ({ page, request }) => {
  await selectScenario(request, 'normal');
  await request.post(`${MOCK_BASE_URL}/api/workspaces/hook-policy`, { data: { profile: 'fixture', policy: 'ask' } });

  await page.goto('/?page=chat&profile=fixture&chat=default');
  await openProjects(page);
  await page.getByRole('navigation', { name: 'Chats', exact: true }).getByRole('button', { name: /Mock session/ }).click();

  const banner = page.getByTestId('workspace-setup-hook-banner');
  await expect(banner).toBeVisible({ timeout: 5_000 });
  await expect(banner).toContainText('npm ci --prefer-offline');
  await banner.getByRole('button', { name: /Approve & run/i }).click();
  await expect(banner).toContainText('[succeeded]');
});
