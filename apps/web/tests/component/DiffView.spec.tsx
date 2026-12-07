import { expect, test } from '@playwright/experimental-ct-react';
import React from 'react';
import { DiffViewSafe } from '../../src/components/DiffView.js';
import { buildRealGitRepo, NAMES } from '../../src/test-utils/realGitPatches.js';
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
  '@@ -50,1 +50,2 @@',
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

// Context lines between two added lines: a new-side range from L2 to L4 must
// quote the context line between its ends, in split view too.
const RANGE_PATCH = [
  'diff --git a/c.ts b/c.ts',
  '--- a/c.ts',
  '+++ b/c.ts',
  '@@ -1,3 +1,5 @@',
  ' ctx1',
  '+a',
  ' ctx2',
  '+b',
  ' ctx3',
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

  test('the whitespace toggle stays reachable when the filtered patch is empty', async ({ mount }) => {
    // git -w can reduce a patch to nothing; the control to turn it off must
    // not disappear with the rows.
    const component = await mount(
      <DiffViewSafe patch="" hideWhitespace onToggleWhitespace={() => {}} emptyMessage="No changes after hiding whitespace." />
    );
    await expect(component.getByText('No changes after hiding whitespace.')).toBeVisible();
    await expect(component.getByRole('button', { name: 'Show whitespace changes' })).toBeVisible();
  });

  test('renders a real git patch with git\'s --numstat counts and every edit selectable', async ({ mount }) => {
    const repo = buildRealGitRepo();
    const patch = repo.patch();
    const numstat = [...repo.numstat().values()].filter((counts): counts is [number, number] => counts !== null);
    repo.cleanup();
    let reported: DiffLineSelection | null = null;
    const component = await mount(<DiffViewSafe patch={patch} onSelectLines={(selection) => { reported = selection; }} />);
    // Rendered added/removed rows add up to git's own --numstat totals.
    await expect(component.locator('.bg-good\\/10')).toHaveCount(numstat.reduce((sum, [added]) => sum + added, 0));
    await expect(component.locator('.bg-critical\\/10')).toHaveCount(numstat.reduce((sum, [, removed]) => sum + removed, 0));
    // First and last edit of a many-hunk file are both present and selectable.
    await expect(component.getByText('line 1 EDITED', { exact: true })).toBeVisible();
    await component.getByRole('button', { name: 'Line 301 (new) in many-hunks.txt' }).click();
    await component.getByRole('button', { name: /Comment on L301/ }).click();
    expect(reported).toEqual({ path: 'many-hunks.txt', side: 'new', startLine: 301, endLine: 301, lines: ['+line 300 EDITED'] });
    // A line-ending-only change shows its CR.
    await expect(component.getByTitle('CRLF line ending')).not.toHaveCount(0);
  });

  test('a renamed file shows both names and quotes removed lines under the old name', async ({ mount }) => {
    const repo = buildRealGitRepo();
    const patch = repo.git(['-c', 'core.quotePath=false', 'diff', '--no-color', '-C', 'HEAD~1', 'HEAD', '--', NAMES.renamedFrom, NAMES.renamedTo]);
    repo.cleanup();
    let reported: DiffLineSelection | null = null;
    const component = await mount(<DiffViewSafe patch={patch} onSelectLines={(selection) => { reported = selection; }} />);
    await expect(component.getByText(`${NAMES.renamedFrom} → ${NAMES.renamedTo}`, { exact: true })).toBeVisible();
    await component.getByRole('button', { name: `Line 21 (old) in ${NAMES.renamedTo}` }).click();
    await component.getByRole('button', { name: /Comment on L21/ }).click();
    expect(reported).toEqual({ path: NAMES.renamedFrom, side: 'old', startLine: 21, endLine: 21, lines: ['-keep 21'] });
  });

  test('an edit next to a no-newline marker stays rendered and reachable at the row cap', async ({ mount, page }) => {
    const repo = buildRealGitRepo();
    const patch = repo.git(['diff', '--no-color', 'HEAD~1', 'HEAD', '--', 'no-newline-both.txt']);
    repo.cleanup();
    const component = await mount(<DiffViewSafe patch={patch} maxRenderedRows={2} onSelectLines={() => {}} />);
    await expect(component.getByText('only old', { exact: true })).toBeVisible();
    await expect(component.getByText('only new', { exact: true })).toBeVisible();
    await expect(component.getByText('\\ No newline at end of file')).toHaveCount(2);
    await component.getByRole('button', { name: 'Line 1 (old) in no-newline-both.txt' }).focus();
    await page.keyboard.press('ArrowDown');
    await expect(component.getByRole('button', { name: 'Line 1 (new) in no-newline-both.txt' })).toBeFocused();
    await expect(component.getByRole('button', { name: 'Next rows' })).toHaveCount(0);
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
    const component = await mount(<DiffViewSafe patch={bigPatch(1500)} collapseThreshold={400} />);
    // No rows are in the DOM before any expand click.
    await expect(component.getByText('added line 1500')).toHaveCount(0);
    await expect(component.getByRole('button', { name: 'Show all 1500 lines in big.txt' })).toBeVisible();
    await component.getByRole('button', { name: 'Show all 1500 lines in big.txt' }).click();
    await expect(component.getByText('added line 1500')).toBeVisible();
  });

  test('expanding one large file pages its rows under a fixed row cap', async ({ mount }) => {
    const component = await mount(
      <DiffViewSafe patch={bigPatch(5000)} collapseThreshold={400} maxRenderedRows={2000} onSelectLines={() => {}} />
    );
    await component.getByRole('button', { name: 'Show all 5000 lines in big.txt' }).click();
    const rows = component.locator('button[aria-label^="Line "]');
    await expect(rows).toHaveCount(2000);
    await expect(component.getByText('added line 2001', { exact: true })).toHaveCount(0);
    await expect(component.getByText('Rows 1–2000 of 5000')).toBeVisible();
    // Paging never raises the number of mounted rows.
    await component.getByRole('button', { name: 'Next rows' }).click();
    await expect(rows).toHaveCount(2000);
    await expect(component.getByText('added line 2001', { exact: true })).toBeVisible();
    await expect(component.getByText('added line 1', { exact: true })).toHaveCount(0);
    await component.getByRole('button', { name: 'Next rows' }).click();
    await expect(rows).toHaveCount(1000);
    await expect(component.getByText('Rows 4001–5000 of 5000')).toBeVisible();
    await expect(component.getByRole('button', { name: 'Next rows' })).toBeDisabled();
  });

  test('pages rows across many files', async ({ mount }) => {
    const files = Array.from({ length: 6 }, (_, f) => bigPatch(400).replaceAll('big.txt', `f${f}.txt`)).join('');
    const component = await mount(<DiffViewSafe patch={files} collapseThreshold={400} maxRenderedRows={1000} />);
    await expect(component.getByText('f0.txt', { exact: true })).toBeVisible();
    await expect(component.getByText('f2.txt', { exact: true })).toBeVisible();
    await expect(component.getByText('added line 200', { exact: true })).toHaveCount(3);
    await expect(component.getByText('f3.txt', { exact: true })).toHaveCount(0);
    await expect(component.getByText('Rows 1–1000 of 2400')).toBeVisible();
    await component.getByRole('button', { name: 'Next rows' }).click();
    // f2 continues on the next page from its 201st row.
    await expect(component.getByText('f2.txt', { exact: true })).toBeVisible();
    await expect(component.getByText('added line 201', { exact: true })).toHaveCount(3);
    await expect(component.getByText('f0.txt', { exact: true })).toHaveCount(0);
    await expect(component.getByText('f4.txt', { exact: true })).toBeVisible();
    await expect(component.getByText('f5.txt', { exact: true })).toHaveCount(0);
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

  test('a split-view new-side range quotes the context lines between its ends', async ({ mount }) => {
    let reported: DiffLineSelection | null = null;
    const component = await mount(
      <DiffViewSafe patch={RANGE_PATCH} onSelectLines={(selection) => { reported = selection; }} />
    );
    await component.getByRole('button', { name: 'Switch to split view' }).click();
    await component.getByRole('button', { name: 'Line 2 (new) in c.ts' }).click();
    await component.getByRole('button', { name: 'Line 4 (new) in c.ts' }).click({ modifiers: ['Shift'] });
    await component.getByRole('button', { name: /Comment on L2-L4/ }).click();
    expect(reported).toEqual({
      path: 'c.ts',
      side: 'new',
      startLine: 2,
      endLine: 4,
      lines: ['+a', ' ctx2', '+b']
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

  test('keyboard: shift+arrow onto the other side starts a fresh range instead of mixing line numbers', async ({ mount, page }) => {
    let reported: DiffLineSelection | null = null;
    const component = await mount(<DiffViewSafe patch={PATCH} onSelectLines={(selection) => { reported = selection; }} />);
    const first = component.getByRole('button', { name: 'Line 1 (new) in src/app.ts' });
    await first.focus();
    await expect(first).toBeFocused();
    // ArrowUp at the first row stays put.
    await page.keyboard.press('ArrowUp');
    await expect(first).toBeFocused();
    // Display order: context L1 (new), removed L2 (old), added L2/L3 (new),
    // context L4 (new). Extending onto the old side must not reuse the new
    // side's line number.
    await page.keyboard.press('Shift+ArrowDown');
    await expect(component.getByRole('button', { name: 'Line 2 (old) in src/app.ts' })).toBeFocused();
    await component.getByRole('button', { name: /Comment on L2/ }).click();
    expect(reported).toEqual({ path: 'src/app.ts', side: 'old', startLine: 2, endLine: 2, lines: ['-const b = 2;'] });
  });

  test('keyboard: shift+arrow within the same side extends the range', async ({ mount, page }) => {
    let reported: DiffLineSelection | null = null;
    const component = await mount(<DiffViewSafe patch={PATCH} onSelectLines={(selection) => { reported = selection; }} />);
    await component.getByRole('button', { name: 'Line 2 (new) in src/app.ts' }).click();
    await page.keyboard.press('Shift+ArrowDown');
    await expect(component.getByRole('button', { name: 'Line 3 (new) in src/app.ts' })).toBeFocused();
    await component.getByRole('button', { name: /Comment on L2-L3/ }).click();
    expect(reported).toEqual({
      path: 'src/app.ts',
      side: 'new',
      startLine: 2,
      endLine: 3,
      lines: ['+const b   =   2;', '+const c = 3;']
    });
  });

  test('keyboard navigation never targets rows that are not mounted', async ({ mount, page }) => {
    const files = Array.from({ length: 6 }, (_, f) => bigPatch(400).replaceAll('big.txt', `f${f}.txt`)).join('');
    const component = await mount(
      <DiffViewSafe patch={files} collapseThreshold={400} maxRenderedRows={1000} onSelectLines={() => {}} />
    );
    // The first page ends at f2's 200th row; f3+ are not mounted.
    const last = component.getByRole('button', { name: 'Line 200 (new) in f2.txt' });
    await last.focus();
    await expect(last).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(last).toBeFocused();
    await expect(component.getByRole('button', { name: 'Line 1 (new) in f3.txt' })).toHaveCount(0);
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
