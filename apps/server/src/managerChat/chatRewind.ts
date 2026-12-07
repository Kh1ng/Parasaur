/**
 * Rewind a chat session to the start of one of its user messages: the
 * conversation, and optionally the worktree files from the checkpoint taken
 * before that message (chatCheckpoints.ts).
 *
 * Order of a files rewind, so a failure never loses work:
 * 1. Refuse while a turn runs, and hold the conversation claim throughout.
 * 2. Retire the backend's live session before anything changes.
 * 3. Save the current files (and any path in the way) as a safety checkpoint.
 * 4. Append the `session/rewind` event naming that checkpoint. This is the
 *    durable recovery record, written before any file changes.
 * 5. Restore the files. On failure roll them back and cancel the rewind; if
 *    the rollback fails too, the rewind stays and Undo restores the files.
 * The log is append-only, so usage totals keep the hidden turns and turn and
 * sequence numbers keep increasing.
 */

import type { ChatRewindPreview, ChatRewindResult, ChatSessionEvent, ChatSessionSummary, ChatUserMessage } from '@git-agent-harness/contracts';
import {
  CheckpointBlockedError,
  CheckpointDamagedError,
  CheckpointRestoreError,
  CheckpointStaleError,
  prepareRestore,
  previewRestore,
  turnCheckpoint,
  withWorktreeLock,
  type CheckpointStore
} from './chatCheckpoints.js';
import { chatKey, chatSessionStoreOptions, checkpointDir, getSession, resolveSessionCwd } from './chatSessions.js';
import { isChatSessionActive, localProfileInfo, publishChatUpdated, sessionLogOptions, tryClaimConversation } from './ManagerChatManager.js';
import { releaseManagerConversation, resolveAdapter, type ManagerAdapter } from './registry.js';
import { appendEvents, foldSession, loadLog, nextSeqAndTurn, undoableRewind, visibleEvents, type SessionLogOptions } from './sessionLog.js';

const STATUS = {
  chat_rewind_busy: 409,
  chat_rewind_not_found: 404,
  chat_rewind_unavailable: 409,
  chat_rewind_seed: 409,
  chat_rewind_no_checkpoint: 409,
  chat_rewind_blocked: 409,
  chat_rewind_stale: 409,
  chat_rewind_damaged: 409,
  chat_rewind_nothing_to_undo: 409,
  chat_rewind_failed: 500,
  chat_rewind_incomplete: 500
} as const;
export type ChatRewindCode = keyof typeof STATUS;

/** A rewind refusal or failure with a stable code. Messages are written for
 * the user and never carry git output or absolute paths. */
export class ChatRewindError extends Error {
  constructor(readonly code: ChatRewindCode, message: string) {
    super(message);
  }

  get status(): number {
    return STATUS[this.code];
  }
}

const BUSY = () => new ChatRewindError('chat_rewind_busy', 'Stop the running turn before rewinding.');

interface Target {
  session: ChatSessionSummary;
  store: CheckpointStore | null;
  logOpts: SessionLogOptions;
}

async function target(profile: string, sessionId: string): Promise<Target> {
  const session = getSession(profile, sessionId, chatSessionStoreOptions);
  if (!session) throw new ChatRewindError('chat_rewind_not_found', 'This conversation does not exist.');
  if (session.archivedAt !== null) throw new ChatRewindError('chat_rewind_unavailable', 'Restore this conversation before rewinding it.');
  if (session.remoteWorkspace) throw new ChatRewindError('chat_rewind_unavailable', 'Rewind is not available for conversations served by another node.');
  let worktree: string | null = null;
  if (session.worktreePath) {
    const profileInfo = await localProfileInfo(profile);
    if (profileInfo) worktree = (await resolveSessionCwd(profile, sessionId, profileInfo, chatSessionStoreOptions))?.session.worktreePath ?? null;
  }
  return {
    session,
    store: worktree ? { dir: checkpointDir(profile, sessionId, chatSessionStoreOptions), worktree } : null,
    logOpts: sessionLogOptions(sessionId)
  };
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
  return `${context} Project memory already captured from the removed messages is kept.`;
}

