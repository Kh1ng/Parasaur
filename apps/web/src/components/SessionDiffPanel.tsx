import { useEffect, useRef, useState } from 'react';
import { FileDiff, RefreshCw, X } from 'lucide-react';
import type { GitDiffResult } from '@git-agent-harness/contracts';
import { gahApi } from '../api/client.js';
import { DiffViewSafe } from './DiffView.js';
import { formatLineRange, type DiffComment, type DiffLineSelection } from '../lib/diffComments.js';

interface SessionDiffPanelProps {
  profile: string;
  /** Chat session whose worktree is shown; null diffs the profile checkout. */
  sessionId: string | null;
  nodeId?: string;
  /** A confirmed line comment: selection plus the typed text. */
  onAddComment: (comment: DiffComment) => void;
  onClose: () => void;
}

/** Diff of a chat session's own worktree (uncommitted changes, or the branch
 * against its base). Line selections become pending review comments via
 * onAddComment; the chat page attaches them to the next outgoing message.
 * The parent keys this component by checkout identity so a project, node or
 * session switch never leaves the previous patch selectable. */
export function SessionDiffPanel({ profile, sessionId, nodeId, onAddComment, onClose }: SessionDiffPanelProps) {
  const [mode, setMode] = useState<'worktree' | 'base'>('worktree');
  const [whitespace, setWhitespace] = useState(false);
  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<DiffLineSelection | null>(null);
  const [commentText, setCommentText] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const requestRef = useRef(0);

  // Identity of the checkout this panel currently shows; a change clears the
  // prior patch immediately so its rows never stay selectable while loading.
  const identity = `${profile}|${sessionId ?? ''}|${nodeId ?? ''}|${mode}`;
  const identityRef = useRef(identity);
  useEffect(() => {
    const mine = ++requestRef.current;
    if (identityRef.current !== identity) {
      identityRef.current = identity;
      setDiff(null);
      setSelection(null);
      setError(null);
    }
    setLoading(true);
    gahApi
      .getGitDiff(profile, { sessionId: sessionId ?? undefined, nodeId, mode, whitespace })
      .then((result) => {
        if (mine !== requestRef.current) return;
        setDiff(result);
        setSelection(null);
      })
      .catch((cause) => {
        if (mine === requestRef.current) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (mine === requestRef.current) setLoading(false);
      });
  }, [profile, sessionId, nodeId, mode, whitespace, refreshKey]);

  const submitComment = () => {
    if (!selection || !commentText.trim()) return;
    onAddComment({ ...selection, text: commentText.trim() });
    setSelection(null);
    setCommentText('');
  };

  return (
    <div className="flex max-h-[55dvh] flex-col">
      <header className="flex items-center gap-2 border-b border-subtle px-3 py-2">
        <FileDiff size={14} className="shrink-0 text-muted" />
        <span className="text-xs font-semibold text-primary">Diff</span>
        <div className="flex overflow-hidden rounded-md border border-subtle text-[11px]">
          {([['worktree', 'Uncommitted'], ['base', diff?.base ? `vs ${diff.base}` : 'vs base']] as const).map(([value, label]) => (
            <button key={value} type="button" onClick={() => setMode(value)}
              className={`px-2 py-1 ${mode === value ? 'bg-accent-fill text-on-fill' : 'text-secondary hover:bg-overlay/5'}`}>
              {label}
            </button>
          ))}
        </div>
        {diff && <span className="truncate font-mono text-[11px] text-muted">{diff.branch ?? 'detached HEAD'}</span>}
        <button type="button" className="ml-auto text-muted hover:text-primary" aria-label="Refresh diff" onClick={() => setRefreshKey((key) => key + 1)} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
        </button>
        <button type="button" className="text-muted hover:text-primary" aria-label="Close diff panel" onClick={onClose}>
          <X size={14} />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {loading && !diff && <p className="text-xs text-muted">Loading diff…</p>}
        {error && (
          <p role="alert" className="text-xs text-critical">
            {error}{' '}
            <button type="button" className="underline" onClick={() => setRefreshKey((key) => key + 1)}>Retry</button>
          </p>
        )}
        {diff?.readOnly && <p className="mb-2 text-xs text-warning">This session is read-only; showing its recorded branch only.</p>}
        {diff?.truncated && (
          <p role="status" className="mb-2 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs text-warning">
            The diff exceeded the server's size or file budget and was cut short.
          </p>
        )}
        {!!diff?.hiddenFiles?.length && (
          <p role="status" className="mb-2 rounded-md border border-subtle bg-raised px-2 py-1 text-xs text-muted">
            Withheld (a sensitive path, or a copy or move of one): {diff.hiddenFiles.join(', ')}
          </p>
        )}
        {diff && (
          <DiffViewSafe
            patch={diff.patch}
            emptyMessage={mode === 'worktree' ? 'No uncommitted changes.' : 'No committed changes against the base.'}
            onSelectLines={setSelection}
            hideWhitespace={whitespace}
            onToggleWhitespace={setWhitespace}
          />
        )}
        {selection && (
          <form className="mt-2 space-y-1.5 rounded-md border border-subtle bg-raised p-2" onSubmit={(event) => { event.preventDefault(); submitComment(); }}>
            <p className="text-[11px] text-muted">
              Comment on <span className="font-mono text-primary">{selection.path} {formatLineRange(selection.startLine, selection.endLine)}</span> ({selection.side} side)
            </p>
            <textarea
              aria-label="Comment text"
              rows={2}
              value={commentText}
              onChange={(event) => setCommentText(event.target.value)}
              placeholder="What should change here?"
              className="block w-full resize-y rounded-md border border-subtle bg-card px-2 py-1 text-xs text-primary focus:border-accent focus:outline-none"
            />
            <div className="flex justify-end gap-1.5">
              <button type="button" className="btn-secondary !px-2 !py-1 text-[11px]" onClick={() => { setSelection(null); setCommentText(''); }}>Cancel</button>
              <button type="submit" className="btn-primary !px-2 !py-1 text-[11px]" disabled={!commentText.trim()}>Attach to next message</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
