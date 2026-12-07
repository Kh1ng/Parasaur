import { expect, test } from '@playwright/experimental-ct-react';
import { CommandPalette } from '../../src/components/CommandPalette';
import type { Command } from '../../src/lib/commands';

test('the selected option stays valid when the command list shrinks', async ({ mount, page }) => {
  let runs = 0;
  const commands: Command[] = [
    { id: 'first', label: 'First command', defaultKey: 'mod+k', run: () => { runs++; } },
    { id: 'second', label: 'Second command', defaultKey: 'mod+alt+n', run: () => undefined }
  ];
  const props = {
    open: true,
    onClose: () => undefined,
    remaps: {},
    when: { turnRunning: false, embedActive: false },
    embedActive: false,
    onOpenChat: () => undefined
  };
  const palette = await mount(<CommandPalette {...props} commands={commands} />);
  const search = palette.getByRole('combobox');
  await search.press('ArrowDown');
  await expect(palette.getByRole('option', { selected: true })).toHaveText(/Second command/);

  await palette.update(<CommandPalette {...props} commands={commands.slice(0, 1)} />);
  const selected = palette.getByRole('option', { name: /First command/, selected: true });
  await expect(selected).toBeVisible();
  await expect(search).toHaveAttribute('aria-activedescendant', (await selected.getAttribute('id'))!);
  await search.press('Enter');
  await expect.poll(() => runs).toBe(1);
});
