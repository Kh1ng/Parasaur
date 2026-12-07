import { test, expect } from '@playwright/experimental-ct-react';
import React from 'react';
import { CustomThemesSection } from '../../src/components/CustomThemesSection.js';

// The section shares localStorage with the rest of the app; start clean.
test.beforeEach(async ({ page }) => {
  await page.evaluate(() => localStorage.clear());
});

/** Set a value on a controlled input the way a user's keystroke would. */
async function setInputValue(page: import('@playwright/test').Page, locator: import('@playwright/test').Locator, value: string): Promise<void> {
  await locator.evaluate((element: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

test('duplicate a theme, edit it with a live preview, save, apply and delete it', async ({ mount, page }) => {
  const section = await mount(<CustomThemesSection />);

  await section.getByRole('button', { name: 'Duplicate' }).click();
  await expect(section.getByRole('button', { name: 'Save' })).toBeVisible();
  // Editing applies the draft live: the document already wears it.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark-copy');
  await expect(section.getByLabel('Dark copy: Page')).toHaveValue('#0d0d0d');

  await section.getByLabel('Theme name').fill('Sunset');
  await setInputValue(page, section.getByLabel('Sunset: Page'), '#ff0000');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark-copy');
  await expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--surface-page'))).toEqual('255 0 0');
  // White on pure red is about 4:1, below WCAG AA: the editor warns.
  await expect(section.getByRole('alert')).toContainText('below the WCAG AA minimum');

  await section.getByRole('button', { name: 'Save' }).click();
  const saved = section.getByRole('button', { name: 'Sunset', exact: true });
  await expect(saved).toBeVisible();
  // Saving restores the selected theme until the saved one is picked.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await saved.click();
  await expect(saved).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'dark');
  expect(await page.evaluate(() => localStorage.getItem('gah-theme'))).toEqual('dark-copy');
  const stored = JSON.parse((await page.evaluate(() => localStorage.getItem('gah-custom-themes'))) ?? '[]');
  expect(stored.map((entry: { label: string }) => entry.label)).toEqual(['Sunset']);

  await section.getByRole('button', { name: 'Delete Sunset' }).click();
  await expect(saved).toHaveCount(0);
  // Deleting the applied theme falls back to a built-in one.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('import a VS Code theme file with comments and apply it', async ({ mount, page }) => {
  const section = await mount(<CustomThemesSection />);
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
  const dusk = section.getByRole('button', { name: 'Dusk', exact: true });
  await expect(dusk).toBeVisible();
  // Importing selects the new theme, and unmapped tokens fall back to Dark.
  await expect(dusk).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dusk');
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--surface-page'))).toEqual('26 27 38');
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--series-1'))).toEqual('57 135 229');

  await section.getByRole('button', { name: 'Delete Dusk' }).click();
  await expect(dusk).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});
