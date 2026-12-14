import { Columns } from 'lucide-react';
import type { ChatSessionSummary } from '@git-agent-harness/contracts';

export interface CompareStripProps {
  activeSessionId: string;
  siblings: readonly ChatSessionSummary[];
  onSelect: (sessionId: string) => void;
}

/**
 * Compact switcher bar shown when the active session is part of a multi-model
 * parallel comparison group (`compareGroupId`), letting the operator jump
 * between sibling worktree runs with one click.
 */
export function CompareStrip({ activeSessionId, siblings, onSelect }: CompareStripProps) {
  if (siblings.length < 2) return null;

  return (
    <div
      role="navigation"
      aria-label="Parallel model comparison"
      data-testid="compare-strip"
      className="mx-auto flex w-full max-w-3xl shrink-0 flex-wrap items-center gap-1.5 rounded-lg border border-accent/30 bg-accent/5 px-2.5 py-1.5 text-xs"
    >
      <span className="inline-flex items-center gap-1 font-medium text-accent">
        <Columns size={13} aria-hidden="true" />
        Compare ({siblings.length})
      </span>
      <div className="flex flex-wrap items-center gap-1">
        {siblings.map((sibling) => {
          const active = sibling.id === activeSessionId;
          const label = sibling.model ? `${sibling.backend} · ${sibling.model}` : sibling.backend;
          return (
            <button
              key={sibling.id}
              type="button"
              onClick={() => onSelect(sibling.id)}
              aria-current={active ? 'page' : undefined}
              className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                active
                  ? 'border-accent bg-accent-fill text-on-fill'
                  : 'border-subtle bg-card text-secondary hover:bg-overlay/5 hover:text-primary'
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
