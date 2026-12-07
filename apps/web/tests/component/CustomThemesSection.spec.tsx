import { test, expect } from '@playwright/experimental-ct-react';
import type { Locator, Page } from '@playwright/test';
import React from 'react';
import { Navbar } from '../../src/components/Navbar.js';
import { WebSocketProvider } from '../../src/ws/WebSocketContext.js';
import { BUILTIN_TOKENS, THEME_TOKENS } from '../../src/lib/themes.js';
import { ThemedSection } from './fixtures/ThemedSection.js';

/** The inline value of one root token override, or '' when none is applied. */
function inlineToken(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => document.documentElement.style.getPropertyValue(`--${name}`), token);
}

/** Assert a built-in theme is applied with no custom overrides left behind:
 * data-theme alone would still pass with the override cleanup removed, so
 * every token override and the inline color-scheme are checked. */
async function expectBuiltinApplied(page: Page, id: string): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-theme', id);
  const leftovers = await page.evaluate((names: string[]) => {
    const root = document.documentElement;
    return [root.style.getPropertyValue('color-scheme'), ...names.map((name) => root.style.getPropertyValue(`--${name}`))];
  }, [...THEME_TOKENS]);
  expect(leftovers.filter((value) => value !== '')).toEqual([]);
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
function storedTheme(id: string, label: string, overrides: Record<string, string> = {}) {
  return { id, label, scheme: 'dark' as const, tokens: { ...BUILTIN_TOKENS.dark, ...overrides } };
}

test.beforeEach(async ({ page }) => {
  await page.evaluate(() => localStorage.clear());
});

test('duplicate a theme, edit its sample preview, save, apply and delete it', async ({ mount, page }) => {
  const section = await mount(<ThemedSection />);

  await section.getByRole('button', { name: 'Duplicate' }).click();
  await expect(section.getByRole('button', { name: 'Save' })).toBeVisible();
  await expect(section.getByLabel('Dark copy: Page')).toHaveValue('#0d0d0d');

  await section.getByLabel('Theme name').fill('Sunset');
  await setInputValue(page, section.getByLabel('Sunset: Page'), '#ff0000');
  // The preview is scoped to the sample: the app keeps its own theme, with
  // no root overrides, while the draft is being edited.
  const sample = section.getByLabel('Theme preview sample');
  await expect(sample).toHaveCSS('background-color', 'rgb(255, 0, 0)');
  await expectBuiltinApplied(page, 'dark');
  // White on pure red is about 4:1, below WCAG AA: the editor warns.
  await expect(section.getByText('Primary text on the page is')).toBeVisible();
  await expect(section.getByText('all meet the')).toHaveCount(0);

  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByRole('button', { name: 'Save' })).toHaveCount(0);
  const saved = section.getByRole('button', { name: 'Sunset', exact: true });
  await expect(saved).toBeVisible();
  await expectBuiltinApplied(page, 'dark');

  await saved.click();
  await expect(saved).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'sunset');
  expect(await inlineToken(page, 'surface-page')).toEqual('255 0 0');
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('color-scheme'))).toEqual('dark');
  expect(await page.evaluate(() => localStorage.getItem('gah-theme'))).toEqual('sunset');
  const stored = JSON.parse((await page.evaluate(() => localStorage.getItem('gah-custom-themes'))) ?? '[]');
  expect(stored.map((entry: { label: string }) => entry.label)).toEqual(['Sunset']);

  await section.getByRole('button', { name: 'Delete Sunset' }).click();
  await expect(section.getByRole('button', { name: 'Sunset', exact: true })).toHaveCount(0);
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

  // The import is previewed in the editor's sample, with fallbacks visible,
  // and is neither selected nor saved yet: the document never sees it.
  await expect(section.getByLabel('Theme name')).toHaveValue('Dusk');
  await expect(section.getByLabel('Theme preview sample')).toHaveCSS('background-color', 'rgb(26, 27, 38)');
  await expectBuiltinApplied(page, 'dark');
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
});

test('a second import cannot silently discard the first preview', async ({ mount, page }) => {
  const section = await mount(<ThemedSection />);
  await section.getByRole('button', { name: 'Duplicate' }).click();
  // While a preview is open, the import control is disabled.
  const importButton = section.getByRole('button', { name: 'Import' });
  await expect(importButton).toBeDisabled();
  await section.getByRole('button', { name: 'Cancel' }).click();
  await expect(importButton).toBeEnabled();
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
  await expect(section.getByLabel('Theme preview sample')).toHaveCSS('background-color', 'rgb(16, 16, 16)');
});

