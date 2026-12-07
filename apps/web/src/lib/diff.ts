/**
 * Minimal unified-diff parser for the diff viewer. Parses the plain patch
 * text the server produces (`git diff --no-color`) into per-file hunks of
 * typed lines with old/new line numbers. No dependency: the format is small
 * and stable.
 *
 * Hunk content is recognized by counting down the hunk header's old/new
 * line counts, so a changed line that begins with `-- ` or `++ ` (a removed
 * SQL comment, say) is never mistaken for a file header. File headers are
 * only read outside hunks. Anything the parser does not understand (e.g. a
 * combined `diff --cc` section) is kept verbatim on the file's `raw` field.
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

export type DiffFileStatus = 'added' | 'deleted' | 'modified' | 'renamed' | 'copied' | 'binary';

export interface DiffFile {
  oldPath: string;
  newPath: string;
  /** Display path: the new path, or the old path for deletions. */
  path: string;
  status: DiffFileStatus;
  /** One-line explanation for entries without hunks (binary, mode-only,
   * pure rename), or extra detail for renames/copies. */
  note: string | null;
  /** Verbatim patch text for a section the structured parser does not
   * handle (combined diffs). Rendered as raw text instead of rows. */
  raw: string | null;
  hunks: DiffHunk[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const GIT_HEADER = /^diff --git (.+)$/;
const COMBINED_HEADER = /^diff --(?:cc|combined) /;
const QUOTED = /^"((?:[^"\\]|\\.)*)"$/;

/** Decodes git's C-style path quoting (octal escapes are bytes, not JSON). */
export function unquoteGitPath(raw: string): string {
  const quoted = QUOTED.exec(raw);
  if (!quoted) return raw;
  const inner = quoted[1];
  const simple: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (next in simple) {
        bytes.push(simple[next]);
        i += 1;
        continue;
      }
      const octal = /^[0-7]{3}/.exec(inner.slice(i + 1));
      if (octal) {
        bytes.push(Number.parseInt(octal[0], 8));
        i += 3;
        continue;
      }
      bytes.push(...encoder.encode(next));
      i += 1;
      continue;
    }
    bytes.push(...encoder.encode(ch));
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
}

