import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Clock, ExternalLink, RefreshCw, Send, XCircle } from 'lucide-react';
import type { ChatPrCheckItem, ChatPrChecksSummary } from '@git-agent-harness/contracts';
import { ExternalAnchor } from './ExternalAnchor.js';

export interface PrChecksBadgeProps {
  summary: ChatPrChecksSummary | null;
  loading?: boolean;
  onRefresh: () => void;
  onSendFailure: (check: ChatPrCheckItem, prNumber: number | null) => void;
}

/**
 * Compact live PR CI checks pill + popover for the chat header (T3 Code parity).
 * Renders only when an open PR is detected for the active branch/session.
 */
export function PrChecksBadge({ summary, loading = false, onRefresh, onSendFailure }: PrChecksBadgeProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!summary || summary.prNumber === null) return null;

  const total = summary.passed + summary.failed + summary.pending;
  const tone = summary.failed > 0
    ? 'border-critical/40 bg-critical/10 text-critical'
    : summary.pending > 0
      ? 'border-warning/40 bg-warning/10 text-warning'
      : 'border-good/40 bg-good/10 text-good';

  const label = summary.failed > 0
    ? `PR #${summary.prNumber} · ${summary.failed} failed`
    : summary.pending > 0
      ? `PR #${summary.prNumber} · ${summary.pending} pending`
      : total > 0
        ? `PR #${summary.prNumber} · ${summary.passed}/${total} passed`
        : `PR #${summary.prNumber}`;

  return (
    <div ref={rootRef} className="relative inline-flex shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="pr-checks-badge"
        className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition-colors hover:brightness-110 ${tone}`}
      >
        {summary.failed > 0 ? (
          <XCircle size={12} aria-hidden="true" />
        ) : summary.pending > 0 ? (
          <Clock size={12} aria-hidden="true" />
        ) : (
          <CheckCircle2 size={12} aria-hidden="true" />
        )}
        <span>{label}</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={`PR #${summary.prNumber} checks`}
          data-testid="pr-checks-popover"
          className="absolute right-0 top-full z-30 mt-1.5 w-80 max-w-[90vw] rounded-xl border border-subtle bg-card p-3 shadow-xl"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold text-primary">
                PR #{summary.prNumber}{summary.prTitle ? ` · ${summary.prTitle}` : ''}
              </p>
              <p className="text-[11px] text-muted">
                {summary.passed} passed · {summary.failed} failed · {summary.pending} pending
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                aria-label="Refresh PR checks"
                className="rounded p-1 text-muted hover:bg-overlay/10 hover:text-primary disabled:opacity-40"
              >
                <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
              </button>
              {summary.prUrl && (
                <ExternalAnchor
                  href={summary.prUrl}
                  aria-label={`Open PR #${summary.prNumber}`}
                  className="rounded p-1 text-muted hover:bg-overlay/10 hover:text-primary"
                >
                  <ExternalLink size={13} aria-hidden="true" />
                </ExternalAnchor>
              )}
            </div>
          </div>

          {summary.checks.length === 0 ? (
            <p className="py-2 text-xs text-muted">No status checks reported yet.</p>
          ) : (
            <ul className="max-h-60 divide-y divide-subtle/60 overflow-y-auto">
              {summary.checks.map((check) => (
                <li key={`${check.workflow ?? ''}:${check.name}`} className="flex items-center gap-2 py-1.5 text-xs">
                  {check.status === 'pass' ? (
                    <CheckCircle2 size={13} className="shrink-0 text-good" aria-hidden="true" />
                  ) : check.status === 'fail' ? (
                    <XCircle size={13} className="shrink-0 text-critical" aria-hidden="true" />
                  ) : (
                    <Clock size={13} className="shrink-0 text-warning" aria-hidden="true" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-primary" title={check.name}>
                    {check.name}
                  </span>
                  {check.status === 'fail' && (
                    <button
                      type="button"
                      onClick={() => {
                        onSendFailure(check, summary.prNumber);
                        setOpen(false);
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-critical/40 bg-critical/10 px-1.5 py-0.5 text-[10px] font-medium text-critical hover:bg-critical/20"
                    >
                      <Send size={10} aria-hidden="true" />
                      Fix
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
