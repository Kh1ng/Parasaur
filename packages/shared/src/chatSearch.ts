/**
 * Plain case-insensitive substring matching over chat message text, shared by
 * the server's chat-search endpoint and the web UI's snippet/highlight
 * rendering. This is the deliberate ceiling of chat search: no index and no
 * search library -- a substring scan is exact, dependency-free, and fast
 * enough at the capped query/result sizes the server enforces
 * (apps/server/src/managerChat/chatSearch.ts).
 *
 * Matching policy (deterministic and locale-independent):
 * - Both sides are normalised to NFC, so composed and decomposed spellings of
 *   the same text match each other (including Hangul jamo composition).
 * - The match runs on the NFC form, but every returned offset is mapped back
 *   to WHOLE grapheme clusters of the ORIGINAL text (Intl.Segmenter), so a
 *   hit can never point inside a cluster, never splits a surrogate pair, and
 *   never comes back empty when case folding expands a character (e.g. 'İ').
 * - Case-insensitivity comes from the RegExp 'i' flag (Unicode simple case
 *   folding), never from toLocaleLowerCase, which is locale-dependent
 *   (Turkish 'I') and differs between server and browser.
 */

export interface TextMatch {
  /** UTF-16 code-unit index of the match start within the ORIGINAL text. */
  index: number;
  /** The matched source text (whole graphemes, original casing). */
  text: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface GraphemeOffsets {
  /** mapStart[i] / mapEnd[i]: original-text range of the source grapheme
   * covering NFC index i. */
  mapStart: number[];
  mapEnd: number[];
}

/**
 * Map each index of the NFC form back to a whole source grapheme.
 * Falls back to code-point segmentation when Intl.Segmenter is unavailable.
 */
function graphemeOffsets(text: string): GraphemeOffsets {
  const mapStart: number[] = [];
  const mapEnd: number[] = [];
  const pushSegment = (segment: string, start: number) => {
    const segmentNfc = segment.normalize('NFC');
    for (let i = 0; i < segmentNfc.length; i += 1) {
      mapStart.push(start);
      mapEnd.push(start + segment.length);
    }
  };
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    for (const segment of segmenter.segment(text)) {
      pushSegment(segment.segment, segment.index);
    }
  } else {
    // Code-point fallback when Intl.Segmenter is unavailable.
    let index = 0;
    for (const char of text) {
      pushSegment(char, index);
      index += char.length;
    }
  }
  return { mapStart, mapEnd };
}

/** Case-insensitive, NFC-normalised matches for `query` in `text`, with
 * overlapping source ranges merged at whole grapheme boundaries. An empty or
 * whitespace-only query matches nothing. At most `maxMatches` hits are
 * collected (pass a cap so a pathological query cannot allocate millions of
 * records). */
export function findTextMatches(text: string, query: string, maxMatches = Infinity): TextMatch[] {
  const needle = query.trim().normalize('NFC');
  if (needle === '' || text === '' || maxMatches <= 0) return [];
  // ASCII (except CRLF) has one code unit per grapheme. NFC alone does not
  // imply that: combining marks and joined emoji can already be normalized.
  const needsOffsets = /[^\x00-\x7f]|\r\n/.test(text);
  const normalized = needsOffsets ? text.normalize('NFC') : text;
  let offsets: GraphemeOffsets | undefined;
  const pattern = new RegExp(escapeRegExp(needle), 'giu');
  const matches: TextMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(normalized)) !== null) {
    if (needsOffsets) offsets ??= graphemeOffsets(text);
    // Map back to whole source graphemes: start of the first covered
    // grapheme, end of the grapheme covering the last matched character.
    const start = offsets?.mapStart[match.index] ?? match.index;
    const end = offsets?.mapEnd[pattern.lastIndex - 1] ?? pattern.lastIndex;
    const previous = matches.at(-1);
    if (previous && start < previous.index + previous.text.length) {
      if (end > previous.index + previous.text.length) previous.text = text.slice(previous.index, end);
      continue;
    }
    if (matches.length >= maxMatches) break;
    matches.push({ index: start, text: text.slice(start, end) });
  }
  return matches;
}

/** A short window of `text` around the match at `index`, trimmed with
 * ellipses. Slicing is by code point, so a surrogate pair or emoji is never
 * cut in half. */
