import { expect, test } from '@playwright/experimental-ct-react';
import React from 'react';
import { DiffView } from '../../src/components/DiffView.js';
import { THEMES } from '../../src/lib/themes.js';
import type { DiffLineSelection } from '../../src/lib/diffComments.js';

const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@ export function app() {',
  ' const a = 1;',
  '-const b = 2;',
  '+const b   =   2;',
  '+const c = 3;',
  ' const d = 4;',
  ''
].join('\n');

function bigPatch(lines: number): string {
  const body = Array.from({ length: lines }, (_, i) => `+added line ${i + 1}`).join('\n');
  return ['diff --git a/big.txt b/big.txt', '--- /dev/null', '+++ b/big.txt', `@@ -0,0 +1,${lines} @@`, body, ''].join('\n');
}

test.describe('DiffView', () => {
  test('renders per-file sections with status, counts and typed line rows', async ({ mount }) => {
    const component = await mount(<DiffView patch={PATCH} />);
    await expect(component.getByText('src/app.ts')).toBeVisible();
    await expect(component.getByText('modified')).toBeVisible();
    await expect(component.locator('header .text-good')).toHaveText('+2');
    await expect(component.locator('header .text-critical')).toHaveText('-1');
    // Added and removed rows carry the theme-token add/remove colouring.
    await expect(component.locator('.bg-good\\/10')).toHaveCount(2);
    await expect(component.locator('.bg-critical\\/10')).toHaveCount(1);
    await expect(component.getByText('const b = 2;', { exact: false }).first()).toBeVisible();
    await expect(component.getByText('@@ -1,3 +1,4 @@ export function app() {')).toBeVisible();
  });

  test('shows the empty message for an empty patch', async ({ mount }) => {
    const component = await mount(<DiffView patch="" emptyMessage="Nothing changed." />);
    await expect(component.getByText('Nothing changed.')).toBeVisible();
  });

  test('toggles between unified and split layout', async ({ mount }) => {
    const component = await mount(<DiffView patch={PATCH} />);
    const toggle = component.getByRole('button', { name: 'Switch to split view' });
    await expect(component.locator('.grid-cols-2')).toHaveCount(0);
    await toggle.click();
    await expect(component.getByRole('button', { name: 'Switch to unified view' })).toBeVisible();
    // Split pairs the removed and added lines into aligned rows.
    await expect(component.locator('.grid-cols-2').first()).toBeVisible();
    await component.getByRole('button', { name: 'Switch to unified view' }).click();
    await expect(component.locator('.grid-cols-2')).toHaveCount(0);
  });

  test('hide-whitespace turns a whitespace-only change into context', async ({ mount }) => {
    const component = await mount(<DiffView patch={PATCH} />);
    await expect(component.locator('.bg-critical\\/10')).toHaveCount(1);
    await component.getByRole('button', { name: 'Hide whitespace changes' }).click();
    // 'const b = 2;' vs 'const b   =   2;' differs only in whitespace.
    await expect(component.locator('.bg-critical\\/10')).toHaveCount(0);
    await expect(component.locator('.bg-good\\/10')).toHaveCount(1);
    await component.getByRole('button', { name: 'Show whitespace changes' }).click();
    await expect(component.locator('.bg-critical\\/10')).toHaveCount(1);
  });

  test('collapses large files and expands them on demand', async ({ mount }) => {
    const component = await mount(<DiffView patch={bigPatch(500)} collapseThreshold={400} />);
    await expect(component.getByRole('button', { name: 'Show all 500 lines in big.txt' })).toBeVisible();
    await expect(component.getByText('added line 500')).toHaveCount(0);
    await component.getByRole('button', { name: 'Show all 500 lines in big.txt' }).click();
    await expect(component.getByText('added line 500')).toBeVisible();
  });

  test('selecting a line range reports it for a comment', async ({ mount }) => {
    let reported: DiffLineSelection | null = null;
    const component = await mount(<DiffView patch={PATCH} onSelectLines={(selection) => { reported = selection; }} />);
    await component.getByRole('button', { name: 'Select new line 2 in src/app.ts' }).click();
    await component.getByRole('button', { name: 'Select new line 3 in src/app.ts' }).click({ modifiers: ['Shift'] });
    await component.getByRole('button', { name: /Comment on L2-L3/ }).click();
    expect(reported).toEqual({
      path: 'src/app.ts',
      side: 'new',
      startLine: 2,
      endLine: 3,
      lines: ['const b   =   2;', 'const c = 3;']
    });
    // Clearing the selection notifies the parent with null.
    await component.getByRole('button', { name: 'Select new line 2 in src/app.ts' }).click();
    await component.getByRole('button', { name: 'Clear selection' }).click();
    expect(reported).toBeNull();
  });

  test('selection is disabled without onSelectLines', async ({ mount }) => {
    const component = await mount(<DiffView patch={PATCH} />);
    await expect(component.getByRole('button', { name: /Select .* line .* in/ })).toHaveCount(0);
  });

  test('add/remove colour tokens exist in every shipped theme', async ({ mount, page }) => {
    const component = await mount(<DiffView patch={PATCH} />);
    await expect(component.locator('.bg-good\\/10').first()).toBeVisible();
    for (const theme of THEMES) {
      await page.evaluate((id) => { document.documentElement.setAttribute('data-theme', id); }, theme.id);
      const tokens = await page.evaluate(() => {
        const style = getComputedStyle(document.documentElement);
        return { good: style.getPropertyValue('--status-good').trim(), critical: style.getPropertyValue('--status-critical').trim() };
      });
      expect(tokens.good, `theme ${theme.id} defines --status-good`).not.toBe('');
      expect(tokens.critical, `theme ${theme.id} defines --status-critical`).not.toBe('');
    }
  });
});
