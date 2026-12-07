import { describe, expect, it } from '@jest/globals';
import {
  applyHideWhitespace,
  countAdded,
  countDeleted,
  countDiffLines,
  hideWhitespaceInHunk,
  normalizeWhitespace,
  parseUnifiedDiff,
  type DiffLine
} from './diff.js';

const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,4 +1,5 @@ export function app() {',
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

  it('treats a bare empty line inside a hunk as an empty context line', () => {
    const files = parseUnifiedDiff('diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n \n+x\n');
    expect(files[0].hunks[0].lines[0]).toMatchObject({ type: 'context', text: '', oldLine: 1, newLine: 1 });
  });

  it('handles CRLF line endings and quoted paths', () => {
    const patch = 'diff --git "a/wei rd.txt" "b/wei rd.txt"\r\n--- "a/wei rd.txt"\r\n+++ "b/wei rd.txt"\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n';
    const [file] = parseUnifiedDiff(patch);
    expect(file.path).toBe('wei rd.txt');
    expect(file.hunks[0].lines.map((line) => line.type)).toEqual(['del', 'add']);
  });

  it('detects renames', () => {
    const patch = 'diff --git a/old.ts b/new.ts\nsimilarity index 90%\nrename from old.ts\nrename to new.ts\n--- a/old.ts\n+++ b/new.ts\n@@ -1 +1 @@\n-a\n+b\n';
    const [file] = parseUnifiedDiff(patch);
    expect(file.status).toBe('renamed');
    expect(file.path).toBe('new.ts');
  });

  it('returns no files for an empty patch', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
  });

  it('counts content, added and deleted lines', () => {
    const [file] = parseUnifiedDiff(PATCH);
    expect(countDiffLines(file)).toBe(5);
    expect(countAdded(file)).toBe(2);
    expect(countDeleted(file)).toBe(1);
  });
});

describe('hideWhitespaceInHunk', () => {
  it('turns del/add pairs that differ only in whitespace into context', () => {
    const lines: DiffLine[] = [
      { type: 'del', text: 'const x = 1;', oldLine: 1, newLine: null },
      { type: 'add', text: 'const  x  =  1;', oldLine: null, newLine: 1 },
      { type: 'del', text: 'real change', oldLine: 2, newLine: null },
      { type: 'add', text: 'changed', oldLine: null, newLine: 2 }
    ];
    expect(hideWhitespaceInHunk(lines)).toEqual([
      { type: 'context', text: 'const x = 1;', oldLine: 1, newLine: 1 },
      { type: 'del', text: 'real change', oldLine: 2, newLine: null },
      { type: 'add', text: 'changed', oldLine: null, newLine: 2 }
    ]);
  });

  it('leaves non-whitespace changes alone and keeps meta lines', () => {
    const lines: DiffLine[] = [
      { type: 'del', text: 'a', oldLine: 1, newLine: null },
      { type: 'meta', text: '\\ No newline at end of file', oldLine: null, newLine: null },
      { type: 'add', text: 'b', oldLine: null, newLine: 1 }
    ];
    const result = hideWhitespaceInHunk(lines);
    expect(result.map((line) => line.type)).toEqual(['del', 'meta', 'add']);
  });

  it('normalizeWhitespace collapses all whitespace runs', () => {
    expect(normalizeWhitespace('  a \t b  ')).toBe('a b');
  });
});

describe('applyHideWhitespace', () => {
  it('turns whitespace-only hunks into context and drops meta-only hunks', () => {
    const [file] = parseUnifiedDiff([
      'diff --git a/f b/f',
      '--- a/f',
      '+++ b/f',
      '@@ -1 +1 @@',
      '-a',
      '+ a',
      '@@ -5 +5 @@',
      '\\ No newline at end of file',
      '@@ -9 +9 @@',
      '-x',
      '+y'
    ].join('\n'));
    const filtered = applyHideWhitespace(file);
    expect(filtered.hunks.map((hunk) => hunk.header)).toEqual(['@@ -1 +1 @@', '@@ -9 +9 @@']);
    expect(filtered.hunks[0].lines).toEqual([{ type: 'context', text: 'a', oldLine: 1, newLine: 1 }]);
  });
});
