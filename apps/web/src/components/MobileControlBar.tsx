import { AlertTriangle, FolderGit2, KanbanSquare, MessageSquare, Play, Square } from 'lucide-react';
import type { Page } from '../App.js';

export interface MobileControlBarProps {
  loopRunning: boolean | null;
  loopBusy: boolean;
  canToggleLoop: boolean;
  activeWorkers: number;
  attentionCount: number;
  onToggleLoop: () => void;
  onNavigate: (page: Page) => void;
}

/**
 * Action-first mobile control bar rendered at the top of Overview on `< lg`.
 * Surfaces 1-tap Factory Loop start/stop, pending attention count, and quick
 * jumps to Chat, Kanban, and Git Workspaces with >= 44px touch targets.
 */
export function MobileControlBar({
  loopRunning,
  loopBusy,
  canToggleLoop,
  activeWorkers,
  attentionCount,
  onToggleLoop,
  onNavigate
}: MobileControlBarProps) {
  return (
    <section
      aria-label="Mobile quick controls"
      data-testid="mobile-control-bar"
      className="card-padded space-y-3 lg:hidden"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted">Factory control</p>
          <p className="text-sm font-medium text-primary">
            {loopRunning === true ? 'Loop running' : loopRunning === false ? 'Loop stopped' : 'Checking loop…'}
            {' · '}
            <span className="text-secondary">{activeWorkers} active</span>
          </p>
        </div>
        <button
          type="button"
          onClick={onToggleLoop}
          disabled={!canToggleLoop || loopBusy}
          className={`min-h-11 shrink-0 gap-1.5 px-3 text-xs ${loopRunning ? 'btn-danger' : 'btn-primary'}`}
        >
          {loopRunning ? <Square size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
          {loopBusy ? 'Working…' : loopRunning ? 'Stop loop' : 'Start loop'}
        </button>
      </div>

      {attentionCount > 0 && (
        <button
          type="button"
          onClick={() => onNavigate('work')}
          className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-left text-xs font-medium text-warning"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle size={15} aria-hidden="true" />
            {attentionCount} item{attentionCount === 1 ? '' : 's'} need attention
          </span>
          <span className="underline">Review</span>
        </button>
      )}

      <div className="grid grid-cols-3 gap-2">
        <button
          type="button"
          onClick={() => onNavigate('chat')}
          aria-label="Open Chat"
          className="btn-secondary min-h-11 flex-col gap-0.5 !px-2 text-[11px]"
        >
          <MessageSquare size={15} aria-hidden="true" />
          <span>Chat</span>
        </button>
        <button
          type="button"
          onClick={() => onNavigate('kanban')}
          aria-label="Open Kanban board"
          className="btn-secondary min-h-11 flex-col gap-0.5 !px-2 text-[11px]"
        >
          <KanbanSquare size={15} aria-hidden="true" />
          <span>Board</span>
        </button>
        <button
          type="button"
          onClick={() => onNavigate('git')}
          aria-label="Open Git"
          className="btn-secondary min-h-11 flex-col gap-0.5 !px-2 text-[11px]"
        >
          <FolderGit2 size={15} aria-hidden="true" />
          <span>Git</span>
        </button>
      </div>
    </section>
  );
}
