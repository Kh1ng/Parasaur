import { test, expect } from '@playwright/experimental-ct-react';
import type { Locator, Page } from '@playwright/test';
import React from 'react';
import { BUILTIN_TOKENS } from '../../src/lib/themes.js';
import { ThemedSection } from './fixtures/ThemedSection.js';

/** The inline value of one root token override, or '' when none is applied. */
function inlineToken(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => document.documentElement.style.getPropertyValue(`--${name}`), token);
}

async function inlineScheme(page: Page): Promise<string> {
  return page.evaluate(() => document.documentElement.style.getPropertyValue('color-scheme'));
}

/** Assert a built-in theme is applied with no custom overrides left behind:
 * data-theme alone would still pass with the override cleanup removed. */
async function expectBuiltinApplied(page: Page, id: string): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-theme', id);
  expect(await inlineToken(page, 'surface-page')).toEqual('');
  expect(await inlineToken(page, 'series-8')).toEqual('');
  expect(await inlineScheme(page)).toEqual('');
}

/** Set a value on a controlled input the way a user's keystroke would. */
async function setInputValue(page: Page, locator: Locator, value: string): Promise<void> {
  await locator.evaluate((element: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

/** A complete stored custom theme, as sanitizeTheme expects it. */
function storedNightfall() {
  return { id: 'nightfall', label: 'Nightfall', scheme: 'dark' as const, tokens: { ...BUILTIN_TOKENS.dark, 'surface-page': '29 32 33' } };
}

test.beforeEach(async ({ page }) => {
  await page.evaluate(() => localStorage.clear());
});

test('duplicate a theme, edit it with a live preview, save, apply and delete it', async ({ mount, page }) => {
  const section = await mount(<ThemedSection />);

  await section.getByRole('button', { name: 'Duplicate' }).click();
  await expect(section.getByRole('button', { name: 'Save' })).toBeVisible();
  // Editing applies the draft live: the document already wears it.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark-copy');
  await expect(section.getByLabel('Dark copy: Page')).toHaveValue('#0d0d0d');

  await section.getByLabel('Theme name').fill('Sunset');
  await setInputValue(page, section.getByLabel('Sunset: Page'), '#ff0000');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark-copy');
  expect(await inlineToken(page, 'surface-page')).toEqual('255 0 0');
  // White on pure red is about 4:1, below WCAG AA: the editor warns.
  await expect(section.getByText('Primary text on the page is')).toBeVisible();
  await expect(section.getByText('All text pairs meet')).toHaveCount(0);

  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByRole('button', { name: 'Save' })).toHaveCount(0);
  await expect(section.getByRole('button', { name: 'Sunset', exact: true })).toBeVisible();
  // Saving restores the selected built-in theme; the overrides are cleared.
  await expectBuiltinApplied(page, 'dark');

  const saved = section.getByRole('button', { name: 'Sunset', exact: true });
  await saved.click();
  await expect(saved).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'sunset');
  expect(await inlineToken(page, 'surface-page')).toEqual('255 0 0');
  expect(await inlineScheme(page)).toEqual('dark');
  expect(await page.evaluate(() => localStorage.getItem('gah-theme'))).toEqual('sunset');
  const stored = JSON.parse((await page.evaluate(() => localStorage.getItem('gah-custom-themes'))) ?? '[]');
  expect(stored.map((entry: { label: string }) => entry.label)).toEqual(['Sunset']);

  await section.getByRole('button', { name: 'Delete Sunset' }).click();
  await expect(section.getByRole('button', { name: 'Sunset', exact: true })).toHaveCount(0);
  await expect(section.getByRole('option', { name: 'Sunset' })).toHaveCount(0);
  // Deleting the applied theme falls back to a built-in one, overrides cleared.
  await expectBuiltinApplied(page, 'dark');
});

test('an import opens for review instead of applying, then saves and applies', async ({ mount, page }) => {
  const section = await mount(<ThemedSection />);
  const vscodeTheme = `{
  // A theme with JSONC quirks
  "name": "Dusk",
  "type": "dark",
  "colors": {
    "editor.background": "#1a1b26",
    "editor.foreground": "#c0caf5",
  },
}`;
  await page.locator('input[type="file"]').setInputFiles({ name: 'dusk.json', mimeType: 'application/json', buffer: Buffer.from(vscodeTheme, 'utf8') });

  // The import is previewed in the editor, with fallbacks visible, and is
  // neither selected nor saved yet.
  await expect(section.getByLabel('Theme name')).toHaveValue('Dusk');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dusk');
  expect(await inlineToken(page, 'surface-page')).toEqual('26 27 38');
  expect(await inlineToken(page, 'series-1')).toEqual('57 135 229');
  await expect(section.getByRole('button', { name: 'Dusk', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('gah-custom-themes'))).toBeNull();

  await section.getByRole('button', { name: 'Save' }).click();
  const dusk = section.getByRole('button', { name: 'Dusk', exact: true });
  await expect(dusk).toBeVisible();
  await expect(dusk).toHaveAttribute('aria-pressed', 'false');
  await expectBuiltinApplied(page, 'dark');

  await dusk.click();
  await expect(dusk).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dusk');
  expect(await inlineToken(page, 'ink-primary')).toEqual('192 202 245');

  // Switching back to a built-in theme clears every override.
  await section.getByRole('button', { name: 'Dark', exact: true }).click();
  await expectBuiltinApplied(page, 'dark');

  await section.getByRole('button', { name: 'Delete Dusk' }).click();
  await expect(dusk).toHaveCount(0);
  await expect(section.getByRole('option', { name: 'Dusk' })).toHaveCount(0);
});

test('the import control is reachable and operable by keyboard', async ({ mount, page }) => {
  const section = await mount(<ThemedSection />);
  const importButton = section.getByRole('button', { name: 'Import' });
  await importButton.focus();
  await expect(importButton).toBeFocused();
  const chooser = page.waitForEvent('filechooser');
  await importButton.press('Enter');
  await (await chooser).setFiles({
    name: 'keys.json', mimeType: 'application/json',
    buffer: Buffer.from('{"kind":"parasaur-theme","label":"Keys","scheme":"dark","tokens":{"surface-page":"#101010"}}', 'utf8'),
  });
  // Keyboard activation reached the same editor preview as a click.
  await expect(section.getByLabel('Theme name')).toHaveValue('Keys');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'keys');
});

test('a persisted custom theme is selected at startup and applies', async ({ mount, page }) => {
  // Seed before the page scripts run: this is the state main.tsx sees at boot.
  await page.addInitScript((seed: string) => {
    localStorage.setItem('gah-custom-themes', seed);
    localStorage.setItem('gah-theme', 'nightfall');
  }, JSON.stringify([storedNightfall()]));
  await page.reload();

  const section = await mount(<ThemedSection />);
  const saved = section.getByRole('button', { name: 'Nightfall', exact: true });
  // The store resolved the persisted selection at startup.
  await expect(saved).toHaveAttribute('aria-pressed', 'true');
  // Applying it drives the same resolution main.tsx performs before paint.
  await saved.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nightfall');
  expect(await inlineToken(page, 'surface-page')).toEqual('29 32 33');
});

test('startup falls back to Dark when the stored custom theme is gone', async ({ mount, page }) => {
  await page.addInitScript(() => localStorage.setItem('gah-theme', 'ghost'));
  await page.reload();
  const section = await mount(<ThemedSection />);
  await expect(section.getByRole('button', { name: 'Dark', exact: true })).toHaveAttribute('aria-pressed', 'true');
});
