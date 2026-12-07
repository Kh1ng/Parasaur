/**
 * Rewind a chat session to the start of one of its user messages: the
 * conversation, and optionally the worktree files from the checkpoint taken
 * before that message (chatCheckpoints.ts). A rewind can be undone, and an
 * undo reversed (redo), until the next message is sent.
 *
 * Every files operation (rewind, undo, redo) runs the same way, so a failure
 * never loses work:
 * 1. Refuse while a turn runs, and hold the conversation claim throughout.
 * 2. Require the token of the preview the user confirmed.
 * 3. Retire the backend's live session before anything changes.
 * 4. Save the current files (and any path in the way) as a safety checkpoint.
 * 5. Append the log event naming that checkpoint. This is the durable
 *    recovery record, written before any file changes.
 * 6. Restore the files. On failure, revert only what the restore wrote and
 *    record the operation as cancelled; if that revert fails too, the
 *    operation stays recorded and its reversal puts the files back.
 * The log is append-only, so usage totals keep the hidden turns and turn and
 * sequence numbers keep increasing.
 */

import type { ChatRewindPreview, ChatRewindResult, ChatRewindUndoPreview, ChatSessionEvent, ChatUserMessage } from '@git-agent-harness/contracts';
import {
  CheckpointBlockedError,
  CheckpointDamagedError,
  CheckpointRestoreError,
  CheckpointStaleError,
  checkpointStoreWasReset,
  prepareRestore,
  previewRestore,
  turnCheckpoint,
  withWorktreeLock,
  type CheckpointStore
} from './chatCheckpoints.js';
import { chatKey, chatSessionStoreOptions, checkpointDir, getSession, resolveSessionCwd } from './chatSessions.js';
import { isChatSessionActive, localProfileInfo, publishChatUpdated, sessionLogOptions, tryClaimConversation } from './ManagerChatManager.js';
import { releaseManagerConversation, resolveAdapter, type ManagerAdapter } from './registry.js';
import { appendEvents, checkpointsInUse, foldSession, loadLog, nextSeqAndTurn, rewindState, visibleEvents, type SessionLogOptions } from './sessionLog.js';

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
  chat_rewind_nothing_to_redo: 409,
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
const NEEDS_PREVIEW = () => new ChatRewindError('chat_rewind_stale', 'Open the dialog to see what changes in the files, then confirm it there.');

interface Target {
  backend: string;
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
    backend: session.backend,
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

function append(profile: string, logOpts: SessionLogOptions, event: (seq: number) => ChatSessionEvent): void {
  appendEvents(profile, [event(nextSeqAndTurn(loadLog(profile, logOpts, false)).seq)], logOpts);
}

/** Restores `ref` under the worktree lock. `record` runs after the safety
 * checkpoint exists and before any file changes; `cancel` runs when the
 * restore failed and every path it wrote was put back. */
async function restoreFiles(
  store: CheckpointStore,
  ref: string,
  stateToken: string,
  keep: string[],
  record: (safetyRef: string) => void,
  cancel: () => void,
  incomplete: string
): Promise<void> {
  await withWorktreeLock(store.worktree, async () => {
    let prepared;
    try {
      prepared = await prepareRestore(store, ref, stateToken, keep);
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
      if (error instanceof CheckpointRestoreError && error.rolledBack) {
        cancel();
        const left = error.leftAsIs.length > 0
          ? ` These paths changed while it ran and were left as they are: ${error.leftAsIs.join(', ')}.`
          : '';
        throw new ChatRewindError('chat_rewind_failed', `The files could not be restored, so nothing was changed in them.${left}`);
      }
      throw new ChatRewindError('chat_rewind_incomplete', incomplete);
    }
  });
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
    const plan = await withWorktreeLock(store.worktree, async () => {
      const ref = await turnCheckpoint(store, turn);
      return ref ? previewRestore(store, ref) : null;
    });
    if (!plan) {
      return without(checkpointStoreWasReset(store)
        ? 'This session\'s earlier checkpoints were damaged and had to be discarded, so its files cannot be rewound to this message.'
        : 'No file checkpoint was recorded before this message.');
    }
    return { turn, laterMessages, fileChanges: plan.changes, filesUnavailable: null, notCovered: plan.notCovered, blocked: plan.blocked, stateToken: plan.stateToken };
  } catch (error) {
    if (error instanceof CheckpointDamagedError) return without('The checkpoint for this message is incomplete, so its files cannot be restored.');
    throw logged(error, 'The checkpoint could not be read');
  }
}

/** Rewinds a session to the start of user turn `turn`: the conversation
 * always, the worktree files too when `files` is set. A files rewind needs
 * the `stateToken` of the preview the user confirmed. */
