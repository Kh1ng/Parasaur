import { expect, test } from '@playwright/experimental-ct-react';
import { GitPage } from '../../src/pages/GitPage.js';
import { WebSocketProvider } from '../../src/ws/WebSocketContext.js';

// The page asks for a default project name before it knows the real one. A machine without a
// project of that name answers 404, and that answer can arrive after the real project's data.
test('a late error for a project the page has left is not shown beside the new project', async ({ mount, page }) => {
  let releaseStale: () => void = () => {};
  const stale = new Promise<void>((resolve) => { releaseStale = resolve; });
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/profiles', (route) => route.fulfill({ json: [{ name: 'real', display_name: 'Real project', provider: 'github' }] }));
  await page.route('**/api/git/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('profile') !== 'real') {
      await stale;
      await route.fulfill({ status: 404, json: { error: 'Not found', message: 'Unknown profile' } });
      return;
    }
    const body = url.pathname.endsWith('/status') ? { branch: 'main', changes: [], cwd: '/work/real', ownerNodeId: 'node', ownerNodeName: 'Node' }
      : url.pathname.endsWith('/log') ? { commits: [] }
        : url.pathname.endsWith('/prs') ? { prs: [] }
          : { worktrees: [] };
    await route.fulfill({ json: body });
  });

  const component = await mount(<WebSocketProvider><GitPage /></WebSocketProvider>);
  await component.getByLabel('Project').selectOption('real');
  await expect(component.getByText('main · /work/real')).toBeVisible();
  releaseStale();
  // Give the late 404 time to land, then check that it did not replace what is shown.
  await page.waitForTimeout(500);
  await expect(component.getByRole('alert')).toHaveCount(0);
  await expect(component.getByText('main · /work/real')).toBeVisible();
});
