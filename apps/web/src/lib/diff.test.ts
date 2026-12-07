import { describe, expect, it } from '@jest/globals';
import { diffFileStats, parseUnifiedDiff, unquoteGitPath } from './diff.js';

const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@ export function app() {',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = 4;',
  ' const d = 5;',
  '\\ No newline at end of file',
  'diff --git a/new.txt b/new.txt',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/new.txt',
  '@@ -0,0 +1,2 @@',
  '+hello',
  '+world',
  'diff --git a/gone.txt b/gone.txt',
  'deleted file mode 100644',
  '--- a/gone.txt',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-bye',
  '-gone',
  ''
].join('\n');

describe('parseUnifiedDiff', () => {
  it('splits the patch into files with status and display path', () => {
    const files = parseUnifiedDiff(PATCH);
    expect(files.map((file) => ({ path: file.path, status: file.status }))).toEqual([
      { path: 'src/app.ts', status: 'modified' },
      { path: 'new.txt', status: 'added' },
      { path: 'gone.txt', status: 'deleted' }
    ]);
  });

  it('assigns old/new line numbers per hunk header', () => {
    const [file] = parseUnifiedDiff(PATCH);
    expect(file.hunks).toHaveLength(1);
    const types = file.hunks[0].lines.map((line) => line.type);
    expect(types).toEqual(['context', 'del', 'add', 'add', 'context', 'meta']);
    const [context, del, add, add2, context2] = file.hunks[0].lines;
    expect([context.oldLine, context.newLine]).toEqual([1, 1]);
    expect([del.oldLine, del.newLine]).toEqual([2, null]);
    expect([add.oldLine, add.newLine]).toEqual([null, 2]);
    expect([add2.oldLine, add2.newLine]).toEqual([null, 3]);
    expect([context2.oldLine, context2.newLine]).toEqual([3, 4]);
  });

  it('starts a new-file hunk at old line 0 and a deleted-file hunk at new line 0', () => {
    const [, added, deleted] = parseUnifiedDiff(PATCH);
    expect(added.hunks[0].oldStart).toBe(0);
    expect(added.hunks[0].lines[0]).toMatchObject({ type: 'add', oldLine: null, newLine: 1 });
    expect(deleted.hunks[0].newStart).toBe(0);
    expect(deleted.hunks[0].lines[0]).toMatchObject({ type: 'del', oldLine: 1, newLine: null });
  });

  it('parses hunk headers without a count (single-line hunks)', () => {
    const files = parseUnifiedDiff('diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n');
    expect(files[0].hunks[0]).toMatchObject({ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 });
  });

  it('handles CRLF line endings', () => {
    const patch = 'diff --git a/f b/f\r\n--- a/f\r\n+++ b/f\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n';
    const [file] = parseUnifiedDiff(patch);
    expect(file.hunks[0].lines.map((line) => line.type)).toEqual(['del', 'add']);
  });

  it('returns no files for an empty patch', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
  });

  it('reports content/added/deleted counts in one pass', () => {
    const [file] = parseUnifiedDiff(PATCH);
    expect(diffFileStats(file)).toEqual({ total: 5, added: 2, deleted: 1 });
  });
});

