import { expect, test } from '@playwright/experimental-ct-react';
import React from 'react';
import { DiffViewSafe } from '../../src/components/DiffView.js';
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
  '\\ No newline at end of file',
  ''
].join('\n');

// Two hunks in one file: selections in the second hunk must not resolve to
// lines of the first (review finding 8).
const TWO_HUNK_PATCH = [
  'diff --git a/big.ts b/big.ts',
  '--- a/big.ts',
  '+++ b/big.ts',
  '@@ -1,1 +1,2 @@',
  ' first context',
  '+first new',
  '@@ -50,2 +50,2 @@',
  ' second context',
  '+second new',
  ''
].join('\n');

// A removed SQL comment: the `--- old comment` line must stay hunk content
// and must not rename the file (review finding 6).
const SQL_PATCH = [
  'diff --git a/query.sql b/query.sql',
  '--- a/query.sql',
  '+++ b/query.sql',
  '@@ -1,3 +1,3 @@',
  ' select 1;',
  '--- old comment',
  '+++ new marker',
  ' select 2;',
  ''
].join('\n');

function bigPatch(lines: number): string {
  const body = Array.from({ length: lines }, (_, i) => `+added line ${i + 1}`).join('\n');
  return ['diff --git a/big.txt b/big.txt', '--- /dev/null', '+++ b/big.txt', `@@ -0,0 +1,${lines} @@`, body, ''].join('\n');
}

