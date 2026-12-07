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
 *   the same text match each other.
 * - The match runs on the NFC form but every returned offset is mapped back
 *   into the ORIGINAL text, so highlights and snippets never point at the
 *   wrong characters (lowercasing can change string length, e.g. 'İ' -> 'i̇',
 *   which is why offsets must not come from a lowercased copy).
 * - Case-insensitivity comes from the RegExp 'i' flag (Unicode simple case
 *   folding), never from toLocaleLowerCase, which is locale-dependent (Turkish
 *   'I') and differs between server and browser.
 */

export interface TextMatch {
  /** UTF-16 code-unit index of the match start within the ORIGINAL text. */
  index: number;
  /** The matched text sliced from the original string (original casing). */
  text: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * NFC form of `text` plus a map from each NFC index to the original index.
 * Segments are split at combining-mark boundaries so a composed cluster maps
 * back to its original start. When the map cannot be built reliably (rare
 * cross-segment composition, e.g. Hangul jamo), the original text is matched
 * directly instead -- offsets stay valid, only canonical equivalence is lost.
 */
function nfcForm(text: string): { normalized: string; map: number[] } {
  const normalized = text.normalize('NFC');
  if (normalized === text) return { normalized, map: [] };
  const map: number[] = [];
  // One base character plus its combining marks per segment: segments that
  // do not compose map 1:1, and a composing cluster maps to its base char.
  const segment = /\P{M}\p{M}*/gu;
  let match: RegExpExecArray | null;
  while ((match = segment.exec(text)) !== null) {
    if (match[0].length === 0) {
      // The pattern can match empty at end-of-string; step past it.
      if (segment.lastIndex >= text.length) break;
      segment.lastIndex += 1;
      continue;
    }
    const originalStart = match.index;
    const segmentNfc = match[0].normalize('NFC');
    for (let i = 0; i < segmentNfc.length; i += 1) {
      map.push(segmentNfc.length === match[0].length ? originalStart + i : originalStart);
    }
  }
  map.push(text.length);
  if (map.length !== normalized.length + 1) return { normalized: text, map: [] };
  return { normalized, map };
}

/** Every case-insensitive, NFC-normalised occurrence of `query` in `text`,
 * with offsets into the original `text`. An empty or whitespace-only query
 * matches nothing. At most `maxMatches` hits are collected (pass a cap so a
 * pathological query cannot allocate millions of records). */
export function findTextMatches(text: string, query: string, maxMatches = Infinity): TextMatch[] {
  const needle = query.trim().normalize('NFC');
  if (needle === '' || text === '') return [];
  const { normalized, map } = nfcForm(text);
  const identity = map.length === 0;
  const pattern = new RegExp(escapeRegExp(needle), 'giu');
  const matches: TextMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(normalized)) !== null) {
    if (match[0].length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    const nfcStart = match.index;
    const nfcEnd = nfcStart + match[0].length;
    const start = identity ? nfcStart : map[nfcStart];
    const end = identity ? nfcEnd : map[Math.min(nfcEnd, normalized.length)];
    matches.push({ index: start, text: text.slice(start, end) });
    if (matches.length >= maxMatches) break;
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

/**
 * The searchable text of a transcript message, defined at the same boundary
 * the transcript view renders: a markdown link contributes its visible label
 * only, never its destination URL (the rendered output shows the label).
 * Tool cards contribute their always-visible title (handled by the caller via
 * `turn.tool.title`).
 */
export function searchableMessageText(text: string): string {
  return text.replace(/(!?)\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)/g, '$2');
}
