import { expect, test } from '@playwright/experimental-ct-react';
import React from 'react';
import { SessionDiffPanel } from '../../src/components/SessionDiffPanel.js';
import type { DiffComment } from '../../src/lib/diffComments.js';

const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  ''
].join('\n');

async function mockDiffApi(page: import('@playwright/test').Page, extra: Record<string, unknown> = {}) {
  await page.route('**/api/git/diff**', (route) => route.fulfill({
    json: {
      mode: 'worktree',
      branch: 'feat/x',
      base: null,
      patch: PATCH,
      truncated: false,
      hiddenFiles: [],
      ...extra
    }
  }));
}

test.describe('SessionDiffPanel', () => {
  test('a line selection plus text becomes a pending comment with markers and range', async ({ mount, page }) => {
    await mockDiffApi(page);
    const added: DiffComment[] = [];
    const component = await mount(
      <SessionDiffPanel profile="gah" sessionId="s1" onAddComment={(comment) => added.push(comment)} onClose={() => {}} />
    );
    await expect(component.getByText('src/app.ts')).toBeVisible();
    await component.getByRole('button', { name: 'Line 1 (new) in src/app.ts' }).click();
    await component.getByRole('button', { name: 'Line 2 (new) in src/app.ts' }).click({ modifiers: ['Shift'] });
    await component.getByRole('button', { name: /Comment on L1-L2/ }).click();
    await component.getByLabel('Comment text').fill('use a constant here');
    await component.getByRole('button', { name: 'Attach to next message' }).click();
    expect(added).toEqual([{
      path: 'src/app.ts',
      side: 'new',
      startLine: 1,
      endLine: 2,
      lines: [' const a = 1;', '+const b = 3;'],
      text: 'use a constant here'
    }]);
  });

  test('shows the truncated and hidden-file banners from the server', async ({ mount, page }) => {
    await mockDiffApi(page, { truncated: true, hiddenFiles: ['.env.production'] });
    const component = await mount(
      <SessionDiffPanel profile="gah" sessionId="s1" onAddComment={() => {}} onClose={() => {}} />
    );
    await expect(component.getByText(/exceeded the server's size or file budget/)).toBeVisible();
    await expect(component.getByText(/Withheld \(a sensitive path/)).toContainText('.env.production');
  });

  test('the mode toggle refetches with the new mode', async ({ mount, page }) => {
    const modes: string[] = [];
    await page.route('**/api/git/diff**', (route) => {
      const url = new URL(route.request().url());
      modes.push(String(url.searchParams.get('mode')));
      return route.fulfill({ json: { mode: url.searchParams.get('mode'), branch: 'feat/x', base: 'main', patch: '', truncated: false, hiddenFiles: [] } });
    });
    const component = await mount(
      <SessionDiffPanel profile="gah" sessionId="s1" onAddComment={() => {}} onClose={() => {}} />
    );
    await expect(component.getByRole('button', { name: 'vs main' })).toBeVisible();
    await component.getByRole('button', { name: 'vs main' }).click();
    await expect.poll(() => modes).toEqual(['worktree', 'base']);
  });

  test('switching diff mode clears the old rows while the new diff loads', async ({ mount, page }) => {
    let releaseBase: () => void = () => {};
    const baseGate = new Promise<void>((resolve) => { releaseBase = resolve; });
    const BASE_PATCH = [
      'diff --git a/base.ts b/base.ts',
      '--- a/base.ts',
      '+++ b/base.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new base',
      ''
    ].join('\n');
    await page.route('**/api/git/diff**', async (route) => {
      const mode = new URL(route.request().url()).searchParams.get('mode');
      if (mode === 'base') {
        await baseGate;
        await route.fulfill({ json: { mode: 'base', branch: 'feat/x', base: 'main', patch: BASE_PATCH, truncated: false, hiddenFiles: [] } });
        return;
      }
      await route.fulfill({ json: { mode: 'worktree', branch: 'feat/x', base: 'main', patch: PATCH, truncated: false, hiddenFiles: [] } });
    });
    const component = await mount(
      <SessionDiffPanel profile="gah" sessionId="s1" onAddComment={() => {}} onClose={() => {}} />
    );
    await expect(component.getByText('src/app.ts', { exact: true })).toBeVisible();
    await component.getByRole('button', { name: 'vs main' }).click();
    // While the base diff is still in flight, the worktree rows are gone and
    // nothing of the old patch stays selectable.
    await expect(component.getByText('src/app.ts', { exact: true })).toHaveCount(0);
    await expect(component.getByRole('button', { name: /Line \d+ \(/ })).toHaveCount(0);
    releaseBase();
    await expect(component.getByText('base.ts', { exact: true })).toBeVisible();
  });
});
