import { useRef } from 'react';
import { Paperclip } from 'lucide-react';

/**
 * The composer's attach control. `unsupported` (the backend has no
 * attachment channel) keeps the button clickable so a click explains why
 * instead of doing nothing: it reports the attempt and opens no picker.
 */
export function ChatAttachButton({ disabled, title, unsupported, onFiles, onUnsupported }: {
  disabled: boolean;
  title: string;
  unsupported: boolean;
  onFiles: (files: File[]) => void;
  onUnsupported: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        data-testid="chat-attach-input"
        onChange={(e) => {
          onFiles(Array.from(e.target.files ?? []));
          e.target.value = '';
        }}
      />
      <button
        type="button"
        onClick={() => (unsupported ? onUnsupported() : input.current?.click())}
        disabled={disabled}
        className={`btn-secondary !px-2.5 max-sm:!min-h-11 max-sm:!min-w-11 disabled:opacity-40 ${unsupported ? 'opacity-40' : ''}`}
        aria-label="Attach files"
        title={title}
      >
        <Paperclip size={14} aria-hidden="true" />
      </button>
    </>
  );
}
