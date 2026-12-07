import { pastedFiles } from './chatAttachments';

const clipboard = (files: File[], text: string) => ({
  files: Object.assign([...files], { item: (index: number) => files[index] ?? null }) as unknown as FileList,
  getData: (type: string) => (type === 'text/plain' ? text : '')
});

test('a files-only paste attaches the files', () => {
  const file = new File(['x'], 'shot.png', { type: 'image/png' });
  expect(pastedFiles(clipboard([file], ''))).toEqual([file]);
});

test('a paste that carries text keeps the text and attaches nothing', () => {
  expect(pastedFiles(clipboard([new File(['x'], 'cells.png')], 'a\tb'))).toEqual([]);
  expect(pastedFiles(clipboard([], 'plain'))).toEqual([]);
});