function logged(error: unknown, what: string): ChatRewindError {
  if (error instanceof ChatRewindError) return error;
  console.error(`[chatRewind] ${what}:`, error);
  return new ChatRewindError('chat_rewind_failed', `${what}. Nothing was changed.`);
}

/** Says what rewinding to the start of user turn `turn` would do. Does not
 * claim the conversation, so messages are not refused meanwhile. */
export async function previewChatRewind(profile: string, sessionId: string, turn: number): Promise<ChatRewindPreview> {
  if (isChatSessionActive(profile, sessionId)) throw BUSY();
  const { store, logOpts } = await target(profile, sessionId);
  promptAt(loadLog(profile, logOpts, false), turn);
  const turns = foldSession(profile, logOpts, false).turns;
  const laterMessages = turns.length - turns.findIndex((entry) => entry.role === 'user' && entry.turn === turn);
  const without = (filesUnavailable: string): ChatRewindPreview =>
    ({ turn, laterMessages, fileChanges: null, filesUnavailable, notCovered: [], blocked: [], stateToken: null });
  if (!store) return without('This conversation works in the project checkout, not its own worktree, so its files have no checkpoints.');
  try {
    return await withWorktreeLock(store.worktree, async () => {
      const ref = await turnCheckpoint(store, turn);
      if (!ref) return without('No file checkpoint was recorded before this message.');
      const plan = await previewRestore(store, ref);
      return { turn, laterMessages, fileChanges: plan.changes, filesUnavailable: null, notCovered: plan.notCovered, blocked: plan.blocked, stateToken: plan.stateToken };
    });
  } catch (error) {
    if (error instanceof CheckpointDamagedError) return without('The checkpoint for this message is incomplete, so its files cannot be restored.');
    throw logged(error, 'The checkpoint could not be read');
  }
}

function append(profile: string, logOpts: SessionLogOptions, event: (seq: number) => ChatSessionEvent): void {
  appendEvents(profile, [event(nextSeqAndTurn(loadLog(profile, logOpts, false)).seq)], logOpts);
}

/** Restores `ref` under the worktree lock. `record` runs after the safety
 * checkpoint exists and before any file changes. */
async function restoreFiles(store: CheckpointStore, ref: string, expectedState: string | null, record: (safetyRef: string) => void, incomplete: string): Promise<void> {
  await withWorktreeLock(store.worktree, async () => {
    let prepared;
    try {
      prepared = await prepareRestore(store, ref, expectedState);
    } catch (error) {
      if (error instanceof CheckpointDamagedError) throw new ChatRewindError('chat_rewind_damaged', 'A checkpoint is incomplete, so the files cannot be restored. Nothing was changed.');
      if (error instanceof CheckpointStaleError) throw new ChatRewindError('chat_rewind_stale', 'The files changed after you opened this dialog. Open it again to see the current changes.');
      if (error instanceof CheckpointBlockedError) {
        throw new ChatRewindError('chat_rewind_blocked', `These paths are in the way and cannot be saved first, so nothing was changed: ${error.paths.join(', ')}`);
      }
      throw logged(error, 'The current files could not be saved');
    }
    record(prepared.safetyRef);
    try {
      await prepared.apply();
    } catch (error) {
      console.error('[chatRewind] restore failed:', error);
      if (error instanceof CheckpointRestoreError && error.rolledBack) throw new ChatRewindError('chat_rewind_failed', 'The files could not be rewound, so nothing was changed.');
      throw new ChatRewindError('chat_rewind_incomplete', incomplete);
    }
  });
}

/** Rewinds a session to the start of user turn `turn`: the conversation
 * always, the worktree files too when `files` is set. A files rewind is
 * refused when the files changed after the preview that gave `stateToken`. */
