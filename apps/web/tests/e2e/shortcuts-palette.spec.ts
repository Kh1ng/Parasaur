import { expect, test, type APIRequestContext } from '@playwright/test';

const MOCK_BASE_URL = process.env.PARASAUR_MOCK_BASE_URL ?? 'http://127.0.0.1:3774';

async function selectScenario(request: APIRequestContext, name: string): Promise<void> {
  const response = await request.post(`${MOCK_BASE_URL}/api/mock/scenario`, { data: { name } });
  expect(response.ok(), await response.text()).toBe(true);
}

/**
 * Browser coverage for the keyboard-shortcut surfaces: modal scoping, focus
 * return, the remap recorder's overwrite flow, physical-digit page shortcuts,
 * and chat commands. Unit tests cover the pure dispatch rules; these cover
 * the DOM wiring.
 */

test('palette opens from the navbar button and Ctrl+K; Escape returns focus to the button', async ({ page }) => {
  await page.goto('/');
  const button = page.getByRole('button', { name: 'Open command palette' });
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Command palette' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('command-palette-button');

  await page.keyboard.press('Control+k');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(dialog).toHaveCount(0);
});

test('a modal labelled only via aria-labelledby still blocks shortcuts', async ({ page }) => {
  await page.goto('/?page=kanban');
  // Simulate the work-detail drawer: a native modal with no aria-label.
  await page.evaluate(() => {
    const dialog = document.createElement('dialog');
    dialog.id = 'probe-modal';
    dialog.setAttribute('aria-labelledby', 'probe-modal-title');
    dialog.innerHTML = '<h2 id="probe-modal-title">Probe</h2>';
    document.body.appendChild(dialog);
    (dialog as HTMLDialogElement).showModal();
  });
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);
  // mod+alt+1 is Go to Overview; it must not navigate behind the modal.
  await page.keyboard.press('Control+Alt+1');
  await expect(page).toHaveURL(/[?&]page=kanban/);
  await page.evaluate(() => (document.getElementById('probe-modal') as HTMLDialogElement).close());
});

test('under the open palette, non-owning commands do not fire behind it', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog', { name: 'Command palette' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Control+Alt+4');
  await expect(page).not.toHaveURL(/page=kanban/);
  await expect(dialog).toBeVisible();
  // The owning command still toggles the palette closed.
  await page.keyboard.press('Control+k');
  await expect(dialog).toHaveCount(0);
});

test('page shortcuts match the physical digit key, not the produced character, and ignore keypad digits', async ({ page }) => {
  await page.goto('/');
  // AZERTY shape: the Digit1 key produces "&"; the binding is mod+alt+1.
  await page.evaluate(() => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '&', code: 'Digit1', ctrlKey: true, altKey: true, bubbles: true }));
  });
  await expect(page).toHaveURL(/[?&]page=overview/);
  // Keypad digit (Numpad1) must not trigger the numbered default.
  await page.goto('/?page=kanban');
  await page.evaluate(() => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Numpad1', ctrlKey: true, altKey: true, bubbles: true }));
  });
  await expect(page).toHaveURL(/[?&]page=kanban/);
});

test('recorder conflict shows the other command label and Overwrite clears the old binding in one update', async ({ page }) => {
  await page.goto('/?side=settings');
  const newChatRow = page.getByRole('listitem').filter({ hasText: 'New chat' });
  await newChatRow.getByRole('button', { name: 'Change shortcut for New chat' }).click();
  await page.keyboard.press('Control+k');
  // Conflict is shown before saving, with the other command's label.
  const alert = page.getByRole('alert').filter({ hasText: 'Open command palette' });
  await expect(alert).toBeVisible();
  expect(await page.evaluate(() => window.localStorage.getItem('gah-shortcuts'))).toBeNull();
  await alert.getByRole('button', { name: 'Overwrite' }).click();
  // One update: New chat owns Ctrl+K, the palette's binding is cleared.
  expect(await page.evaluate(() => window.localStorage.getItem('gah-shortcuts'))).toBe(JSON.stringify({ 'chat.new': 'mod+k', 'palette.open': null }));
  await expect(newChatRow.getByText('Ctrl+K')).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: 'Open command palette' }).getByText('Not bound')).toBeVisible();
  // The remap persists across reload and dispatch follows the new owner.
  await page.reload();
  await expect(page.getByRole('listitem').filter({ hasText: 'New chat' }).getByText('Ctrl+K')).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);
  // Reset all restores defaults.
  await page.getByRole('button', { name: 'Reset all to defaults' }).click();
  expect(await page.evaluate(() => window.localStorage.getItem('gah-shortcuts'))).toBe('{}');
  await expect(page.getByRole('listitem').filter({ hasText: 'Open command palette' }).getByText('Ctrl+K')).toBeVisible();
});

test('choosing Toggle docked chat panel from the palette keeps focus on a surviving control', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?page=overview&dock=chat');
  await expect(page.getByRole('complementary', { name: 'Chat' })).toBeVisible();
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog', { name: 'Command palette' });
  await dialog.getByRole('combobox').fill('toggle docked');
  await dialog.getByRole('option', { name: /Toggle docked chat panel/ }).click();
  await expect(page.getByRole('complementary', { name: 'Chat' })).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
  expect(await page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('aria-label'))).toBeTruthy();
  await page.keyboard.press('Control+Alt+x');
  await expect(page.getByRole('complementary', { name: 'Chat' })).toBeVisible();
});

test.describe('palette dismissal on a touch screen', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 700 } });

  test('the close button and backdrop both dismiss the palette and restore focus', async ({ page }) => {
    await page.goto('/?page=chat&profile=fixture&chat=default');
    const composer = page.getByPlaceholder(/Message the manager/);
    const dialog = page.getByRole('dialog', { name: 'Command palette' });

    await composer.focus();
    await page.keyboard.press('Control+k');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Close command palette' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close command palette' }).tap();
    await expect(dialog).toHaveCount(0);
    await expect(composer).toBeFocused();

    await page.keyboard.press('Control+k');
    await dialog.getByRole('combobox').tap();
    await expect(dialog).toBeVisible();
    await page.touchscreen.tap(1, 1);
    await expect(dialog).toHaveCount(0);
    await expect(composer).toBeFocused();
  });
});

test('keyboard shortcuts help lists both commands in one Commands section', async ({ page }) => {
  await page.goto('/?side=settings');
  await page.getByRole('button', { name: 'View shortcuts' }).click();
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  const group = dialog.getByRole('region', { name: 'Commands', exact: true });
  await expect(group).toHaveCount(1);
  await expect(group.getByText('Open command palette')).toBeVisible();
  await expect(group.getByText('Show keyboard shortcuts')).toBeVisible();
  await page.keyboard.press('Control+Alt+y');
  await expect(dialog).toHaveCount(0);
});

test('next chat cycles the default conversation into a live session', async ({ page, request }) => {
  await selectScenario(request, 'normal');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?page=chat&profile=fixture&chat=default');
  await expect(page.getByPlaceholder(/Message the manager/)).toBeVisible();
  await page.keyboard.press('Control+Shift+ArrowDown');
  await expect(page).toHaveURL(/[?&]chat=mock-session-1/);
  await page.keyboard.press('Control+Shift+ArrowUp');
  // Back to the default conversation: the chat param is removed (null session).
  await expect(page).not.toHaveURL(/[?&]chat=mock-session-1/);

  const composer = page.getByPlaceholder(/Message the manager/);
  await composer.focus();
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette.getByRole('option', { name: /Next chat/ })).toBeVisible();
  await expect(palette.getByRole('option', { name: /Previous chat/ })).toBeVisible();
});
