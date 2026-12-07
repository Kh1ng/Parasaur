/**
 * Line-selection comments on a diff and the quoted block they produce. The
 * block travels in `manager.chat.send`'s `quotedContext` field; the server
 * labels it as quoted file content inside a random boundary, appends it to
 * the user's message for the agent, and titles the session from the message
 * alone. Here every quoted line is prefixed, and one sanitizer removes all
 * line breaks and control characters from paths, quoted lines and comment
 * text.
 */

/** A selected line range in one diff file. `side` says which file version
 * the quoted lines come from: 'new' (added/context lines, newLine numbers)
 * or 'old' (removed lines, oldLine numbers). */
export interface DiffLineSelection {
  path: string;
  side: 'old' | 'new';
  /** 1-based; never 0. */
  startLine: number;
  endLine: number;
  /** Quoted line contents, each prefixed with its diff marker (' ', '+' or
   * '-'), in display order. */
  lines: string[];
}

export interface DiffComment extends DiffLineSelection {
  text: string;
}

/** "L12" for a single line, "L12-L18" for a range. Line numbers below 1 are
 * never emitted. */
export function formatLineRange(startLine: number, endLine: number): string {
  const start = Math.max(1, startLine);
  const end = Math.max(start, endLine);
  return start === end ? `L${start}` : `L${start}-L${end}`;
}

// One comment is at most about 40 × 302 + 2,000 + 330 characters, so a
// single comment always fits the block.
const MAX_QUOTED_LINES = 40;
const MAX_LINE_CHARS = 300;
const MAX_COMMENT_TEXT = 2000;
const MAX_BLOCK_CHARS = 16_000;

/** Control characters (C0, DEL, C1) and Unicode line/paragraph separators
 * become spaces, so no text can start a line of its own; length is capped. */
export function sanitizeForMessage(text: string, limit: number): string {
  const clean = text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

function formatComment(comment: DiffComment, index: number): string {
  const quoted = comment.lines.slice(0, MAX_QUOTED_LINES).map((line) => `> ${sanitizeForMessage(line, MAX_LINE_CHARS)}`);
  if (comment.lines.length > MAX_QUOTED_LINES) quoted.push(`> … (${comment.lines.length - MAX_QUOTED_LINES} more lines)`);
  const header = `[${index + 1}] ${sanitizeForMessage(comment.path, 300)} ${formatLineRange(comment.startLine, comment.endLine)} (${comment.side} side):`;
  return [header, ...quoted, `Comment: ${sanitizeForMessage(comment.text.trim(), MAX_COMMENT_TEXT) || '(no comment text)'}`].join('\n');
}

/** The labeled block for the leading comments that fit whole, and how many
 * that is. Comments after `included` were left out and must stay pending. */
export function formatDiffComments(comments: DiffComment[]): { block: string; included: number } {
  const parts: string[] = [];
  let size = 40;
  for (const comment of comments) {
    const part = formatComment(comment, parts.length);
    if (size + part.length + 2 > MAX_BLOCK_CHARS) break;
    size += part.length + 2;
    parts.push(part);
  }
  if (parts.length === 0) return { block: '', included: 0 };
  return { block: `Diff comments (${parts.length}):\n\n${parts.join('\n\n')}`, included: parts.length };
}

/** Why pending comments were left off a message: a slash command, a
 * message steered into a running turn, or a server that predates
 * `quotedContext`. */
export type WithheldReason = 'command' | 'steer' | 'server';

/** What stays pending after a send: nothing changes when the message was
 * not enqueued; otherwise the comments it did not carry stay, with a notice
 * for the user. */
export function afterSend(comments: DiffComment[], included: number, sent: boolean, withheld?: WithheldReason): { remaining: DiffComment[]; notice: string | null } {
  const remaining = sent ? comments.slice(included) : comments;
  if (!sent || remaining.length === 0) return { remaining, notice: null };
  const count = remaining.length === 1 ? '1 pending diff comment' : `${remaining.length} pending diff comments`;
  const stay = remaining.length === 1 ? 'it stays' : 'they stay';
  const notices: Record<WithheldReason, string> = {
    command: `Sent as a command without ${count}; ${stay} attached to the next regular message.`,
    steer: `Sent into the running turn without ${count}; ${stay} attached to the next message.`,
    server: `${count} ${remaining.length === 1 ? 'was' : 'were'} not sent: this server is too old to receive diff comments. ${remaining.length === 1 ? 'It stays' : 'They stay'} pending; update the server to send ${remaining.length === 1 ? 'it' : 'them'}.`
  };
  return { remaining, notice: withheld ? notices[withheld] : `${count} did not fit in this message; ${stay} attached to the next one.` };
}