export async function rewindChatSession(profile: string, sessionId: string, turn: number, files: boolean, stateToken: string | null): Promise<ChatRewindResult> {
  const release = tryClaimConversation(profile, sessionId);
  if (!release) throw BUSY();
  try {
    if (files && !stateToken) throw new ChatRewindError('chat_rewind_stale', 'Open the rewind dialog to see what a files rewind changes, then confirm it there.');
    const { session, store, logOpts } = await target(profile, sessionId);
    const prompt = promptAt(loadLog(profile, logOpts), turn);
    const ref = files && store ? await turnCheckpoint(store, turn) : null;
    if (files && !ref) throw new ChatRewindError('chat_rewind_no_checkpoint', 'The files cannot be rewound to this message: no checkpoint was recorded before it.');
    await releaseManagerConversation(chatKey(profile, sessionId)).catch((error) => { throw logged(error, 'The backend session could not be closed'); });
    let recorded = false;
    const marker = (filesRef: string | null) => {
      append(profile, logOpts, (seq) => ({ type: 'session/rewind', seq, turn: 0, fromTurn: turn, filesRef, timestamp: Date.now() }));
      recorded = true;
    };
    if (!ref) {
      marker(null);
    } else {
      try {
        await restoreFiles(store!, ref, stateToken, marker,
          'Some files could not be rewound. The conversation was rewound and the files from before are saved: choose Undo rewind to put them back.');
      } catch (error) {
        // Rolled back: the files are as they were, so cancel the rewind.
        if (recorded && error instanceof ChatRewindError && error.code === 'chat_rewind_failed') {
          append(profile, logOpts, (seq) => ({ type: 'session/rewind-undone', seq, turn: 0, timestamp: Date.now() }));
        }
        throw error;
      }
    }
    publishChatUpdated(profile, sessionId, `rewind-${sessionId}`);
    return { text: prompt.text, notice: rewindNotice(session.backend), filesRestored: files };
  } finally {
    release();
  }
}

/** Undoes the last rewind, the hidden messages and the files it replaced,
 * as long as no message was sent after it. */
export async function undoChatRewind(profile: string, sessionId: string): Promise<{ filesRestored: boolean }> {
  const release = tryClaimConversation(profile, sessionId);
  if (!release) throw BUSY();
  try {
    const { store, logOpts } = await target(profile, sessionId);
    const rewind = undoableRewind(loadLog(profile, logOpts));
    if (!rewind) throw new ChatRewindError('chat_rewind_nothing_to_undo', 'There is no rewind to undo. A message was sent after it.');
    await releaseManagerConversation(chatKey(profile, sessionId)).catch((error) => { throw logged(error, 'The backend session could not be closed'); });
    const undone = () => append(profile, logOpts, (seq) => ({ type: 'session/rewind-undone', seq, turn: 0, timestamp: Date.now() }));
    if (!rewind.filesRef) {
      undone();
    } else {
      if (!store) throw new ChatRewindError('chat_rewind_unavailable', 'The conversation worktree is not available, so its files cannot be put back.');
      // The undo is recorded before any file changes; if the files then
      // cannot be put back, the rewind is recorded again so the transcript
      // matches the files and Undo can be retried.
      let recorded = false;
      try {
        await restoreFiles(store, rewind.filesRef, null, () => { undone(); recorded = true; },
          'Some files could not be put back. The files from before this undo are saved, and the rewind is still in place: choose Undo rewind again to retry.');
      } catch (error) {
        if (recorded) {
          try {
            append(profile, logOpts, (seq) => ({ type: 'session/rewind', seq, turn: 0, fromTurn: rewind.fromTurn, filesRef: rewind.filesRef, timestamp: Date.now() }));
          } catch (logError) {
            console.error('[chatRewind] could not record the rewind again after a failed undo:', logError);
          }
        }
        throw error;
      }
    }
    publishChatUpdated(profile, sessionId, `rewind-undo-${sessionId}`);
    return { filesRestored: rewind.filesRef !== null };
  } finally {
    release();
  }
}