/** Strips git's `a/`/`b/` prefixes and quoting from a diff path. */
function cleanPath(raw: string): string {
  const path = unquoteGitPath(raw.trim());
  if (path === '/dev/null') return path;
  return path.replace(/^[ab]\//, '');
}

/** Splits `diff --git a/x b/y` into the two raw paths, honoring quoting. */
function splitGitHeader(rest: string): [string, string] {
  const twoQuoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest);
  if (twoQuoted) return [twoQuoted[1], twoQuoted[2]];
  // Unquoted paths may contain spaces; the b/ prefix marks the split. The
  // ---/+++ lines correct the paths whenever they are present.
  const splitAt = rest.indexOf(' b/');
  if (splitAt > 0) return [rest.slice(0, splitAt), rest.slice(splitAt + 1)];
  return [rest, rest];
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
  let remainingOld = 0;
  let remainingNew = 0;
  let rawLines: string[] | null = null;
  // Lines seen outside a hunk that no header rule recognized; if the file
  // ends with none parsed, they become its raw fallback instead of
  // vanishing silently.
  let pendingMeta: string[] = [];

  const inHunk = () => remainingOld > 0 || remainingNew > 0;
  const finishHunk = () => {
    if (current && hunk) current.hunks.push(hunk);
    hunk = null;
    remainingOld = 0;
    remainingNew = 0;
  };
  const finishFile = () => {
    finishHunk();
    if (current && rawLines) current.raw = rawLines.join('\n');
    else if (current && current.hunks.length === 0 && pendingMeta.length > 0) {
      // Unsupported section inside a recognized file: keep it verbatim.
      current.raw = pendingMeta.join('\n');
      current.note = current.note ?? 'Unrecognized diff section; shown as raw text.';
    }
    rawLines = null;
    pendingMeta = [];
    current = null;
  };
  const startFile = (oldRaw: string, newRaw: string): DiffFile => {
    finishFile();
    const oldPath = cleanPath(oldRaw);
    const newPath = cleanPath(newRaw);
    current = {
      oldPath,
      newPath,
      path: newPath === '/dev/null' ? oldPath : newPath,
      status: 'modified',
      note: null,
      raw: null,
      hunks: []
    };
    files.push(current);
    return current;
  };

  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const gitHeader = GIT_HEADER.exec(line);
    const combinedHeader = !gitHeader && COMBINED_HEADER.test(line);

    // A file header always starts a new file — even when a malformed hunk's
    // line counts never reached zero, it must not be read as hunk content.
    if (gitHeader || combinedHeader) {
      finishFile();
      if (combinedHeader) {
        // Combined (merge) diff: keep the section verbatim.
        current = { oldPath: '', newPath: '', path: line, status: 'modified', note: 'Combined diff (merge commit); shown as raw text.', raw: null, hunks: [] };
        files.push(current);
        rawLines = [line];
      } else if (gitHeader) {
        const [oldRaw, newRaw] = splitGitHeader(gitHeader[1]);
        startFile(oldRaw, newRaw);
      }
      continue;
    }
    if (current && rawLines) {
      rawLines.push(line);
      continue;
    }
    if (!current) continue;

    // A "\ No newline at end of file" marker belongs to the open hunk even
    // when it trails the final content line (counts already at zero).
    if (hunk && line.startsWith('\\')) {
      hunk.lines.push({ type: 'meta', text: line, oldLine: null, newLine: null });
      continue;
    }

    if (!inHunk()) {
      // Extended header lines, only valid between hunks / before the first
      // hunk -- never inside one, where `-- x` is a removed line.
      if (line.startsWith('--- ')) {
        current.oldPath = cleanPath(line.slice(4));
        if (current.oldPath === '/dev/null') current.status = 'added';
        continue;
      }
      if (line.startsWith('+++ ')) {
        current.newPath = cleanPath(line.slice(4));
        if (current.newPath === '/dev/null') current.status = 'deleted';
        current.path = current.newPath === '/dev/null' ? current.oldPath : current.newPath;
        if (current.oldPath !== '/dev/null' && current.newPath !== '/dev/null' && current.oldPath !== current.newPath && current.status === 'modified') current.status = 'renamed';
        continue;
      }
      if (line.startsWith('new file mode ')) { current.status = 'added'; continue; }
      if (line.startsWith('deleted file mode ')) { current.status = 'deleted'; continue; }
      if (line.startsWith('rename from ')) { current.status = 'renamed'; current.note = `Renamed from ${unquoteGitPath(line.slice(12))}`; current.oldPath = unquoteGitPath(line.slice(12)); continue; }
      if (line.startsWith('rename to ')) { current.newPath = unquoteGitPath(line.slice(10)); current.path = current.newPath; continue; }
      if (line.startsWith('copy from ')) { current.status = 'copied'; current.note = `Copied from ${unquoteGitPath(line.slice(10))}`; continue; }
      if (line.startsWith('copy to ')) { current.newPath = unquoteGitPath(line.slice(8)); current.path = current.newPath; continue; }
      if (line.startsWith('old mode ') || line.startsWith('new mode ')) {
        if (!current.note) current.note = `Mode changed (${line})`;
        continue;
      }
      if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        current.status = 'binary';
        current.note = 'Binary file';
        continue;
      }
      // index/similarity/dissimilarity lines and other meta: ignored.
      const header = HUNK_HEADER.exec(line);
      if (header) {
        // A new hunk header always closes the previous hunk first, so a
        // file with several hunks keeps all of them.
        finishHunk();
        oldLine = Number(header[1]);
        newLine = Number(header[3]);
        remainingOld = header[2] === undefined ? 1 : Number(header[2]);
        remainingNew = header[4] === undefined ? 1 : Number(header[4]);
        hunk = {
          header: line,
          oldStart: oldLine,
          oldCount: remainingOld,
          newStart: newLine,
          newCount: remainingNew,
          lines: []
        };
        continue;
      }
      if (line !== '' && !/^(index |similarity index |dissimilarity index )/.test(line)) pendingMeta.push(line);
      continue;
    }

    // Inside a hunk: every line is content, whatever it starts with.
    if (!hunk) continue;
    if (line.startsWith('\\')) {
      hunk.lines.push({ type: 'meta', text: line, oldLine: null, newLine: null });
    } else if (line.startsWith('+')) {
      hunk.lines.push({ type: 'add', text: line.slice(1), oldLine: null, newLine: newLine++ });
      remainingNew -= 1;
    } else if (line.startsWith('-')) {
      hunk.lines.push({ type: 'del', text: line.slice(1), oldLine: oldLine++, newLine: null });
      remainingOld -= 1;
    } else {
      // ' ' context, or a bare empty line some tools emit for empty context.
      hunk.lines.push({ type: 'context', text: line.startsWith(' ') ? line.slice(1) : line, oldLine: oldLine++, newLine: newLine++ });
      remainingOld -= 1;
      remainingNew -= 1;
    }
  }
  finishFile();
  return files;
}

/** Content/added/deleted counts in one pass. */
export function diffFileStats(file: DiffFile): { total: number; added: number; deleted: number } {
  let total = 0;
  let added = 0;
  let deleted = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'meta') continue;
      total += 1;
      if (line.type === 'add') added += 1;
      else if (line.type === 'del') deleted += 1;
    }
  }
  return { total, added, deleted };
}
