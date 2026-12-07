import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Columns, Eye, EyeOff, FileDiff, MessageSquarePlus, Rows, X } from 'lucide-react';
import { diffFileStats, parseUnifiedDiff, type DiffFile, type DiffLine } from '../lib/diff.js';
import { formatLineRange, type DiffLineSelection } from '../lib/diffComments.js';

export interface DiffViewProps {
  /** Plain unified diff text, as `git diff --no-color` produces. */
  patch: string;
  /** Unified/split and hide-whitespace toggles. Default true. */
  showControls?: boolean;
  /** Enables line selection for review comments. Called with the selected
   * range (or null to clear). When omitted, rows are not selectable. */
  onSelectLines?: (selection: DiffLineSelection | null) => void;
  /** Files with more content lines than this start collapsed. Default 400. */
  collapseThreshold?: number;
  /** Cap on total rendered rows across all files; more files load on
   * demand. Default 2000. */
  maxRenderedRows?: number;
  /** Server-side `git diff -w` state; the toggle refetches via
   * onToggleWhitespace. When no handler is given the toggle is hidden. */
  hideWhitespace?: boolean;
  onToggleWhitespace?: (hide: boolean) => void;
  className?: string;
  emptyMessage?: string;
}

/** Selection is tracked by file, side and real line number -- never by row
 * index -- so it stays correct across hunks, layouts and whitespace refetches. */
interface Selection {
  path: string;
  side: 'old' | 'new';
  anchorLine: number;
  currentLine: number;
}

interface RowEntry {
  key: string;
  path: string;
  side: 'old' | 'new';
  number: number;
  line: DiffLine;
}

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** Pairs removed/added lines into aligned rows for the split layout. */
function toSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.type === 'del') {
      let delEnd = i;
      while (delEnd < lines.length && lines[delEnd].type === 'del') delEnd += 1;
      let addEnd = delEnd;
      while (addEnd < lines.length && lines[addEnd].type === 'add') addEnd += 1;
      const dels = lines.slice(i, delEnd);
      const adds = lines.slice(delEnd, addEnd);
      for (let m = 0; m < Math.max(dels.length, adds.length); m += 1) rows.push({ left: dels[m] ?? null, right: adds[m] ?? null });
      i = addEnd;
    } else if (line.type === 'add') {
      rows.push({ left: null, right: line });
      i += 1;
    } else {
      rows.push({ left: line, right: line });
      i += 1;
    }
  }
  return rows;
}

/** One selectable entry per rendered row button, in display order. */
function fileEntries(file: DiffFile, layout: 'unified' | 'split'): RowEntry[] {
  const entries: RowEntry[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'meta') continue;
      // Unified: del rows select on the old side, everything else on new.
      // Split: del/context rows own the left (old) button, add rows the
      // right (new) button -- one button per row either way.
      const splitSide = line.type === 'add' ? 'new' : 'old';
      const side = layout === 'split' ? splitSide : line.type === 'del' ? 'old' : 'new';
      const number = side === 'old' ? line.oldLine : line.newLine;
      if (number === null) continue;
      entries.push({ key: `${file.path}|${side}|${number}`, path: file.path, side, number, line });
    }
  }
  return entries;
}

function lineClass(line: DiffLine | null): string {
  if (!line) return '';
  if (line.type === 'add') return 'bg-good/10';
  if (line.type === 'del') return 'bg-critical/10';
  return '';
}

function markerClass(line: DiffLine | null): string {
  if (!line) return 'text-muted';
  if (line.type === 'add') return 'text-good';
  if (line.type === 'del') return 'text-critical';
  return 'text-muted';
}

function marker(line: DiffLine | null): string {
  if (!line) return '';
  if (line.type === 'add') return '+';
  if (line.type === 'del') return '-';
  return ' ';
}

function statusClass(status: DiffFile['status']): string {
  if (status === 'added') return 'text-good';
  if (status === 'deleted' || status === 'binary') return 'text-critical';
  if (status === 'renamed' || status === 'copied') return 'text-accent';
  return 'text-muted';
}

