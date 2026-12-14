import { useId, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Circle, ListChecks, Loader2 } from 'lucide-react';
import type { AgentTaskItem } from '@git-agent-harness/shared';

function formatElapsed(ms?: number): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${rem}s`;
}

export interface AgentTaskStripProps {
  tasks: readonly AgentTaskItem[];
  defaultExpanded?: boolean;
  className?: string;
}

/**
 * Compact collapsible agent task-list progress strip (#1403).
 *
 * - Renders nothing when `tasks` is empty.
 * - Collapsed: icon, "Tasks", active step title, `done/total` count, and one
 *   segment per step when there are 2..=10 steps (`aria-hidden` on segments).
 * - Expanded: keyboard-accessible list of steps with status icon & elapsed time.
 */
export function AgentTaskStrip({ tasks, defaultExpanded = false, className = '' }: AgentTaskStripProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const listId = useId();

  if (tasks.length === 0) return null;

  const completed = tasks.filter((item) => item.status === 'completed').length;
  const total = tasks.length;
  const active = tasks.find((item) => item.status === 'inProgress')
    ?? tasks.find((item) => item.status === 'pending')
    ?? tasks[tasks.length - 1];
  const headline = completed === total ? 'All tasks completed' : active.step;
  const showSegments = total >= 2 && total <= 10;

  return (
    <section
      aria-label="Agent tasks"
      data-testid="agent-task-strip"
      className={`rounded-lg border border-subtle bg-raised/90 text-xs ${className}`}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded((open) => !open)}
        className="flex min-h-10 w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-overlay/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <ListChecks size={14} className="shrink-0 text-accent" aria-hidden="true" />
        <span className="shrink-0 font-medium text-primary">Tasks</span>
        <span className="min-w-0 flex-1 truncate text-secondary">{headline}</span>
        {showSegments && (
          <span
            aria-hidden="true"
            data-testid="agent-task-segments"
            className="hidden items-center gap-0.5 sm:inline-flex"
          >
            {tasks.map((item, idx) => (
              <span
                key={`${idx}-${item.step}`}
                className={`h-1.5 w-3 rounded-full ${
                  item.status === 'completed'
                    ? 'bg-emerald-500'
                    : item.status === 'inProgress'
                      ? 'bg-accent'
                      : 'bg-overlay/20'
                }`}
              />
            ))}
          </span>
        )}
        <span className="shrink-0 font-mono text-[11px] text-muted" data-testid="agent-task-count">
          {completed}/{total}
        </span>
        {expanded
          ? <ChevronDown size={14} className="shrink-0 text-muted" aria-hidden="true" />
          : <ChevronRight size={14} className="shrink-0 text-muted" aria-hidden="true" />}
      </button>

      {expanded && (
        <ol
          id={listId}
          className="space-y-1 border-t border-subtle px-3 py-2"
        >
          {tasks.map((item, idx) => {
            const elapsed = formatElapsed(item.durationMs);
            return (
              <li
                key={`${idx}-${item.step}`}
                className="flex items-start gap-2 text-xs leading-snug"
              >
                {item.status === 'completed' ? (
                  <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-emerald-500" aria-label="Completed" />
                ) : item.status === 'inProgress' ? (
                  <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin text-accent" aria-label="In progress" />
                ) : (
                  <Circle size={14} className="mt-0.5 shrink-0 text-muted" aria-label="Pending" />
                )}
                <span className={`min-w-0 flex-1 ${item.status === 'completed' ? 'text-muted line-through' : 'text-primary'}`}>
                  {item.step}
                </span>
                {elapsed && (
                  <span className="shrink-0 font-mono text-[11px] text-muted">{elapsed}</span>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
