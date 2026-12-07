import { expect, test } from '@playwright/experimental-ct-react';
import { ChatAttachButton } from '../../src/components/ChatAttachButton';

test('a supported backend opens the picker and hands over the chosen files', async ({ mount, page }) => {
  // Function props are proxied: File arguments arrive serialized, so count them.
  const chosen: number[] = [];
  let unsupported = 0;
  await mount(
    <ChatAttachButton disabled={false} title="Attach images or text files" unsupported={false}
      onFiles={(files) => { chosen.push(files.length); }} onUnsupported={() => { unsupported++; }} />
  );
  await page.getByTestId('chat-attach-input').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') });
  await expect.poll(() => chosen).toEqual([1]);
  expect(unsupported).toBe(0);
});

test('an unsupported backend reports the attempt instead of opening a picker', async ({ mount, page }) => {
  let unsupported = 0;
  let pickerOpened = false;
  page.on('filechooser', () => { pickerOpened = true; });
  await mount(
    <ChatAttachButton disabled={false} title="Attachments are not supported on the vibe backend yet." unsupported
      onFiles={() => undefined} onUnsupported={() => { unsupported++; }} />
  );
  const button = page.getByRole('button', { name: 'Attach files' });
  await expect(button).toHaveAttribute('title', /not supported on the vibe backend/);
  await button.click();
  await expect.poll(() => unsupported).toBe(1);
  expect(pickerOpened).toBe(false);
});
