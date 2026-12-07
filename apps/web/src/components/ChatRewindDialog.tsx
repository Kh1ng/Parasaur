import { useEffect, useRef, useState } from 'react';
import type { ChatRewindFileChange, ChatRewindPreview, ChatRewindResult, ChatRewindUndoPreview } from '@git-agent-harness/contracts';
import { gahApi, GahApiError } from '../api/client.js';

type Props = {
  profile: string;
  sessionId: string;
  turn: number;
  onRewound: (result: ChatRewindResult) => void;
  /** The rewind stopped part way; Undo rewind puts the files back. */
  onIncomplete: (message: string) => void;
  onClose: () => void;
};

const ACTION: Record<ChatRewindFileChange['action'], string> = {
  create: 'Restores',
  delete: 'Deletes',
  replace: 'Replaces'
};

function PathList({ items }: { items: string[] }) {
  return (
    <ul className="mt-1 max-h-40 overflow-auto rounded border border-subtle bg-raised px-2 py-1 font-mono text-xs">
      {items.map((item) => <li key={item} className="truncate">{item}</li>)}
    </ul>
  );
}

/** Confirms a rewind to the start of one user message, after saying what it
 * does: the messages it hides and, for a files rewind, each path it changes. */
export function ChatRewindDialog({ profile, sessionId, turn, onRewound, onIncomplete, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<ChatRewindPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    dialog.current?.showModal();
    return () => dialog.current?.close();
  }, []);
  useEffect(() => {
    gahApi.previewChatRewind(profile, sessionId, turn)
      .then(setPreview, (cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [profile, sessionId, turn]);

  const rewind = async (files: boolean) => {
    setBusy(true);
    setError(null);
    try {
      onRewound(await gahApi.rewindChatSession(profile, sessionId, turn, files, files ? preview?.stateToken ?? null : null));
    } catch (cause) {
      if (cause instanceof GahApiError && cause.code === 'chat_rewind_incomplete') return onIncomplete(cause.message);
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };
  const changes = preview?.fileChanges ?? [];
  const filesPossible = !!preview?.fileChanges && !!preview.stateToken && changes.length > 0 && preview.blocked.length === 0;

  return (
    <dialog ref={dialog} aria-labelledby="chat-rewind-title" onCancel={onClose}
      className="w-[min(32rem,calc(100vw-2rem))] rounded-lg border border-subtle bg-page p-0 text-primary shadow-2xl backdrop:bg-scrim/35">
      <div className="space-y-3 p-4">
        <h2 id="chat-rewind-title" className="text-base font-semibold">Rewind to this message</h2>
        {!preview && !error && <p className="text-sm text-muted">Checking what a rewind changes…</p>}
        {preview && (
          <>
            <p className="text-sm text-secondary">
              This message and the {preview.laterMessages - 1} {preview.laterMessages - 1 === 1 ? 'entry' : 'entries'} after it leave the conversation.
              The message goes back into the composer for editing. You can undo the rewind until you send the next message.
            </p>
            {preview.fileChanges === null ? (
              <p className="text-xs text-muted">Files cannot be rewound: {preview.filesUnavailable}</p>
            ) : changes.length === 0 ? (
              <p className="text-xs text-muted">The checkpointed files have not changed since this message.</p>
            ) : (
              <div>
                <p className="text-xs text-muted">
                  Rewinding files too changes {changes.length} {changes.length === 1 ? 'path' : 'paths'} back to how they were before this message, including your own edits.
                  The current files are saved first, so Undo rewind can put them back. Branch commits, the staging area and other ignored files stay as they are.
                </p>
                <PathList items={changes.map((change) => `${ACTION[change.action]} ${change.path}`)} />
                {changes.some((change) => change.action === 'delete') && (
                  <p className="mt-1 text-xs text-muted">A deleted path may be a file that existed before this message but was ignored then, so the checkpoint skipped it. Undo rewind brings it back.</p>
                )}
              </div>
            )}
            {preview.notCovered.length > 0 && (
              <div>
                <p className="text-xs text-muted">Not covered by checkpoints, so a rewind leaves them as they are (nested repositories, submodules and large files):</p>
                <PathList items={preview.notCovered} />
              </div>
            )}
            {preview.blocked.length > 0 && (
              <div>
                <p className="text-xs text-warning">Files cannot be rewound while these paths are in the way, because they cannot be saved first. Move them and open this dialog again:</p>
                <PathList items={preview.blocked} />
              </div>
            )}
          </>
        )}
        {error && <p role="alert" className="text-sm text-critical">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="btn-secondary" onClick={() => void rewind(false)} disabled={!preview || busy}>Rewind conversation</button>
          <button type="button" className="btn-primary" onClick={() => void rewind(true)} disabled={!preview || busy || !filesPossible}>Rewind conversation and files</button>
        </div>
      </div>
    </dialog>
  );
}

type UndoProps = {
  profile: string;
  sessionId: string;
  action: 'undo' | 'redo';
  onDone: () => void;
  onClose: () => void;
};

/** Confirms an undo of the last rewind, or the reversal of the last undo,
 * after listing what it does to the files. The files it replaces are saved,
 * so it can be reversed in turn. */
export function ChatUndoDialog({ profile, sessionId, action, onDone, onClose }: UndoProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<ChatRewindUndoPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    dialog.current?.showModal();
    return () => dialog.current?.close();
  }, []);
  useEffect(() => {
    gahApi.previewChatUndo(profile, sessionId, action)
      .then(setPreview, (cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [profile, sessionId, action]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await gahApi.undoChatRewind(profile, sessionId, action, preview?.stateToken ?? null);
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };
  const changes = preview?.fileChanges ?? [];
  const title = action === 'undo' ? 'Undo the rewind' : 'Redo the rewind';

  return (
    <dialog ref={dialog} aria-labelledby="chat-undo-title" onCancel={onClose}
      className="w-[min(32rem,calc(100vw-2rem))] rounded-lg border border-subtle bg-page p-0 text-primary shadow-2xl backdrop:bg-scrim/35">
      <div className="space-y-3 p-4">
        <h2 id="chat-undo-title" className="text-base font-semibold">{title}</h2>
        {!preview && !error && <p className="text-sm text-muted">Checking what this changes…</p>}
        {preview && (
          <>
            <p className="text-sm text-secondary">
              {action === 'undo' ? 'The messages the rewind hid come back.' : 'The messages are hidden again.'}
              {preview.fileChanges === null ? ' No files change.' : ' The current files are saved first, so you can reverse this too.'}
            </p>
            {preview.fileChanges !== null && (changes.length === 0
              ? <p className="text-xs text-muted">The files are already as they would be.</p>
              : (
                <div>
                  <p className="text-xs text-muted">Changes {changes.length} {changes.length === 1 ? 'path' : 'paths'}, including edits you made since:</p>
                  <PathList items={changes.map((change) => `${ACTION[change.action]} ${change.path}`)} />
                </div>
              ))}
            {preview.blocked.length > 0 && (
              <div>
                <p className="text-xs text-warning">These paths are in the way and cannot be saved first. Move them and open this dialog again:</p>
                <PathList items={preview.blocked} />
              </div>
            )}
          </>
        )}
        {error && <p role="alert" className="text-sm text-critical">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="btn-primary" onClick={() => void confirm()}
            disabled={!preview || busy || preview.blocked.length > 0 || (preview.fileChanges !== null && !preview.stateToken)}>{title}</button>
        </div>
      </div>
    </dialog>
  );
}
