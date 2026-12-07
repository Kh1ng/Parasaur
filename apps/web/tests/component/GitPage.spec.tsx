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

// A delayed diff reply for a project the page has left must never repopulate
// the current project's diff (stale-response guard on the diff request).
test('a delayed diff response for a previous project never replaces the current one', async ({ mount, page }) => {
  let releaseStale: () => void = () => {};
  const stale = new Promise<void>((resolve) => { releaseStale = resolve; });
  const patchFor = (name: string) => [
    `diff --git a/${name}-diff.ts b/${name}-diff.ts`,
    `--- a/${name}-diff.ts`,
    `+++ b/${name}-diff.ts`,
    '@@ -1 +1 @@',
    '-old',
    `+new ${name}`,
    ''
  ].join('\n');
  const diffResult = (name: string) => ({ mode: 'worktree', branch: 'main', base: null, patch: patchFor(name), truncated: false, hiddenFiles: [] });
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/profiles', (route) => route.fulfill({ json: [
    { name: 'aaa', display_name: 'Aaa', provider: 'github' },
    { name: 'bbb', display_name: 'Bbb', provider: 'github' }
  ] }));
  await page.route('**/api/git/**', async (route) => {
    const url = new URL(route.request().url());
    const profile = url.searchParams.get('profile');
    if (url.pathname.endsWith('/diff')) {
      if (profile === 'aaa') {
        await stale;
        await route.fulfill({ json: diffResult('aaa') });
        return;
      }
      await route.fulfill({ json: diffResult('bbb') });
      return;
    }
    const body = url.pathname.endsWith('/status') ? { branch: 'main', changes: [{ path: `${profile}-file.ts`, status: 'M' }], cwd: `/work/${profile}`, ownerNodeId: 'node', ownerNodeName: 'Node' }
      : url.pathname.endsWith('/log') ? { commits: [] }
        : url.pathname.endsWith('/prs') ? { prs: [] }
          : { worktrees: [] };
    await route.fulfill({ json: body });
  });

  const component = await mount(<WebSocketProvider><GitPage /></WebSocketProvider>);
  await component.getByLabel('Project').selectOption('aaa');
  await component.getByRole('button', { name: 'View diff' }).click();
  // aaa's diff request is now in flight and gated; switch projects and load bbb's diff.
  await component.getByLabel('Project').selectOption('bbb');
  await component.getByRole('button', { name: 'View diff' }).click();
  await expect(component.getByText('bbb-diff.ts', { exact: true })).toBeVisible();
  releaseStale();
  await page.waitForTimeout(500);
  // The late aaa reply landed after the switch: it must not appear.
  await expect(component.getByText('bbb-diff.ts', { exact: true })).toBeVisible();
  await expect(component.getByText('aaa-diff.ts', { exact: true })).toHaveCount(0);
});

// The owning node can change on a status refresh within the same project; a
// diff reply requested for the previous node must not be shown.
test('a delayed diff response for the previous owning node is dropped', async ({ mount, page }) => {
  let releaseStale: () => void = () => {};
  const stale = new Promise<void>((resolve) => { releaseStale = resolve; });
  let owner = 'node-a';
  const patch = ['diff --git a/a-node.ts b/a-node.ts', '--- a/a-node.ts', '+++ b/a-node.ts', '@@ -1 +1 @@', '-old', '+new', ''].join('\n');
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/profiles', (route) => route.fulfill({ json: [{ name: 'aaa', display_name: 'Aaa', provider: 'github' }] }));
  await page.route('**/api/git/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/diff')) {
      await stale;
      await route.fulfill({ json: { mode: 'worktree', branch: 'main', base: null, patch, truncated: false, hiddenFiles: [] } });
      return;
    }
    const body = url.pathname.endsWith('/status') ? { branch: 'main', changes: [{ path: 'x.ts', status: 'M' }], cwd: '/work', ownerNodeId: owner, ownerNodeName: owner }
      : url.pathname.endsWith('/log') ? { commits: [] }
        : url.pathname.endsWith('/prs') ? { prs: [] }
          : { worktrees: [] };
    await route.fulfill({ json: body });
  });

  const component = await mount(<WebSocketProvider><GitPage /></WebSocketProvider>);
  await component.getByLabel('Project').selectOption('aaa');
  await component.getByRole('button', { name: 'View diff' }).click();
  owner = 'node-b';
  await component.getByRole('button', { name: /Refresh/ }).click();
  await expect(component.getByRole('button', { name: 'View diff' })).toBeVisible();
  releaseStale();
  await page.waitForTimeout(500);
  await expect(component.getByText('a-node.ts', { exact: true })).toHaveCount(0);
});