test.describe('DiffView', () => {
  test('renders per-file sections with status, counts and typed line rows', async ({ mount }) => {
    const component = await mount(<DiffViewSafe patch={PATCH} />);
    await expect(component.getByText('src/app.ts')).toBeVisible();
    await expect(component.getByText('modified')).toBeVisible();
    await expect(component.locator('header .text-good')).toHaveText('+2');
    await expect(component.locator('header .text-critical')).toHaveText('-1');
    await expect(component.locator('.bg-good\\/10')).toHaveCount(2);
    await expect(component.locator('.bg-critical\\/10')).toHaveCount(1);
    await expect(component.getByText('@@ -1,3 +1,4 @@ export function app() {')).toBeVisible();
  });

  test('shows the empty message for an empty patch', async ({ mount }) => {
    const component = await mount(<DiffViewSafe patch="" emptyMessage="Nothing changed." />);
    await expect(component.getByText('Nothing changed.')).toBeVisible();
  });

  test('a removed "-- " line stays in the file and does not rename it', async ({ mount }) => {
    const component = await mount(<DiffViewSafe patch={SQL_PATCH} />);
    await expect(component.getByText('query.sql')).toBeVisible();
    await expect(component.getByText('modified')).toBeVisible();
    await expect(component.getByText('-- old comment')).toBeVisible();
    await expect(component.getByText('++ new marker')).toBeVisible();
    await expect(component.getByText('select 2;')).toBeVisible();
  });

  test('toggles between unified and split layout', async ({ mount }) => {
    const component = await mount(<DiffViewSafe patch={PATCH} />);
    await expect(component.locator('.grid-cols-2').first()).toHaveCount(0);
    await component.getByRole('button', { name: 'Switch to split view' }).click();
    await expect(component.getByRole('button', { name: 'Switch to unified view' })).toBeVisible();
    await expect(component.locator('.grid-cols-2').first()).toBeVisible();
  });

  test('hide-whitespace toggle is server-driven and clears any selection', async ({ mount }) => {
    let toggled: boolean | null = null;
    let reported: DiffLineSelection | null = null;
    const component = await mount(
      <DiffViewSafe patch={PATCH} hideWhitespace={false}
        onToggleWhitespace={(hide) => { toggled = hide; }}
        onSelectLines={(selection) => { reported = selection; }} />
    );
    await component.getByRole('button', { name: 'Line 2 (new) in src/app.ts' }).click();
    await expect(component.getByRole('button', { name: /Comment on L2/ })).toBeVisible();
    await component.getByRole('button', { name: 'Hide whitespace changes' }).click();
    expect(toggled).toBe(true);
    // The selection is cleared with the toggle, not left pointing at stale rows.
    await expect(component.getByRole('button', { name: /Comment on/ })).toHaveCount(0);
    expect(reported).toBeNull();
  });

  test('collapses large files on the first render and expands on demand', async ({ mount }) => {
    const component = await mount(<DiffViewSafe patch={bigPatch(5000)} collapseThreshold={400} />);
    // No rows are in the DOM before any expand click.
    await expect(component.getByText('added line 5000')).toHaveCount(0);
    await expect(component.getByRole('button', { name: 'Show all 5000 lines in big.txt' })).toBeVisible();
    await component.getByRole('button', { name: 'Show all 5000 lines in big.txt' }).click();
    await expect(component.getByText('added line 5000')).toBeVisible();
  });

  test('caps total rendered rows across many files with a show-more control', async ({ mount }) => {
    const files = Array.from({ length: 6 }, (_, f) => bigPatch(400).replaceAll('big.txt', `f${f}.txt`)).join('');
    const component = await mount(<DiffViewSafe patch={files} collapseThreshold={400} maxRenderedRows={1000} />);
    // 2 files of 400 rows fit in the 1000-row budget; the rest wait behind
    // the cap instead of rendering 2,400 rows.
    await expect(component.getByText('f1.txt')).toBeVisible();
    await expect(component.getByText('f2.txt')).toHaveCount(0);
    await expect(component.getByRole('button', { name: 'Show 4 more files (800/1000 rows rendered)' })).toBeVisible();
    await component.getByRole('button', { name: /Show 4 more files/ }).click();
    await expect(component.getByText('f3.txt')).toBeVisible();
    await expect(component.getByText('f4.txt')).toBeVisible();
    await expect(component.getByText('f5.txt')).toHaveCount(0);
    await expect(component.getByRole('button', { name: 'Show 1 more file (2000/2000 rows rendered)' })).toBeVisible();
  });

  test('selecting a range in the second hunk (split view) quotes that hunk', async ({ mount }) => {
    let reported: DiffLineSelection | null = null;
    const component = await mount(
      <DiffViewSafe patch={TWO_HUNK_PATCH} onSelectLines={(selection) => { reported = selection; }} />
    );
    await component.getByRole('button', { name: 'Switch to split view' }).click();
    // New line 51 lives in the second hunk; the old code resolved it to the
    // first hunk's line 2.
    await component.getByRole('button', { name: 'Line 51 (new) in big.ts' }).click();
    await component.getByRole('button', { name: /Comment on L51/ }).click();
    expect(reported).toEqual({
      path: 'big.ts',
      side: 'new',
      startLine: 51,
      endLine: 51,
      lines: ['+second new']
    });
  });

  test('the "\\ No newline" meta row has no button and clicking around it is safe', async ({ mount }) => {
    let reported: DiffLineSelection | null = null;
    const component = await mount(<DiffViewSafe patch={PATCH} onSelectLines={(selection) => { reported = selection; }} />);
    await expect(component.getByRole('button', { name: /No newline/ })).toHaveCount(0);
    // Select the last context line, then start a fresh selection: the
    // viewer must not throw (error boundary would show the raw patch).
    await component.getByRole('button', { name: 'Line 4 (new) in src/app.ts' }).click();
    await component.getByRole('button', { name: 'Line 1 (new) in src/app.ts' }).click();
    await component.getByRole('button', { name: /Comment on L1/ }).click();
    expect(reported).toEqual({ path: 'src/app.ts', side: 'new', startLine: 1, endLine: 1, lines: [' const a = 1;'] });
    await expect(component.getByText('The diff viewer hit an error')).toHaveCount(0);
  });

  test('keyboard: arrows move between rows and shift+arrow extends a range', async ({ mount, page }) => {
    let reported: DiffLineSelection | null = null;
    const component = await mount(<DiffViewSafe patch={PATCH} onSelectLines={(selection) => { reported = selection; }} />);
    const first = component.getByRole('button', { name: 'Line 1 (new) in src/app.ts' });
    await first.focus();
    await expect(first).toBeFocused();
    // Display order: context L1 (new), removed L2 (old), added L2/L3 (new).
    // Shift+ArrowDown anchors at the focused row (L1, new side) and extends
    // to the next row, exactly like extending a text selection.
    await page.keyboard.press('Shift+ArrowDown');
    await expect(component.getByRole('button', { name: 'Line 2 (old) in src/app.ts' })).toBeFocused();
    await component.getByRole('button', { name: /Comment on L1-L2/ }).click();
    expect(reported).toEqual({
      path: 'src/app.ts',
      side: 'new',
      startLine: 1,
      endLine: 2,
      lines: [' const a = 1;', '+const b   =   2;']
    });
  });

  test('selection is disabled without onSelectLines', async ({ mount }) => {
    const component = await mount(<DiffViewSafe patch={PATCH} />);
    await expect(component.getByRole('button', { name: /Line \d+ \(/ })).toHaveCount(0);
  });

  test('add/remove colour tokens exist in every shipped theme', async ({ mount, page }) => {
    const component = await mount(<DiffViewSafe patch={PATCH} />);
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
