import { useEffect, useRef, useState } from 'react';
import type { ChatRewindPreview, ChatRewindResult } from '@git-agent-harness/contracts';
import { gahApi } from '../api/client.js';

type Props = {
  profile: string;
  sessionId: string;
  turn: number;
  onRewound: (result: ChatRewindResult) => void;
  onClose: () => void;
};

/** Confirms a rewind to the start of one user message, after saying what it
 * discards: the later messages and, for a files rewind, the changed paths. */
export function ChatRewindDialog({ profile, sessionId, turn, onRewound, onClose }: Props) {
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
      onRewound(await gahApi.rewindChatSession(profile, sessionId, turn, files));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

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
            ) : preview.fileChanges.length === 0 ? (
              <p className="text-xs text-muted">The files have not changed since this message.</p>
            ) : (
              <div>
                <p className="text-xs text-muted">Rewinding files too puts back {preview.fileChanges.length} {preview.fileChanges.length === 1 ? 'path' : 'paths'}, including your own edits. Ignored files and branch commits stay as they are.</p>
                <ul className="mt-1 max-h-40 overflow-auto rounded border border-subtle bg-raised px-2 py-1 font-mono text-xs">
                  {preview.fileChanges.map((line) => <li key={line} className="truncate">{line.replace('\t', '  ')}</li>)}
                </ul>
              </div>
            )}
          </>
        )}
        {error && <p role="alert" className="text-sm text-critical">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="btn-secondary" onClick={() => void rewind(false)} disabled={!preview || busy}>Rewind conversation</button>
          <button type="button" className="btn-primary" onClick={() => void rewind(true)}
            disabled={!preview || busy || !preview.fileChanges?.length}>Rewind conversation and files</button>
        </div>
      </div>
    </dialog>
  );
}
