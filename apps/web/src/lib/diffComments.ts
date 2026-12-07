/**
 * Line-selection comments on a diff and the text block they produce when
 * attached to the next chat message. Comments ride along as plain text in
 * the existing `manager.chat.send` message field — the WebSocket schema is
 * unchanged; the agent reads the quoted file/line context from the text.
 */

/** A selected line range in one diff file. `side` says which file version
 * the quoted lines come from: 'new' (added/context lines, newLine numbers)
 * or 'old' (removed lines, oldLine numbers). */
export interface DiffLineSelection {
  path: string;
  side: 'old' | 'new';
  startLine: number;
  endLine: number;
  /** Quoted line contents with the diff marker stripped, in display order. */
  lines: string[];
}

export interface DiffComment extends DiffLineSelection {
  text: string;
}

/** "L12" for a single line, "L12-L18" for a range. */
export function formatLineRange(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
}

/** Quote prefix per line, like a markdown blockquote, so the agent can tell
 * quoted diff lines apart from the user's own prose. */
const QUOTE = '> ';
const MAX_QUOTED_LINES = 40;
const MAX_COMMENT_TEXT = 2000;

function boundedText(text: string, limit: number): string {
  // Control characters would corrupt the message framing; cap length so a
  // pasted blob cannot balloon the turn.
  const clean = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ');
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

/** The text block prepended to the next chat message when pending diff
 * comments exist. Pure text: same wire format as any other message. */
export function formatDiffCommentsForMessage(comments: DiffComment[]): string {
  if (comments.length === 0) return '';
  const blocks = comments.map((comment, index) => {
    const header = `[${index + 1}] ${comment.path} ${formatLineRange(comment.startLine, comment.endLine)} (${comment.side === 'old' ? 'old' : 'new'} side):`;
    const quoted = comment.lines.slice(0, MAX_QUOTED_LINES).map((line) => `${QUOTE}${line}`);
    if (comment.lines.length > MAX_QUOTED_LINES) quoted.push(`${QUOTE}… (${comment.lines.length - MAX_QUOTED_LINES} more lines)`);
    const text = boundedText(comment.text.trim(), MAX_COMMENT_TEXT);
    return [header, ...quoted, `Comment: ${text || '(no comment text)'}`].join('\n');
  });
  return `Diff comments (${comments.length}):\n\n${blocks.join('\n\n')}`;
}
