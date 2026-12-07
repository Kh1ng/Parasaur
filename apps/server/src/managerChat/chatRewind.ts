/**
 * Rewind a chat session's conversation to the start of one of its user
 * messages, and undo that until the next message is sent. Files in the
 * worktree are never touched: a rewind only changes what the transcript and
 * the backend see.
 *
 * The log is append-only. A rewind appends `session/rewind`, which hides
 * every earlier event of the target turn and later; an undo appends
 * `session/rewind-undone`. Usage totals keep the hidden turns, and turn and
 * sequence numbers keep increasing. Each operation writes exactly one log
 * event, so a failed write leaves the transcript as it was and can simply be
 * retried.
 */

import type { ChatRewindResult, ChatSessionEvent, ChatUserMessage } from '@git-agent-harness/contracts';
import { chatKey, chatSessionStoreOptions, getSession } from './chatSessions.js';
import { publishChatUpdated, sessionLogOptions, tryClaimConversation } from './ManagerChatManager.js';
import { releaseManagerConversation, resolveAdapter, type ManagerAdapter } from './registry.js';
import { appendEvents, loadLog, nextSeqAndTurn, undoableRewind, visibleEvents, type SessionLogOptions } from './sessionLog.js';

const STATUS = {
  chat_rewind_busy: 409,
  chat_rewind_not_found: 404,
  chat_rewind_unavailable: 409,
  chat_rewind_seed: 409,
  chat_rewind_nothing_to_undo: 409,
  chat_rewind_failed: 500
} as const;
export type ChatRewindCode = keyof typeof STATUS;

/** A rewind refusal or failure with a stable code. Messages are written for
 * the user and never carry internal details or absolute paths. */
export class ChatRewindError extends Error {
  constructor(readonly code: ChatRewindCode, message: string) {
    super(message);
  }

  get status(): number {
    return STATUS[this.code];
  }
}

function target(profile: string, sessionId: string): { backend: string; logOpts: SessionLogOptions } {
  const session = getSession(profile, sessionId, chatSessionStoreOptions);
  if (!session) throw new ChatRewindError('chat_rewind_not_found', 'This conversation does not exist.');
  if (session.archivedAt !== null) throw new ChatRewindError('chat_rewind_unavailable', 'Restore this conversation before rewinding it.');
  if (session.remoteWorkspace) throw new ChatRewindError('chat_rewind_unavailable', 'Rewind is not available for conversations served by another node.');
  return { backend: session.backend, logOpts: sessionLogOptions(sessionId) };
}

/** A seed written before the seed flag (PR, issue and planning chats): turn
 * 1 is exactly a start, the prompt and a complete end, written at once. */
function legacySeed(events: ChatSessionEvent[]): boolean {
  const first = events.filter((event) => event.turn === 1);
  return first.length === 3 && first[0].type === 'turn/start' && first[1].type === 'user/message'
    && first[2].type === 'turn/end' && first[2].reason.kind === 'complete'
    && first.every((event) => event.timestamp === first[0].timestamp);
}

function promptAt(events: ChatSessionEvent[], turn: number): ChatUserMessage {
  const prompt = visibleEvents(events).find((event): event is ChatUserMessage =>
    event.type === 'user/message' && event.source === 'prompt' && event.turn === turn);
  if (!prompt) throw new ChatRewindError('chat_rewind_not_found', 'That message is not in this conversation.');
  if (prompt.seed || (turn === 1 && legacySeed(events))) {
    throw new ChatRewindError('chat_rewind_seed', 'The opening message of this chat holds its context, so the chat cannot be rewound to it.');
  }
  return prompt;
}

function rewindNotice(backend: string): string {
  let adapter: ManagerAdapter | null = null;
  try { adapter = resolveAdapter(backend); } catch { /* unknown backend: generic text */ }
  const name = adapter?.displayName ?? backend;
  // An adapter that holds a live session can release it; the others replay
  // the transcript into a fresh process on every turn.
  const context = adapter?.releaseConversation
    ? `${name} cannot resume from an earlier point, so its session was closed. Your next message starts a new ${name} session seeded with the conversation up to here.`
    : `${name} rebuilds its context from the transcript on every turn, so its next turn sees only the conversation up to here.`;
  return `${context} Files were left exactly as they are. Project memory already captured from the removed messages is kept.`;
}

/** Runs one rewind operation under the conversation claim: closes the
 * backend's live session, then appends the single log event. */
async function withClaim<T>(profile: string, sessionId: string, run: (logOpts: SessionLogOptions, backend: string) => Promise<T>): Promise<T> {
  const release = tryClaimConversation(profile, sessionId);
  if (!release) throw new ChatRewindError('chat_rewind_busy', 'Stop the running turn before rewinding.');
  try {
    const { backend, logOpts } = target(profile, sessionId);
    return await run(logOpts, backend);
  } finally {
    release();
  }
}

async function appendOne(profile: string, sessionId: string, logOpts: SessionLogOptions, event: (seq: number) => ChatSessionEvent): Promise<void> {
  // A closed session costs only a transcript replay on the next turn, so it
  // goes first; the log event is the one change the operation makes.
  await releaseManagerConversation(chatKey(profile, sessionId)).catch((error) => {
    console.error('[chatRewind] backend session could not be closed:', error);
    throw new ChatRewindError('chat_rewind_failed', 'The backend session could not be closed. Nothing was changed; try again.');
  });
  try {
    appendEvents(profile, [event(nextSeqAndTurn(loadLog(profile, logOpts, false)).seq)], logOpts);
  } catch (error) {
    console.error('[chatRewind] log write failed:', error);
    throw new ChatRewindError('chat_rewind_failed', 'The conversation could not be saved. Nothing was changed; try again.');
  }
}

/** Rewinds the conversation to the start of user turn `turn` and returns that
 * message's text for the composer. Refused while a turn runs. */
export function rewindChatSession(profile: string, sessionId: string, turn: number): Promise<ChatRewindResult> {
  return withClaim(profile, sessionId, async (logOpts, backend) => {
    const prompt = promptAt(loadLog(profile, logOpts), turn);
    await appendOne(profile, sessionId, logOpts, (seq) => ({ type: 'session/rewind', seq, turn: 0, fromTurn: turn, timestamp: Date.now() }));
    publishChatUpdated(profile, sessionId, `rewind-${sessionId}`);
    return { text: prompt.text, notice: rewindNotice(backend) };
  });
}

/** Undoes the last rewind, as long as no message was sent after it. */
export function undoChatRewind(profile: string, sessionId: string): Promise<{ undone: true }> {
  return withClaim(profile, sessionId, async (logOpts) => {
    if (!undoableRewind(loadLog(profile, logOpts))) throw new ChatRewindError('chat_rewind_nothing_to_undo', 'There is no rewind to undo. A message was sent after it.');
    await appendOne(profile, sessionId, logOpts, (seq) => ({ type: 'session/rewind-undone', seq, turn: 0, timestamp: Date.now() }));
    publishChatUpdated(profile, sessionId, `rewind-undo-${sessionId}`);
    return { undone: true };
  });
}
