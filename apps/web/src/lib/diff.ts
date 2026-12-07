/**
 * Minimal unified-diff parser for the diff viewer. Parses the plain patch
 * text the server already produces (`git diff --no-color`) into per-file
 * hunks of typed lines with old/new line numbers. No dependency: the format
 * is small and stable.
 */

export type DiffLineType = 'context' | 'add' | 'del' | 'meta';

export interface DiffLine {
  type: DiffLineType;
  /** Line content without the leading ' ', '+' or '-' marker. */
  text: string;
  /** 1-based line number in the old file; null for added lines. */
  oldLine: number | null;
  /** 1-based line number in the new file; null for removed lines. */
  newLine: number | null;
}

export interface DiffHunk {
  /** Raw hunk header, e.g. "@@ -1,4 +1,5 @@ function foo". */
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export type DiffFileStatus = 'added' | 'deleted' | 'modified' | 'renamed';

export interface DiffFile {
  oldPath: string;
  newPath: string;
  /** Display path: the new path, or the old path for deletions. */
  path: string;
  status: DiffFileStatus;
  hunks: DiffHunk[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Strips git's `a/`/`b/` prefixes and C-style quoting from a diff path. */
function cleanPath(raw: string): string {
  let path = raw.trim();
  if (path.startsWith('"') && path.endsWith('"') && path.length > 1) {
    try {
      path = JSON.parse(path) as string;
    } catch {
      path = path.slice(1, -1);
    }
  }
  if (path === '/dev/null') return path;
  return path.replace(/^[ab]\//, '');
}

export function parseUnifiedDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  const lines = patch.split('\n');
  // A patch ending in a newline yields a trailing '' that is not a line.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let current: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const finishHunk = () => {
    if (current && hunk) current.hunks.push(hunk);
    hunk = null;
  };

  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('diff --git ')) {
      finishHunk();
      const match = /^diff --git "?a\/(.*?)"? "?b\/(.*?)"?$/.exec(line) ?? /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      const oldPath = match ? cleanPath(`a/${match[1]}`) : '';
      const newPath = match ? cleanPath(`b/${match[2]}`) : '';
      current = { oldPath, newPath, path: newPath || oldPath, status: 'modified', hunks: [] };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('--- ')) {
      current.oldPath = cleanPath(line.slice(4));
      if (current.oldPath === '/dev/null') current.status = 'added';
      else if (current.newPath !== '/dev/null' && current.oldPath !== current.newPath && current.status === 'modified') current.status = 'renamed';
      continue;
    }
    if (line.startsWith('+++ ')) {
      current.newPath = cleanPath(line.slice(4));
      if (current.newPath === '/dev/null') current.status = 'deleted';
      current.path = current.newPath === '/dev/null' ? current.oldPath : current.newPath;
      if (current.oldPath !== '/dev/null' && current.newPath !== '/dev/null' && current.oldPath !== current.newPath && current.status === 'modified') current.status = 'renamed';
      continue;
    }
    const header = HUNK_HEADER.exec(line);
    if (header) {
      finishHunk();
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      hunk = {
        header: line,
        oldStart: oldLine,
        oldCount: header[2] === undefined ? 1 : Number(header[2]),
        newStart: newLine,
        newCount: header[4] === undefined ? 1 : Number(header[4]),
        lines: []
      };
      continue;
    }
    if (!hunk) continue; // file meta (index, mode, similarity, ...)
    if (line.startsWith('\\')) {
      hunk.lines.push({ type: 'meta', text: line, oldLine: null, newLine: null });
    } else if (line.startsWith('+')) {
      hunk.lines.push({ type: 'add', text: line.slice(1), oldLine: null, newLine: newLine++ });
    } else if (line.startsWith('-')) {
      hunk.lines.push({ type: 'del', text: line.slice(1), oldLine: oldLine++, newLine: null });
    } else {
      // ' ' context, or a bare empty line some tools emit for empty context.
      hunk.lines.push({ type: 'context', text: line.startsWith(' ') ? line.slice(1) : line, oldLine: oldLine++, newLine: newLine++ });
    }
  }
  finishHunk();
  return files;
}

/** Total number of content lines (context/add/del) across a file's hunks. */
export function countDiffLines(file: DiffFile): number {
  return file.hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.type !== 'meta').length, 0);
}

export function countAdded(file: DiffFile): number {
  return file.hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.type === 'add').length, 0);
}

export function countDeleted(file: DiffFile): number {
  return file.hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.type === 'del').length, 0);
}

/** Whitespace-insensitive comparison key, mirroring `git diff -w`. */
export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Rewrites a hunk's lines the way `git diff -w` would: removed/added pairs
 * whose only difference is whitespace become context lines. Line numbers
 * keep their original meaning (old number from the del, new from the add). */
export function hideWhitespaceInHunk(lines: DiffLine[]): DiffLine[] {
  const out: DiffLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type !== 'del') {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    let delEnd = i;
    while (delEnd < lines.length && lines[delEnd].type === 'del') delEnd += 1;
    let addEnd = delEnd;
    while (addEnd < lines.length && lines[addEnd].type === 'add') addEnd += 1;
    const dels = lines.slice(i, delEnd);
    const remainingAdds = lines.slice(delEnd, addEnd);
    const unmatchedDels: DiffLine[] = [];
    const paired: DiffLine[] = [];
    for (const del of dels) {
      const index = remainingAdds.findIndex((add) => normalizeWhitespace(add.text) === normalizeWhitespace(del.text));
      if (index >= 0) {
        const [add] = remainingAdds.splice(index, 1);
        paired.push({ type: 'context', text: del.text, oldLine: del.oldLine, newLine: add.newLine });
      } else {
        unmatchedDels.push(del);
      }
    }
    out.push(...unmatchedDels, ...paired, ...remainingAdds);
    i = addEnd;
  }
  return out;
}

/** Applies hide-whitespace to every hunk, dropping hunks left with no
 * content lines. */
export function applyHideWhitespace(file: DiffFile): DiffFile {
  return {
    ...file,
    hunks: file.hunks
      .map((hunk) => ({ ...hunk, lines: hideWhitespaceInHunk(hunk.lines) }))
      .filter((hunk) => hunk.lines.some((line) => line.type !== 'meta'))
  };
}