describe('hunk-content boundary (review finding: "-- "/"++ " lines)', () => {
  // A removed SQL comment appears as `--- old comment`; an added marker as
  // `+++ new marker`. Both must stay hunk content, not become file headers.
  const SQL_PATCH = [
    'diff --git a/query.sql b/query.sql',
    '--- a/query.sql',
    '+++ b/query.sql',
    '@@ -1,3 +1,3 @@',
    ' select 1;',
    '--- old comment',
    '+++ new marker',
    ' select 2;',
    ''
  ].join('\n');

  it('does not treat hunk lines starting with -- or ++ as file headers', () => {
    const files = parseUnifiedDiff(SQL_PATCH);
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe('query.sql');
    expect(files[0].status).toBe('modified');
    const lines = files[0].hunks[0].lines;
    expect(lines.map((line) => line.type)).toEqual(['context', 'del', 'add', 'context']);
    expect(lines[1]).toMatchObject({ type: 'del', text: '-- old comment', oldLine: 2, newLine: null });
    expect(lines[2]).toMatchObject({ type: 'add', text: '++ new marker', oldLine: null, newLine: 2 });
    expect(lines[3]).toMatchObject({ type: 'context', text: 'select 2;', oldLine: 3, newLine: 3 });
  });

  it('resumes file-header parsing after the hunk counts reach zero', () => {
    const patch = [
      'diff --git a/f b/f',
      '--- a/f',
      '+++ b/f',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git a/g b/g',
      '--- a/g',
      '+++ b/g',
      '@@ -1 +1 @@',
      '-c',
      '+d',
      ''
    ].join('\n');
    const files = parseUnifiedDiff(patch);
    expect(files.map((file) => file.path)).toEqual(['f', 'g']);
    expect(files[1].hunks[0].lines.map((line) => line.text)).toEqual(['c', 'd']);
  });

  it('handles two chunks joined with no separator (server join)', () => {
    // The server joins per-file chunks with '' — each chunk ends in \n, so
    // the next "diff --git" follows immediately with no blank line.
    const patch = 'diff --git a/a.txt b/a.txt\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+one\ndiff --git a/b.txt b/b.txt\n--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n+two\n';
    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(2);
    expect(files[0].hunks[0].lines).toHaveLength(1);
    expect(files[1].path).toBe('b.txt');
    expect(files[1].hunks[0].lines[0]).toMatchObject({ type: 'add', text: 'two', newLine: 1 });
  });
});

describe('extended headers and quoting (review finding: renames/binary/modes/quotePath)', () => {
  it('reads rename from/to and marks the file renamed', () => {
    const patch = [
      'diff --git a/old.ts b/new.ts',
      'similarity index 92%',
      'rename from old.ts',
      'rename to new.ts',
      '--- a/old.ts',
      '+++ b/new.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      ''
    ].join('\n');
    const [file] = parseUnifiedDiff(patch);
    expect(file.status).toBe('renamed');
    expect(file.path).toBe('new.ts');
    expect(file.note).toContain('old.ts');
    expect(file.hunks[0].lines).toHaveLength(2);
  });

  it('marks binary files with a note instead of an empty modified section', () => {
    const patch = [
      'diff --git a/logo.png b/logo.png',
      'index 111..222 100644',
      'Binary files a/logo.png and b/logo.png differ',
      ''
    ].join('\n');
    const [file] = parseUnifiedDiff(patch);
    expect(file.status).toBe('binary');
    expect(file.note).toBe('Binary file');
    expect(file.hunks).toHaveLength(0);
  });

  it('marks mode-only changes with a note', () => {
    const patch = 'diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n';
    const [file] = parseUnifiedDiff(patch);
    expect(file.status).toBe('modified');
    expect(file.note).toContain('Mode changed');
    expect(file.hunks).toHaveLength(0);
  });

  it('marks copies', () => {
    const patch = 'diff --git a/a.ts b/b.ts\nsimilarity index 100%\ncopy from a.ts\ncopy to b.ts\n';
    const [file] = parseUnifiedDiff(patch);
    expect(file.status).toBe('copied');
    expect(file.path).toBe('b.ts');
  });

  it('keeps a combined diff section as raw text', () => {
    const patch = [
      'diff --cc merged.ts',
      'index 111,222..333 100644',
      '--- a/merged.ts',
      '+++ b/merged.ts',
      '@@ -1,2 -1,2 +1,2 @@',
      '++merged line',
      ''
    ].join('\n');
    const [file] = parseUnifiedDiff(patch);
    expect(file.raw).toContain('diff --cc merged.ts');
    expect(file.raw).toContain('++merged line');
    expect(file.note).toContain('Combined diff');
    expect(file.hunks).toHaveLength(0);
  });

  it('decodes git octal-quoted paths (caf\\303\\251.txt -> café.txt)', () => {
    expect(unquoteGitPath('"caf\\303\\251.txt"')).toBe('café.txt');
    expect(unquoteGitPath('"a\\tb.txt"')).toBe('a\tb.txt');
    expect(unquoteGitPath('plain.txt')).toBe('plain.txt');
    const patch = 'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\n--- "a/caf\\303\\251.txt"\n+++ "b/caf\\303\\251.txt"\n@@ -1 +1 @@\n-a\n+b\n';
    const [file] = parseUnifiedDiff(patch);
    expect(file.path).toBe('café.txt');
  });
});
