/** The files a paste should attach: none when the clipboard also carries
 * text (spreadsheet cells, office apps put a rendered image beside the
 * text), so the text paste goes through untouched. */
export function pastedFiles(clipboard: Pick<DataTransfer, 'files' | 'getData'>): File[] {
  if (clipboard.files.length === 0 || clipboard.getData('text/plain')) return [];
  return Array.from(clipboard.files);
}
