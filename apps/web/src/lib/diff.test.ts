import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { diffFileStats, parseUnifiedDiff, type DiffFile } from './diff.js';
import { buildMergePatch, buildRealGitRepo, NAMES, type RealGitRepo } from '../test-utils/realGitPatches.js';

// Every patch here is produced by git at test time; nothing is hand-written.
let repo: RealGitRepo;
beforeAll(() => { repo = buildRealGitRepo(); });
afterAll(() => repo.cleanup());

/** Parsed files must match git's own per-file accounting exactly, and every
 * row must carry the real line from the old or new file at its number. */
function checkAgainstGit(files: DiffFile[], numstat: Map<string, [number, number] | null>, whitespace = false) {
  expect(files.map((file) => file.path).sort()).toEqual([...numstat.keys()].sort());
  for (const file of files) {
    expect({ path: file.path, raw: file.raw }).toEqual({ path: file.path, raw: null });
    const counts = numstat.get(file.path);
    const stats = diffFileStats(file);
    if (counts === null) {
      expect({ path: file.path, status: file.status, stats }).toEqual({ path: file.path, status: 'binary', stats: { total: 0, added: 0, deleted: 0 } });
      continue;
    }
    expect({ path: file.path, counts: [stats?.added, stats?.deleted] }).toEqual({ path: file.path, counts });
    const oldText = file.oldPath === '/dev/null' ? [] : repo.show('HEAD~1', file.oldPath).split('\n');
    const newText = file.newPath === '/dev/null' ? [] : repo.show('HEAD', file.newPath).split('\n');
    for (const hunk of file.hunks) {
      const rows = hunk.lines.filter((line) => line.type !== 'meta');
      expect(rows.filter((line) => line.type !== 'add')).toHaveLength(hunk.oldCount);
      expect(rows.filter((line) => line.type !== 'del')).toHaveLength(hunk.newCount);
      for (const line of rows) {
        // Under -w git prints context lines from the new side.
        if (line.oldLine !== null && !(whitespace && line.type === 'context')) expect({ path: file.path, line: line.oldLine, text: line.text }).toEqual({ path: file.path, line: line.oldLine, text: oldText[line.oldLine - 1] });
        if (line.newLine !== null) expect({ path: file.path, line: line.newLine, text: line.text }).toEqual({ path: file.path, line: line.newLine, text: newText[line.newLine - 1] });
      }
    }
  }
}

describe('parseUnifiedDiff against real git output', () => {
  it('matches --numstat and real line numbers for every file', () => {
    checkAgainstGit(parseUnifiedDiff(repo.patch()), repo.numstat());
  });

  it('matches with git -w (hide whitespace) too', () => {
    checkAgainstGit(parseUnifiedDiff(repo.patch(['-w'])), repo.numstat(['-w']), true);
  });

  it("decodes git's default octal path quoting to the same names", () => {
    const quoted = repo.git(['-c', 'core.quotePath=true', 'diff', '--no-ext-diff', '--no-color', '-C', 'HEAD~1', 'HEAD']);
    expect(parseUnifiedDiff(quoted).map((file) => file.path).sort()).toEqual([...repo.numstat().keys()].sort());
  });

  it('keeps every hunk of a many-hunk file', () => {
    const file = parseUnifiedDiff(repo.patch()).find((candidate) => candidate.path === 'many-hunks.txt')!;
    expect(file.hunks.length).toBeGreaterThanOrEqual(5);
  });

  it('reads statuses and notes from the extended headers', () => {
    const byPath = new Map(parseUnifiedDiff(repo.patch()).map((file) => [file.path, file]));
    expect(byPath.get(NAMES.renamedTo)).toMatchObject({ status: 'renamed', oldPath: NAMES.renamedFrom });
    expect(byPath.get('pure rename dst.txt')).toMatchObject({ status: 'renamed', oldPath: 'pure-rename-src.txt', hunks: [] });
    expect(byPath.get(NAMES.bom)).toMatchObject({ status: 'renamed', oldPath: 'bom-src.txt', hunks: [] });
    expect(byPath.get('copy-dst.txt')).toMatchObject({ status: 'copied', oldPath: 'copy-src.txt' });
    expect(byPath.get('binary.dat')).toMatchObject({ status: 'binary' });
    expect(byPath.get(NAMES.modeOnly)).toMatchObject({ status: 'modified', hunks: [], note: expect.stringMatching(/100644.*100755/) });
    // git -C pairs the deleted and the added empty file as a rename.
    expect(byPath.get('empty-added.txt')).toMatchObject({ status: 'renamed', oldPath: 'empty-deleted.txt', hunks: [] });
    expect(byPath.get('no-newline-new.txt')).toMatchObject({ status: 'modified' });
  });

  it('keeps carriage returns in content, so a line-ending-only change stays visible', () => {
    const byPath = new Map(parseUnifiedDiff(repo.patch()).map((file) => [file.path, file]));
    const crlf = byPath.get('crlf.txt')!.hunks[0].lines;
    expect(crlf.find((line) => line.type === 'add')?.text).toBe('TWO\r');
    const eol = byPath.get('eol-only.txt')!.hunks[0].lines.filter((line) => line.type !== 'meta');
    expect(eol.map((line) => [line.type, line.text])).toEqual([['del', 'same text\r'], ['add', 'same text']]);
  });

  it('attaches the no-newline marker to the open hunk on either side', () => {
    const byPath = new Map(parseUnifiedDiff(repo.patch()).map((file) => [file.path, file]));
    const both = byPath.get('no-newline-both.txt')!.hunks[0].lines.map((line) => line.type);
    expect(both).toEqual(['del', 'meta', 'add', 'meta']);
  });

  it('falls back to the raw text of the whole file when any section is not understood', () => {
    const patch = repo.patch();
    // Append an unrecognized section after crlf.txt's valid hunk.
    const marker = '+TWO\r\n three\r\n';
    const withUnknown = patch.replace(marker, `${marker}GIT binary patch\nliteral 3\n`);
    expect(withUnknown).not.toBe(patch);
    const file = parseUnifiedDiff(withUnknown).find((candidate) => candidate.path === 'crlf.txt')!;
    expect(file.hunks).toEqual([]);
    expect(file.raw).toContain('GIT binary patch');
    expect(file.raw).toContain('+TWO\r');
    expect(diffFileStats(file)).toBeNull();
  });

  it('shows a combined (merge) diff as raw text with no counts', () => {
    const merge = buildMergePatch();
    try {
      const files = parseUnifiedDiff(merge.patch);
      expect(files).toHaveLength(1);
      expect(files[0].raw).toBe(merge.patch.replace(/\n$/, ''));
      expect(diffFileStats(files[0])).toBeNull();
    } finally {
      merge.cleanup();
    }
  });

  it('returns no files for an empty patch', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
  });
});