test('an unreadable theme is refused at selection and never takes over the app', async ({ mount, page }) => {
  const section = await mount(<ThemedSection />);
  // A Dark file with only a white page: missing tokens inherit Dark's white
  // primary text — 1:1 on the page and on cards.
  const whiteout = '{"kind":"parasaur-theme","label":"Whiteout","scheme":"dark","tokens":{"surface-page":"#ffffff","surface-card":"#ffffff","accent-fill":"#ffffff"}}';
  await page.locator('input[type="file"]').setInputFiles({ name: 'whiteout.json', mimeType: 'application/json', buffer: Buffer.from(whiteout, 'utf8') });
  await expect(section.getByLabel('Theme name')).toHaveValue('Whiteout');
  // The sample shows how unreadable the draft is; the app stays readable.
  await expect(section.getByLabel('Theme preview sample')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expectBuiltinApplied(page, 'dark');

  await section.getByRole('button', { name: 'Save' }).click();
  const whiteoutButton = section.getByRole('button', { name: 'Whiteout', exact: true });
  await expect(whiteoutButton).toBeVisible();

  // Selecting it is refused with the reason shown; nothing is applied or persisted.
  await whiteoutButton.click();
  await expect(section.getByRole('alert')).toContainText('Refused to select');
  await expect(section.getByRole('alert')).toContainText('3:1');
  await expectBuiltinApplied(page, 'dark');
  expect(await page.evaluate(() => localStorage.getItem('gah-theme'))).toBeNull();

  // A readable theme still selects normally.
  await section.getByRole('button', { name: 'Dark', exact: true }).click();
  await expect(section.getByRole('alert')).toHaveCount(0);
});

test('the editor keeps a visible focus ring under a custom accent', async ({ mount, page }) => {
  // A stored theme whose accent matches the editor panel: the global focus
  // colour would disappear into it.
  const lowAccent = storedTheme('lowaccent', 'Low Accent', { accent: '20 20 20' });
  await page.addInitScript((seed: string) => {
    localStorage.setItem('gah-custom-themes', seed);
    localStorage.setItem('gah-theme', 'lowaccent');
  }, JSON.stringify([lowAccent]));
  await page.reload();

  const section = await mount(<ThemedSection />);
  // Keyboard-only, so the focus states below are the real ones.
  const edit = section.getByRole('button', { name: 'Edit Low Accent' });
  await edit.focus();
  await edit.press('Enter');
  const cancel = section.getByRole('button', { name: 'Cancel' });
  await cancel.focus();
  expect(await cancel.evaluate((element) => getComputedStyle(element).outlineColor)).toEqual('rgb(30, 98, 180)');
  const save = section.getByRole('button', { name: 'Save' });
  await save.focus();
  expect(await save.evaluate((element) => getComputedStyle(element).outlineColor)).toEqual('rgb(30, 98, 180)');
});

test('a persisted custom theme is applied at boot, before any interaction', async ({ mount, page }) => {
  await page.addInitScript((seed: string) => {
    localStorage.setItem('gah-custom-themes', seed);
    localStorage.setItem('gah-theme', 'nightfall');
  }, JSON.stringify([storedTheme('nightfall', 'Nightfall', { 'surface-page': '29 32 33' })]));
  await page.reload();

  // Mounting evaluates the app modules against the seeded storage; the
  // store applies the persisted selection as part of its boot, without any
  // interaction from this test. No click happens before these assertions.
  const section = await mount(<ThemedSection />);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'nightfall');
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'dark');
  expect(await inlineToken(page, 'surface-page')).toEqual('29 32 33');
  await expect(section.getByRole('button', { name: 'Nightfall', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // Leaving the custom theme clears every override.
  await section.getByRole('button', { name: 'Dark', exact: true }).click();
  await expectBuiltinApplied(page, 'dark');
});

test('boot falls back to Dark when the stored custom theme is gone', async ({ mount, page }) => {
  await page.addInitScript(() => localStorage.setItem('gah-theme', 'ghost'));
  await page.reload();
  // Applied when the modules evaluate, before any interaction.
  await mount(<ThemedSection />);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const leftovers = await page.evaluate((names: string[]) => {
    const root = document.documentElement;
    return [root.style.getPropertyValue('color-scheme'), ...names.map((name) => root.style.getPropertyValue(`--${name}`))];
  }, [...THEME_TOKENS]);
  expect(leftovers.filter((value) => value !== '')).toEqual([]);
});

test('the navbar carries an always-readable reset control', async ({ mount, page }) => {
  await page.addInitScript((seed: string) => {
    localStorage.setItem('gah-custom-themes', seed);
    localStorage.setItem('gah-theme', 'nightfall');
  }, JSON.stringify([storedTheme('nightfall', 'Nightfall')]));
  await page.reload();

  const navbar = await mount(
    <WebSocketProvider>
      <Navbar currentPage="overview" sideView={null} chatOpen={false} onChatToggle={() => {}} onPageChange={() => {}} onImportProject={() => {}} onCreateProject={() => {}} />
    </WebSocketProvider>
  );
  const reset = navbar.getByRole('button', { name: 'Reset theme to built-in Dark' });
  await expect(reset).toBeVisible();
  // It paints its own solid fill, whatever the applied theme is.
  await expect(reset).toHaveCSS('background-color', 'rgb(30, 98, 180)');
  await expect(reset).toHaveCSS('color', 'rgb(255, 255, 255)');

  await reset.click();
  await expectBuiltinApplied(page, 'dark');
  await expect(reset).toHaveCount(0);
});
