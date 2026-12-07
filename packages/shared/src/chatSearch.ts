/**
 * Plain case-insensitive substring matching over chat message text, shared by
 * the server's chat-search endpoint and the web UI's snippet/highlight
 * rendering. This is the deliberate ceiling of chat search: no index and no
 * search library -- a substring scan is exact, dependency-free, and fast
 * enough at the capped query/result sizes the server enforces
 * (apps/server/src/managerChat/chatSearch.ts).
 */

export interface TextMatch {
  /** UTF-16 code-unit index of the match start within the searched text. */
  index: number;
  /** The matched text in its original casing. */
  text: string;
}

/** Every case-insensitive occurrence of `query` in `text`. An empty or
 * whitespace-only query matches nothing. */
export function findTextMatches(text: string, query: string): TextMatch[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === '' || text === '') return [];
  const haystack = text.toLocaleLowerCase();
  const matches: TextMatch[] = [];
  let from = 0;
  for (;;) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) return matches;
    matches.push({ index, text: text.slice(index, index + needle.length) });
    from = index + needle.length;
  }
}

/** A short window of `text` centered on the match at `index`, with ellipses
 * where the window trims the message. Used for search-result snippets. */
export function snippetAround(text: string, index: number, matchLength: number, radius = 60): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + matchLength + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

export interface HighlightPart {
  text: string;
  /** True when this part is one of the query's matches and should render highlighted. */
  match: boolean;
}

/** Split `text` into plain and matched parts so a renderer can highlight every
 * occurrence of `query` (e.g. with <mark>) without regex-escaping the query. */
export function highlightParts(text: string, query: string): HighlightPart[] {
  const matches = findTextMatches(text, query);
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
