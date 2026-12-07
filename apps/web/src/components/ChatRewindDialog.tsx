import { useEffect, useRef, useState } from 'react';
import type { ChatRewindResult } from '@git-agent-harness/contracts';
import { gahApi } from '../api/client.js';

type Props = {
  profile: string;
  sessionId: string;
  turn: number;
  /** Transcript entries from this message on, which the rewind hides. */
  laterMessages: number;
  onRewound: (result: ChatRewindResult) => void;
  onClose: () => void;
};

/** Confirms a rewind of the conversation to the start of one user message,
 * after saying what it hides and that files are left as they are. */
export function ChatRewindDialog({ profile, sessionId, turn, laterMessages, onRewound, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    dialog.current?.showModal();
    return () => dialog.current?.close();
  }, []);

  const rewind = async () => {
    setBusy(true);
    setError(null);
    try {
      onRewound(await gahApi.rewindChatSession(profile, sessionId, turn));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };
  const after = laterMessages - 1;

  return (
    <dialog ref={dialog} aria-labelledby="chat-rewind-title" onCancel={onClose}
      className="w-[min(32rem,calc(100vw-2rem))] rounded-lg border border-subtle bg-page p-0 text-primary shadow-2xl backdrop:bg-scrim/35">
      <div className="space-y-3 p-4">
        <h2 id="chat-rewind-title" className="text-base font-semibold">Rewind the conversation to this message</h2>
        <p className="text-sm text-secondary">
          This message and the {after} {after === 1 ? 'entry' : 'entries'} after it leave the conversation, and the message goes back into the composer for editing.
          You can undo the rewind until you send the next message.
        </p>
        <p className="text-sm text-secondary">Files are left exactly as they are. Changes the agent made to them stay.</p>
        {error && <p role="alert" className="text-sm text-critical">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="btn-primary" onClick={() => void rewind()} disabled={busy}>Rewind conversation</button>
        </div>
      </div>
    </dialog>
  );
}