export function snippetAround(text: string, index: number, matchLength: number, radius = 60): string {
  const points = Array.from(text);
  // Translate the UTF-16 `index`/`matchLength` into code-point positions.
  let cpStart = 0;
  let utf16 = 0;
  while (cpStart < points.length && utf16 < index) {
    utf16 += points[cpStart].length;
    cpStart += 1;
  }
  let cpEnd = cpStart;
  let consumed = utf16;
  while (cpEnd < points.length && consumed < index + matchLength) {
    consumed += points[cpEnd].length;
    cpEnd += 1;
  }
  const start = Math.max(0, cpStart - radius);
  const end = Math.min(points.length, cpEnd + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < points.length ? '…' : '';
  return `${prefix}${points.slice(start, end).join('')}${suffix}`;
}

export interface HighlightPart {
  text: string;
  /** True when this part is one of the query's matches and should render highlighted. */
  match: boolean;
}

/** Split `text` into plain and matched parts so a renderer can highlight every
 * occurrence of `query` (e.g. with <mark>) without regex-escaping the query. */
export function highlightParts(text: string, query: string, maxMatches?: number): HighlightPart[] {
  const matches = findTextMatches(text, query, maxMatches);
  if (matches.length === 0) return [{ text, match: false }];
  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.index > cursor) parts.push({ text: text.slice(cursor, match.index), match: false });
    parts.push({ text: match.text, match: true });
    cursor = match.index + match.text.length;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), match: false });
  return parts;
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', copy: '©'
};

/** Decode the HTML entities markdown passes through to the rendered text. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return HTML_ENTITIES[body] ?? whole;
  });
}

/**
 * The searchable text of a transcript message: an approximation of what the
 * markdown renderer displays, derived from the same source the server scan
 * and the find counter both use, so search, count and highlights agree.
 *
 * Removed because the rendered output does not show them: link/image
 * destinations (inline, reference-style, autolinks), link reference
 * definitions, HTML entities (decoded to their rendered character), and
 * markdown markup (emphasis markers, code ticks, block markers). Text
 * emphasis content itself is kept, so a phrase spanning inline markup
 * (e.g. "bold plain" inside `**bold** plain`) stays searchable.
 */
export function searchableMessageText(text: string): string {
  const references = new Set<string>();
  // Link reference definitions occupy their own line: `[id]: url "title"`.
  const referenceKey = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase();
  let out = text.replace(/^(?:[ \t]*\r?\n)?[ \t]{0,3}\[([^\[\]\r\n]+)\]:[ \t]*\S+(?:[ \t]+"[^"\r\n]*")?[ \t]*\r?$/gm, (_, label: string) => {
    references.add(referenceKey(label));
    return '';
  });
  // Stop at the next opener so unmatched brackets cannot rescan the suffix.
  out = out.replace(/(?<!\\)!?\[([^\[\]]*)\]\([^\[)\s]*(?:[ \t]+"[^"\[\r\n]*")?\)/g, '$1');
  out = out.replace(/(?<!\\)!?\[([^\[\]]*)\]\[([^\[\]]*)\]/g, (whole, label: string, reference: string) =>
    references.has(referenceKey(reference || label)) ? label : whole);
  // Autolinks render as their label.
  out = out.replace(/<(https?:\/\/[^<>\s]+)>/g, '$1');
  // Fenced code blocks: the fence lines (and their info string) never render.
  out = out.replace(/^[ \t]{0,3}`{3,}[^\n]*$/gm, '');
  // Code spans render their content without the ticks.
  out = stripCodeSpanTicks(out);
  // A doubled delimiter stops the body scan, even when it cannot close
  // the span. Single markers inside the body may be literal or nested.
  out = out.replace(/\*\*(?=\S)((?:[^*]|\*(?!\*))+)(?<!\s)\*\*/g, '$1');
  out = out.replace(/__(?=\S)((?:[^_]|_(?!_))+)(?<!\s)__/g, '$1');
  out = out.replace(/~~(?=\S)((?:[^~]|~(?!~))+)(?<!\s)~~/g, '$1');
  out = out.replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1');
  out = out.replace(/(?<![\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, '$1');
  // Block markers: headings, quotes, list bullets.
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');
  out = out.replace(/^[ \t]{0,3}>[ \t]?/gm, '');
  out = out.replace(/^[ \t]*[-*+][ \t]+(\[[ xX]\][ \t]+)?/gm, '');
  out = out.replace(/^[ \t]*\d+[.)][ \t]+/gm, '');
  // Horizontal rules.
  out = out.replace(/^[ \t]{0,3}([-*_][ \t]*){3,}\r?$/gm, '');
  return decodeEntities(out);
}

/** Match consecutive runs of equal width without backtracking inside a run. */
function stripCodeSpanTicks(text: string): string {
  let out = '';
  let cursor = 0;
  let opening: { start: number; length: number } | undefined;
  for (const run of text.matchAll(/`+/g)) {
    const start = run.index ?? 0;
    const length = run[0].length;
    if (opening?.length === length) {
      out += text.slice(cursor, opening.start) + text.slice(opening.start + length, start);
      cursor = start + length;
      opening = undefined;
    } else {
      opening = { start, length };
    }
  }
  return out + text.slice(cursor);
}
