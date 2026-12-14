import { useState } from 'react';
import { ArrowDown, ArrowUp, CornerDownLeft, ListOrdered, Pencil, Play, Trash2, X } from 'lucide-react';
import type { QueuedChatMessage } from '../lib/messageQueue.js';

export interface MessageQueueTrayProps {
  queue: readonly QueuedChatMessage[];
  paused: boolean;
  canSteer: boolean;
  onRemove: (id: string) => void;
  onUpdate: (id: string, text: string) => void;
  onMove: (id: string, direction: 'up' | 'down') => void;
  onSteerNow: (id: string) => void;
  onResumeQueue: () => void;
  onClearAll: () => void;
}

/**
 * Compact follow-up message queue rendered above the chat composer while a turn
 * is active (or paused after manual stop). Lets the user queue, edit, reorder,
 * steer immediately, or clear follow-up prompts.
 */
export function MessageQueueTray({
  queue,
  paused,
  canSteer,
  onRemove,
  onUpdate,
  onMove,
  onSteerNow,
  onResumeQueue,
  onClearAll
}: MessageQueueTrayProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  if (queue.length === 0) return null;

  const commitEdit = (id: string) => {
    onUpdate(id, draft);
    setEditingId(null);
    setDraft('');
  };

  return (
    <section
      aria-label="Queued messages"
      data-testid="message-queue-tray"
      className="mx-auto mt-2 w-full max-w-3xl rounded-lg border border-subtle bg-card/95 px-3 py-2 text-xs"
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-primary">
          <ListOrdered size={14} className="text-accent" aria-hidden="true" />
          <span>Queued ({queue.length})</span>
          {paused && (
            <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[11px] font-normal text-warning">
              Paused after stop
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {paused && (
            <button
              type="button"
              onClick={onResumeQueue}
              className="btn-secondary !min-h-8 gap-1 px-2 py-1 text-[11px]"
            >
              <Play size={11} aria-hidden="true" />
              Resume queue
            </button>
          )}
          <button
            type="button"
            onClick={onClearAll}
            className="text-[11px] text-muted hover:text-primary"
          >
            Clear all
          </button>
        </div>
      </div>

      <ol className="space-y-1">
        {queue.map((item, idx) => (
          <li
            key={item.id}
            className="flex items-center gap-1.5 rounded-md border border-subtle/60 bg-raised px-2 py-1.5"
          >
            <span className="w-4 shrink-0 font-mono text-[10px] text-muted">{idx + 1}.</span>
            {item.mode === 'plan' && (
              <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                Plan
              </span>
            )}
            {editingId === item.id ? (
              <form
                className="flex min-w-0 flex-1 items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  commitEdit(item.id);
                }}
              >
                <input
                  type="text"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  aria-label="Edit queued message"
                  autoFocus
                  className="min-w-0 flex-1 rounded border border-accent bg-page px-2 py-1 text-xs text-primary"
                />
                <button type="submit" className="btn-primary !min-h-7 px-2 py-0.5 text-[11px]">Save</button>
                <button type="button" onClick={() => setEditingId(null)} className="btn-secondary !min-h-7 px-1.5 py-0.5" aria-label="Cancel edit">
                  <X size={12} aria-hidden="true" />
                </button>
              </form>
            ) : (
              <span className="min-w-0 flex-1 truncate text-primary" title={item.text}>{item.text}</span>
            )}
            {editingId !== item.id && (
              <div className="flex shrink-0 items-center gap-0.5">
                {canSteer && idx === 0 && (
                  <button
                    type="button"
                    onClick={() => onSteerNow(item.id)}
                    title="Send now (steer)"
                    aria-label="Send now as steer"
                    className="rounded p-1 text-muted hover:bg-overlay/10 hover:text-accent"
                  >
                    <CornerDownLeft size={12} aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => onMove(item.id, 'up')}
                  aria-label="Move queued message up"
                  className="rounded p-1 text-muted hover:bg-overlay/10 hover:text-primary disabled:opacity-30"
                >
                  <ArrowUp size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  disabled={idx === queue.length - 1}
                  onClick={() => onMove(item.id, 'down')}
                  aria-label="Move queued message down"
                  className="rounded p-1 text-muted hover:bg-overlay/10 hover:text-primary disabled:opacity-30"
                >
                  <ArrowDown size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => { setEditingId(item.id); setDraft(item.text); }}
                  aria-label="Edit queued message"
                  className="rounded p-1 text-muted hover:bg-overlay/10 hover:text-primary"
                >
                  <Pencil size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => onRemove(item.id)}
                  aria-label="Remove queued message"
                  className="rounded p-1 text-muted hover:bg-overlay/10 hover:text-danger"
                >
                  <Trash2 size={12} aria-hidden="true" />
                </button>
              </div>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