/** Builds the comment selection from the current range. Lines are picked by
 * the chosen side's real line numbers, independently of layout, so a new-side
 * range includes the context lines between its ends. Returns null when the
 * pick has no real line numbers (never emits line 0). */
function buildSelection(file: DiffFile, selection: Selection): DiffLineSelection | null {
  const lo = Math.min(selection.anchorLine, selection.currentLine);
  const hi = Math.max(selection.anchorLine, selection.currentLine);
  const picked: DiffLine[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'meta') continue;
      const number = selection.side === 'old' ? line.oldLine : line.newLine;
      if (number !== null && number >= lo && number <= hi) picked.push(line);
    }
  }
  if (picked.length === 0) return null;
  const numberOf = (line: DiffLine) => (selection.side === 'old' ? line.oldLine : line.newLine) ?? 0;
  const startLine = numberOf(picked[0]);
  const endLine = numberOf(picked[picked.length - 1]);
  if (startLine < 1 || endLine < 1) return null;
  return {
    path: file.path,
    side: selection.side,
    startLine,
    endLine,
    lines: picked.map((line) => `${marker(line)}${line.text}`)
  };
}

interface FilePlan {
  file: DiffFile;
  collapsed: boolean;
  /** Rows actually rendered for this file (may be less than its total). */
  renderRows: number;
  /** Not rendered at all because the row budget was exhausted. */
  skipped: boolean;
}

/** Derives collapse + row budget during render: a fixed DOM row limit across
 * all files, applied even to the first file, with per-file truncation. */
function planFiles(files: DiffFile[], expanded: Set<string>, rowBudget: number, collapseThreshold: number): FilePlan[] {
  let used = 0;
  return files.map((file) => {
    const stats = diffFileStats(file);
    if (stats.total > collapseThreshold && !expanded.has(file.path)) {
      return { file, collapsed: true, renderRows: 0, skipped: false };
    }
    const allowed = Math.max(0, rowBudget - used);
    if (allowed <= 0 && stats.total > 0) return { file, collapsed: false, renderRows: 0, skipped: true };
    const renderRows = Math.min(stats.total, allowed);
    used += renderRows;
    return { file, collapsed: false, renderRows, skipped: false };
  });
}

/** Renders the raw patch if the viewer itself ever throws, so a diff is
 * never lost to a blank screen. */
class DiffErrorBoundary extends Component<{ patch: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="rounded-md border border-critical/40 bg-critical/10 p-3">
          <p className="mb-2 text-xs text-critical">The diff viewer hit an error; showing the raw patch.</p>
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap text-[11px] text-secondary">{this.props.patch}</pre>
        </div>
      );
    }
    return this.props.children;
  }
}

/** DiffView wrapped in an error boundary; use this at the call sites. */
export function DiffViewSafe(props: DiffViewProps) {
  return (
    <DiffErrorBoundary patch={props.patch}>
      <DiffView {...props} />
    </DiffErrorBoundary>
  );
}

/** Reusable unified-diff viewer: per-file sections, line numbers, add/remove
 * colouring from the theme tokens, unified/split toggle, server-side
 * hide-whitespace toggle, collapsed large files, a total rendered-row cap,
 * and keyboard-navigable line-range selection for review comments. */