export async function rewindChatSession(profile: string, sessionId: string, turn: number, files: boolean, stateToken: string | null): Promise<ChatRewindResult> {
  const release = tryClaimConversation(profile, sessionId);
  if (!release) throw BUSY();
  try {
    if (files && !stateToken) throw NEEDS_PREVIEW();
    const { backend, store, logOpts } = await target(profile, sessionId);
    const events = loadLog(profile, logOpts);
    const prompt = promptAt(events, turn);
    const ref = files && store ? await withWorktreeLock(store.worktree, () => turnCheckpoint(store, turn)) : null;
    if (files && !ref) throw new ChatRewindError('chat_rewind_no_checkpoint', 'The files cannot be rewound to this message: no checkpoint was recorded before it.');
    await releaseManagerConversation(chatKey(profile, sessionId)).catch((error) => { throw logged(error, 'The backend session could not be closed'); });
    const marker = (filesRef: string | null) => append(profile, logOpts, (seq) => ({ type: 'session/rewind', seq, turn: 0, fromTurn: turn, filesRef, timestamp: Date.now() }));
    if (!ref) {
      marker(null);
    } else {
      await restoreFiles(store!, ref, stateToken!, checkpointsInUse(events), marker,
        () => append(profile, logOpts, (seq) => ({ type: 'session/rewind-undone', seq, turn: 0, timestamp: Date.now() })),
        'Some files could not be rewound. The conversation was rewound and the files from before are saved: choose Undo rewind to put them back.');
    }
    publishChatUpdated(profile, sessionId, `rewind-${sessionId}`);
    return { text: prompt.text, notice: rewindNotice(backend), filesRestored: files };
  } finally {
    release();
  }
}

/** What the next undo (or, with `redo`, the reversal of the last undo)
 * would restore, or why there is none. */
function pending(events: ChatSessionEvent[], action: 'undo' | 'redo'): { ref: string | null; fromTurn: number } {
  const state = rewindState(events);
  if (action === 'undo') {
    if (!state.undo) throw new ChatRewindError('chat_rewind_nothing_to_undo', 'There is no rewind to undo. A message was sent after it.');
    return { ref: state.undo.filesRef, fromTurn: state.undo.fromTurn };
  }
  if (!state.redo) throw new ChatRewindError('chat_rewind_nothing_to_redo', 'There is no undo to reverse. A message was sent after it.');
  return { ref: state.redo.rewind.filesRef === null ? null : state.redo.undone.filesRef ?? null, fromTurn: state.redo.rewind.fromTurn };
}

/** Says what undoing the last rewind, or reversing the last undo, does to
 * the files. Does not claim the conversation. */
export async function previewChatUndo(profile: string, sessionId: string, action: 'undo' | 'redo'): Promise<ChatRewindUndoPreview> {
  if (isChatSessionActive(profile, sessionId)) throw BUSY();
  const { store, logOpts } = await target(profile, sessionId);
  const { ref } = pending(loadLog(profile, logOpts, false), action);
  if (!ref) return { action, fileChanges: null, notCovered: [], blocked: [], stateToken: null };
  if (!store) throw new ChatRewindError('chat_rewind_unavailable', 'The conversation worktree is not available, so its files cannot be restored.');
  try {
    const plan = await withWorktreeLock(store.worktree, () => previewRestore(store, ref));
    return { action, fileChanges: plan.changes, notCovered: plan.notCovered, blocked: plan.blocked, stateToken: plan.stateToken };
  } catch (error) {
    if (error instanceof CheckpointDamagedError) throw new ChatRewindError('chat_rewind_damaged', 'A checkpoint is incomplete, so the files cannot be restored.');
    throw logged(error, 'The checkpoint could not be read');
  }
}

/** Undoes the last rewind (`undo`) or reverses the last undo (`redo`). When
 * files change, `stateToken` must come from the matching preview. The files
 * it replaces are saved, so the operation can itself be reversed. */
export async function undoChatRewind(profile: string, sessionId: string, action: 'undo' | 'redo', stateToken: string | null): Promise<{ filesRestored: boolean }> {
  const release = tryClaimConversation(profile, sessionId);
  if (!release) throw BUSY();
  try {
    const { store, logOpts } = await target(profile, sessionId);
    const events = loadLog(profile, logOpts);
    const { ref, fromTurn } = pending(events, action);
    if (ref && !stateToken) throw NEEDS_PREVIEW();
    await releaseManagerConversation(chatKey(profile, sessionId)).catch((error) => { throw logged(error, 'The backend session could not be closed'); });
    const state = rewindState(events);
    // Undo cancels the rewind; redo records it again. When a restore is
    // cancelled, the opposite event puts the log back where it was.
    const undone = (filesRef: string | null) => append(profile, logOpts, (seq) => ({ type: 'session/rewind-undone', seq, turn: 0, filesRef, timestamp: Date.now() }));
    const rewound = (filesRef: string | null) => append(profile, logOpts, (seq) => ({ type: 'session/rewind', seq, turn: 0, fromTurn, filesRef, timestamp: Date.now() }));
    const forward = action === 'undo' ? undone : rewound;
    const back = action === 'undo'
      ? () => rewound(state.undo!.filesRef)
      : () => undone(state.redo!.undone.filesRef ?? null);
    if (!ref) {
      forward(null);
    } else {
      if (!store) throw new ChatRewindError('chat_rewind_unavailable', 'The conversation worktree is not available, so its files cannot be restored.');
      await restoreFiles(store, ref, stateToken!, checkpointsInUse(events), forward, back,
        `Some files could not be restored. The files from before are saved and the ${action} is recorded: choose ${action === 'undo' ? 'Redo' : 'Undo'} to put them back.`);
    }
    publishChatUpdated(profile, sessionId, `rewind-${action}-${sessionId}`);
    return { filesRestored: ref !== null };
  } finally {
    release();
  }
}
