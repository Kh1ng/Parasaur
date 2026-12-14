import { expect, test } from '@playwright/test';

for (const viewport of [
  { width: 320, height: 568 },
  { width: 390, height: 844 }
]) {
  test(`mobile control surface at ${viewport.width}x${viewport.height} provides thumb navigation, factory controls, and command palette without overflow`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/?page=overview');

    const bottomNav = page.getByTestId('mobile-bottom-nav');
    await expect(bottomNav).toBeVisible();

    for (const button of await bottomNav.locator('button:visible').all()) {
      const box = (await button.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
    }

    const controlBar = page.getByTestId('mobile-control-bar');
    await expect(controlBar).toBeVisible();
    await expect(controlBar.getByText('Factory control')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // 1-tap bottom nav transitions across core surfaces.
    await bottomNav.getByRole('button', { name: 'Go to Chat', exact: true }).click();
    await expect(page.getByPlaceholder(/Message the manager/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await bottomNav.getByRole('button', { name: /Go to Factory/ }).click();
    await expect(page.getByRole('heading', { name: 'Factory', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await bottomNav.getByRole('button', { name: 'Go to Git', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Git', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // More sheet surfaces the command palette and secondary destinations.
    await bottomNav.getByRole('button', { name: 'More views and commands' }).click();
    const sheet = page.getByTestId('mobile-more-sheet');
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: 'Open command palette' }).click();
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
    await page.getByRole('dialog', { name: 'Command palette' }).getByRole('button', { name: 'Close command palette', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Command palette' })).not.toBeVisible();

    // Navigate to Settings from the More sheet.
    await bottomNav.getByRole('button', { name: 'More views and commands' }).click();
    await sheet.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Connection & pairing' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await bottomNav.getByRole('button', { name: 'Go to Home', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  });
}

test('mobile bottom nav hides on short landscape viewports and desktop widths', async ({ page }) => {
  await page.setViewportSize({ width: 667, height: 375 });
  await page.goto('/?page=chat&profile=fixture&chat=mock-session-1');
  await expect(page.getByTestId('mobile-bottom-nav')).toBeHidden();
  const draft = page.getByPlaceholder(/Message the manager/);
  await expect(draft).toBeVisible();
  const overflow = await draft.evaluate((el) => el.parentElement!.getBoundingClientRect().bottom - window.innerHeight);
  expect(overflow).toBeLessThanOrEqual(0);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?page=overview');
  await expect(page.getByTestId('mobile-bottom-nav')).toBeHidden();
  await expect(page.getByTestId('mobile-control-bar')).toBeHidden();
});