export function DiffView({
  patch,
  showControls = true,
  onSelectLines,
  collapseThreshold = 400,
  maxRenderedRows = 2000,
  hideWhitespace = false,
  onToggleWhitespace,
  className = '',
  emptyMessage = 'No diff.'
}: DiffViewProps) {
  const [layout, setLayout] = useState<'unified' | 'split'>('unified');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [rowBudget, setRowBudget] = useState(maxRenderedRows);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());

  const files = useMemo(() => parseUnifiedDiff(patch), [patch]);

  // A new patch (or a whitespace refetch) resets collapse, budget and any
  // stale selection so nothing from the previous target stays selectable.
  useEffect(() => {
    setExpanded(new Set());
    setRowBudget(maxRenderedRows);
    setSelection(null);
    setActiveKey(null);
  }, [patch, hideWhitespace, maxRenderedRows]);

  const selectable = onSelectLines !== undefined;

  const plan = useMemo(
    () => planFiles(files, expanded, rowBudget, collapseThreshold),
    [files, expanded, rowBudget, collapseThreshold]
  );
  // Keyboard navigation only targets mounted buttons: rendered, non-collapsed
  // files, capped at their rendered row count.
  const navEntries = useMemo(
    () => plan.filter((entry) => !entry.collapsed && !entry.skipped)
      .flatMap((entry) => fileEntries(entry.file, layout).slice(0, entry.renderRows)),
    [plan, layout]
  );

  const pick = (entry: RowEntry, extend: boolean) => {
    setSelection((previous) => {
      if (extend && previous && previous.path === entry.path && previous.side === entry.side) {
        return { ...previous, currentLine: entry.number };
      }
      return { path: entry.path, side: entry.side, anchorLine: entry.number, currentLine: entry.number };
    });
  };

  const onButtonKeyDown = (event: React.KeyboardEvent, entry: RowEntry) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const index = navEntries.findIndex((candidate) => candidate.key === entry.key);
    const next = navEntries[Math.min(navEntries.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))];
    if (!next) return;
    setActiveKey(next.key);
    buttonRefs.current.get(next.key)?.focus();
    if (event.shiftKey) {
      // Extend only within the same file and side; crossing sides starts a
      // fresh range at the target row instead of mixing line numbers.
      setSelection((previous) => {
        if (previous && previous.path === next.path && previous.side === next.side) {
          return { ...previous, currentLine: next.number };
        }
        return { path: next.path, side: next.side, anchorLine: next.number, currentLine: next.number };
      });
    }
  };

  const isSelected = (entry: RowEntry) =>
    !!selection && selection.path === entry.path && selection.side === entry.side
    && entry.number >= Math.min(selection.anchorLine, selection.currentLine)
    && entry.number <= Math.max(selection.anchorLine, selection.currentLine);

  const gutterButton = (entry: RowEntry, className = '') => {
    const selected = isSelected(entry);
    return (
      <button
        type="button"
        ref={(el) => { if (el) buttonRefs.current.set(entry.key, el); else buttonRefs.current.delete(entry.key); }}
        className={`w-10 shrink-0 select-none px-1 text-right tabular-nums hover:text-primary ${selected ? 'font-semibold text-accent' : 'text-muted'} ${className}`}
        tabIndex={activeKey === null ? (navEntries[0]?.key === entry.key ? 0 : -1) : activeKey === entry.key ? 0 : -1}
        aria-label={`Line ${entry.number} (${entry.side}) in ${entry.path}`}
        aria-pressed={selected}
        onFocus={() => setActiveKey(entry.key)}
        onClick={(event) => pick(entry, event.shiftKey)}
        onKeyDown={(event) => onButtonKeyDown(event, entry)}
      >
        {entry.number}
      </button>
    );
  };

  const plainGutter = (value: number | null) => (
    <span className="w-10 shrink-0 select-none px-1 text-right tabular-nums text-muted">{value ?? ''}</span>
  );

  const renderUnifiedLine = (line: DiffLine, entry: RowEntry | undefined, lineIndex: number) => {
    const selected = entry ? isSelected(entry) : false;
    return (
      <div key={lineIndex} className={`grid grid-cols-[2.5rem_2.5rem_minmax(0,1fr)] ${lineClass(line)}`}>
        {entry && selectable && entry.side === 'old' ? gutterButton(entry) : plainGutter(line.oldLine)}
        {entry && selectable && entry.side === 'new' ? gutterButton(entry) : plainGutter(line.newLine)}
        <span className={`whitespace-pre-wrap break-all px-2 ${selected ? 'bg-accent/20' : ''}`}>
          <span className={`mr-1 inline-block w-3 select-none ${markerClass(line)}`}>{marker(line)}</span>
          <span className={line.type === 'meta' ? 'italic text-muted' : 'text-primary'}>{line.text}</span>
        </span>
      </div>
    );
  };

  const renderSplitRow = (row: SplitRow, rowIndex: number, byLine: Map<DiffLine, RowEntry>) => {
    const leftEntry = row.left ? byLine.get(row.left) : undefined;
    const rightEntry = row.right && row.left !== row.right ? byLine.get(row.right) : undefined;
    return (
      <div key={rowIndex} className="grid grid-cols-2 divide-x divide-subtle">
        <div className={`grid grid-cols-[2.5rem_minmax(0,1fr)] ${lineClass(row.left)}`}>
          {selectable && leftEntry ? gutterButton(leftEntry) : plainGutter(row.left?.oldLine ?? null)}
          <span className={`whitespace-pre-wrap break-all px-2 ${leftEntry && isSelected(leftEntry) ? 'bg-accent/20' : ''}`}>
            {row.left && (<><span className={`mr-1 inline-block w-3 select-none ${markerClass(row.left)}`}>{marker(row.left)}</span>
              <span className="text-primary">{row.left.text}</span></>)}
          </span>
        </div>
        <div className={`grid grid-cols-[2.5rem_minmax(0,1fr)] ${lineClass(row.right)}`}>
          {selectable && rightEntry ? gutterButton(rightEntry) : plainGutter(row.right?.newLine ?? null)}
          <span className={`whitespace-pre-wrap break-all px-2 ${rightEntry && isSelected(rightEntry) ? 'bg-accent/20' : ''}`}>
            {row.right && row.left !== row.right && (<><span className={`mr-1 inline-block w-3 select-none ${markerClass(row.right)}`}>{marker(row.right)}</span>
              <span className="text-primary">{row.right.text}</span></>)}
          </span>
        </div>
      </div>
    );
  };

  const skippedCount = plan.filter((entry) => entry.skipped).length;
  const usedRows = plan.reduce((sum, entry) => sum + entry.renderRows, 0);
  const sections: ReactNode[] = [];

  for (const entry of plan) {
    if (entry.skipped) continue;
    const { file, collapsed: isCollapsed, renderRows } = entry;
    const stats = diffFileStats(file);
    const byLine = new Map(fileEntries(file, layout).map((candidate) => [candidate.line, candidate] as const));
    const selectedHere = selection?.path === file.path ? buildSelection(file, selection) : null;
    // Render at most renderRows content lines across the file's hunks.
    let remaining = renderRows;
    const bodyHunks: ReactNode[] = [];
    for (const hunk of file.hunks) {
      if (remaining <= 0) break;
      const lines = hunk.lines.slice(0, remaining);
      remaining -= lines.filter((line) => line.type !== 'meta').length;
      bodyHunks.push(
        <div key={hunk.header}>
          <div className="bg-overlay/5 px-3 py-0.5 text-muted">{hunk.header}</div>
          {layout === 'unified'
            ? lines.map((line, lineIndex) => renderUnifiedLine(line, byLine.get(line), lineIndex))
            : toSplitRows(lines).map((row, rowIndex) => renderSplitRow(row, rowIndex, byLine))}
        </div>
      );
    }
    const truncatedInFile = renderRows < stats.total;
    sections.push(
      <section key={file.path} className="mb-2 overflow-hidden rounded-md border border-subtle">
        <header className="flex flex-wrap items-center gap-2 border-b border-subtle bg-raised px-3 py-1.5">
          <button type="button" className="text-muted hover:text-primary" disabled={stats.total <= collapseThreshold}
            aria-label={isCollapsed ? `Expand ${file.path}` : `Collapse ${file.path}`}
            aria-expanded={!isCollapsed}
            onClick={() => setExpanded((current) => {
              const next = new Set(current);
              if (next.has(file.path)) next.delete(file.path); else next.add(file.path);
              return next;
            })}>
            {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          </button>
          <FileDiff size={13} className="shrink-0 text-muted" />
          <span className="min-w-0 flex-1 break-all text-primary">{file.path}</span>
          <span className={`shrink-0 ${statusClass(file.status)}`}>{file.status}</span>
          <span className="shrink-0 tabular-nums text-good">+{stats.added}</span>
          <span className="shrink-0 tabular-nums text-critical">-{stats.deleted}</span>
          {file.note && <span className="shrink-0 italic text-muted">{file.note}</span>}
          {selectable && selectedHere && (
            <>
              <button type="button" className="btn-primary !px-2 !py-0.5 text-[11px]"
                onClick={() => onSelectLines(selectedHere)}>
                <MessageSquarePlus size={12} /> Comment on {formatLineRange(selectedHere.startLine, selectedHere.endLine)}
              </button>
              <button type="button" className="btn-secondary !px-2 !py-0.5 text-[11px]" aria-label="Clear selection"
                onClick={() => { setSelection(null); onSelectLines(null); }}>
                <X size={12} />
              </button>
            </>
          )}
        </header>
        {!isCollapsed && (
          <div className="overflow-x-auto py-1">
            {file.raw !== null ? (
              <pre className="whitespace-pre-wrap break-all px-3 py-1 text-secondary">{file.raw}</pre>
            ) : (
              <>
                {bodyHunks}
                {truncatedInFile && (
                  <button type="button" className="block px-3 py-1 text-left text-muted hover:text-primary"
                    onClick={() => setRowBudget((budget) => budget + maxRenderedRows)}>
                    Show all {stats.total} lines in {file.path} ({renderRows}/{stats.total} shown)
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {isCollapsed && (
          <button type="button" className="block w-full px-3 py-2 text-left text-muted hover:text-primary"
            onClick={() => setExpanded((current) => new Set(current).add(file.path))}>
            Show all {stats.total} lines in {file.path}
          </button>
        )}
      </section>
    );
  }

  return (
    <div className={`text-[11px] font-mono ${className}`}>
      {showControls && (
        <div className="mb-2 flex items-center justify-end gap-1">
          <button type="button" className="btn-secondary !px-2 !py-1 text-xs" aria-pressed={layout === 'split'}
            aria-label={layout === 'split' ? 'Switch to unified view' : 'Switch to split view'}
            title={layout === 'split' ? 'Unified view' : 'Split view'}
            onClick={() => setLayout((current) => (current === 'split' ? 'unified' : 'split'))}>
            {layout === 'split' ? <Rows size={13} /> : <Columns size={13} />}
          </button>
          {onToggleWhitespace && (
            <button type="button" className="btn-secondary !px-2 !py-1 text-xs" aria-pressed={hideWhitespace}
              aria-label={hideWhitespace ? 'Show whitespace changes' : 'Hide whitespace changes'}
              title={hideWhitespace ? 'Show whitespace changes' : 'Hide whitespace changes (refetches with git -w)'}
              onClick={() => {
                // The refetch changes the patch; clear the selection now so
                // it can never point at rows of the pre-toggle diff.
                setSelection(null);
                onSelectLines?.(null);
                onToggleWhitespace(!hideWhitespace);
              }}>
              {hideWhitespace ? <Eye size={13} /> : <EyeOff size={13} />}
            </button>
          )}
        </div>
      )}
      {files.length === 0
        ? <p className="text-xs text-muted">{emptyMessage}</p>
        : sections}
      {skippedCount > 0 && (
        <button type="button" className="btn-secondary !px-2 !py-1 text-[11px]" onClick={() => setRowBudget((budget) => budget + maxRenderedRows)}>
          Show {skippedCount} more file{skippedCount === 1 ? '' : 's'} ({usedRows}/{rowBudget} rows rendered)
        </button>
      )}
    </div>
  );
}
