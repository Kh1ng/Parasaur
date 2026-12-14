/**
 * Minimal unified-diff parser for the diff viewer. Parses the plain patch
 * text the server produces (`git diff --no-color`) into per-file hunks of
 * typed lines with old/new line numbers. No dependency: the format is small
 * and stable.
 *
 * The patch is split into per-file sections at `diff --git` lines (a content
 * line always starts with ' ', '+', '-' or '\', so it never starts a
 * section). Inside a section, hunk content is read by counting down the hunk
 * header's line counts, so content that looks like a header stays content.
 * A section with anything the parser does not fully understand (a combined
 * merge diff, an unknown extended header, malformed counts) is kept whole as
 * `raw` text rather than rendered partially.
 */

export type DiffLineType = 'context' | 'add' | 'del' | 'meta';

export interface DiffLine {
  type: DiffLineType;
  /** Line content without the leading marker; a CR before the newline is kept. */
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
  /** One-line explanation (binary, mode change, raw fallback). */
  note: string | null;
  /** The file's verbatim patch section when it is not fully understood;
   * rendered as text instead of rows, with no counts. */
  raw: string | null;
  hunks: DiffHunk[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const Q = '"(?:[^"\\\\]|\\\\.)*"';
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** Decodes git's C-style path quoting. Octal escapes are UTF-8 bytes;
 * literal characters are encoded by code point. */
export function unquoteGitPath(raw: string): string {
  if (!/^".*"$/s.test(raw)) return raw;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (const [, octal, escape, literal] of raw.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([\s\S])/gu)) {
    if (octal) bytes.push(Number.parseInt(octal, 8));
    else if (escape) bytes.push(ESCAPES[escape] ?? escape.charCodeAt(0));
    else bytes.push(...encoder.encode(literal));
  }
  // ignoreBOM: a leading U+FEFF is part of the name, not a byte-order mark.
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(new Uint8Array(bytes));
}

/** A `---`/`+++` path: git adds a tab after a name with a space (an
 * unquoted name never contains a tab), then quoting and the a/ b/ prefix. */
function headerPath(raw: string): string {
  const path = unquoteGitPath(raw.endsWith('\t') ? raw.slice(0, -1) : raw);
  return path === '/dev/null' ? path : path.replace(/^[ab]\//, '');
}

/** Splits `diff --git a/x b/y` into its two paths. Only needed when no
 * rename/copy or ---/+++ line names them, i.e. when both paths are equal. */
function splitGitHeader(rest: string): [string, string] {
  const quoted = new RegExp(`^(${Q}|[^"]+) (${Q}|[^"]+)$`).exec(rest);
  if (quoted && (quoted[1].startsWith('"') || quoted[2].startsWith('"'))) return [headerPath(quoted[1]), headerPath(quoted[2])];
  const half = (rest.length - 1) / 2;
  if (rest.slice(2, half) === rest.slice(half + 3)) return [rest.slice(2, half), rest.slice(half + 3)];
  const at = rest.indexOf(' b/');
  return at > 0 ? [headerPath(rest.slice(0, at)), headerPath(rest.slice(at + 1))] : [rest, rest];
}

function parseSection(lines: string[]): DiffFile {
  const head = /^diff --git (.+)$/.exec(lines[0]);
  const [oldPath, newPath] = head ? splitGitHeader(head[1]) : ['', unquoteGitPath(lines[0].replace(/^diff --\S+ /, ''))];
  const file: DiffFile = { oldPath, newPath, path: newPath, status: 'modified', note: null, raw: null, hunks: [] };
  const raw = (note: string): DiffFile => ({ ...file, path: file.path || lines[0], note, raw: lines.join('\n'), hunks: [] });
  if (!head) return raw('Combined diff (merge commit); shown as raw text.');
  let oldMode = '';
  let k = 1;
  for (; k < lines.length && !lines[k].startsWith('@@'); k += 1) {
    const line = lines[k];
    const value = (prefix: string) => (line.startsWith(prefix) ? line.slice(prefix.length) : null);
    let v: string | null;
    if ((v = value('--- ')) !== null) file.oldPath = headerPath(v);
    else if ((v = value('+++ ')) !== null) file.newPath = headerPath(v);
    else if ((v = value('rename from ')) !== null) { file.oldPath = unquoteGitPath(v); file.status = 'renamed'; }
    else if ((v = value('rename to ')) !== null) file.newPath = unquoteGitPath(v);
    else if ((v = value('copy from ')) !== null) { file.oldPath = unquoteGitPath(v); file.status = 'copied'; }
    else if ((v = value('copy to ')) !== null) file.newPath = unquoteGitPath(v);
    else if (value('new file mode ') !== null) file.status = 'added';
    else if (value('deleted file mode ') !== null) file.status = 'deleted';
    else if ((v = value('old mode ')) !== null) oldMode = v;
    else if ((v = value('new mode ')) !== null) file.note = `Mode ${oldMode} → ${v}`;
    else if (/^Binary files .* differ$/.test(line)) { file.status = 'binary'; file.note = 'Binary file'; }
    else if (!/^(index|similarity index|dissimilarity index) /.test(line)) return raw('Unrecognized diff section; shown as raw text.');
  }
  if (file.oldPath === '/dev/null') file.status = 'added';
  if (file.newPath === '/dev/null') file.status = 'deleted';
  file.path = file.status === 'deleted' || file.newPath === '/dev/null' ? file.oldPath : file.newPath;

  while (k < lines.length) {
    const header = HUNK_HEADER.exec(lines[k]);
    if (!header) return raw('Unrecognized diff section; shown as raw text.');
    let oldLine = Number(header[1]);
    let newLine = Number(header[3]);
    const hunk: DiffHunk = {
      header: lines[k], oldStart: oldLine, oldCount: header[2] === undefined ? 1 : Number(header[2]),
      newStart: newLine, newCount: header[4] === undefined ? 1 : Number(header[4]), lines: []
    };
    let oldLeft = hunk.oldCount;
    let newLeft = hunk.newCount;
    for (k += 1; k < lines.length && (oldLeft > 0 || newLeft > 0 || lines[k].startsWith('\\')); k += 1) {
      const line = lines[k];
      const marker = line[0];
      if (marker === '\\') hunk.lines.push({ type: 'meta', text: line, oldLine: null, newLine: null });
      else if (marker === '+') { hunk.lines.push({ type: 'add', text: line.slice(1), oldLine: null, newLine: newLine++ }); newLeft -= 1; }
      else if (marker === '-') { hunk.lines.push({ type: 'del', text: line.slice(1), oldLine: oldLine++, newLine: null }); oldLeft -= 1; }
      // ' ', or '' under git's diff.suppressBlankEmpty.
      else if (marker === ' ' || line === '') { hunk.lines.push({ type: 'context', text: line.slice(1), oldLine: oldLine++, newLine: newLine++ }); oldLeft -= 1; newLeft -= 1; }
      else return raw('Unrecognized diff section; shown as raw text.');
      if (oldLeft < 0 || newLeft < 0) return raw('Unrecognized diff section; shown as raw text.');
    }
    if (oldLeft > 0 || newLeft > 0) return raw('Unrecognized diff section; shown as raw text.');
    file.hunks.push(hunk);
  }
  return file;
}

export function parseUnifiedDiff(patch: string): DiffFile[] {
  const lines = patch.split('\n');
  // A patch ending in a newline yields a trailing '' that is not a line.
  if (lines.at(-1) === '') lines.pop();
  const sections: string[][] = [];
  for (const line of lines) {
    if (/^diff --(git|cc|combined) /.test(line)) sections.push([line]);
    else sections.at(-1)?.push(line);
  }
  return sections.map(parseSection);
}

/** Content/added/deleted counts in one pass; null for a raw section, whose
 * counts are unknown. */
export function diffFileStats(file: DiffFile): { total: number; added: number; deleted: number } | null {
  if (file.raw !== null) return null;
  let added = 0;
  let deleted = 0;
  let total = 0;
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
