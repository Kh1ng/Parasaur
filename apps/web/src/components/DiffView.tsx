import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Columns, Eye, EyeOff, FileDiff, MessageSquarePlus, Rows, X } from 'lucide-react';
import { diffFileStats, parseUnifiedDiff, type DiffFile, type DiffHunk, type DiffLine } from '../lib/diff.js';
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
  /** Fixed cap on rendered content rows; longer diffs are paged. Default 2000. */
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

/** One content row; a following "\\ No newline" marker rides along as
 * decoration, so it never takes a row slot of its own. */
interface Row {
  line: DiffLine;
  hunk: DiffHunk;
  metas: DiffLine[];
}

function fileRows(file: DiffFile): Row[] {
  const rows: Row[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'meta') rows.at(-1)?.metas.push(line);
      else rows.push({ line, hunk, metas: [] });
    }
  }
  return rows;
}

interface SplitRow {
  left: Row | null;
  right: Row | null;
}

/** Pairs removed/added rows into aligned rows for the split layout. */
function toSplitRows(rows: Row[]): SplitRow[] {
  const result: SplitRow[] = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].line.type === 'del') {
      let delEnd = i;
      while (delEnd < rows.length && rows[delEnd].line.type === 'del') delEnd += 1;
      let addEnd = delEnd;
      while (addEnd < rows.length && rows[addEnd].line.type === 'add') addEnd += 1;
      for (let m = 0; m < Math.max(delEnd - i, addEnd - delEnd); m += 1) {
        result.push({ left: i + m < delEnd ? rows[i + m] : null, right: delEnd + m < addEnd ? rows[delEnd + m] : null });
      }
      i = addEnd;
    } else {
      result.push(rows[i].line.type === 'add' ? { left: null, right: rows[i] } : { left: rows[i], right: rows[i] });
      i += 1;
    }
  }
  return result;
}

/** The selectable entry for a row: unified selects removed rows on the old
 * side and everything else on the new side; split gives removed and context
 * rows the left (old) button and added rows the right (new) one. */
function rowEntry(path: string, line: DiffLine, layout: 'unified' | 'split'): RowEntry {
  const side = layout === 'split' ? (line.type === 'add' ? 'new' : 'old') : line.type === 'del' ? 'old' : 'new';
  const number = (side === 'old' ? line.oldLine : line.newLine) ?? 0;
  return { key: `${path}|${side}|${number}`, path, side, number, line };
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

/** Marker and text of a row. A CR line ending is shown as a visible glyph on
 * changed rows, so a line-ending-only change is not two identical lines. */
function lineText(line: DiffLine): ReactNode {
  const cr = line.text.endsWith('\r');
  return (
    <>
      <span className={`mr-1 inline-block w-3 select-none ${markerClass(line)}`}>{marker(line)}</span>
      <span className="text-primary">{cr ? line.text.slice(0, -1) : line.text}</span>
      {cr && line.type !== 'context' && <span className="select-none text-muted" title="CRLF line ending">␍</span>}
    </>
  );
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
    // Old-side lines of a rename or copy come from the source file.
    path: selection.side === 'old' ? file.oldPath : file.path,
    side: selection.side,
    startLine,
    endLine,
    lines: picked.map((line) => `${marker(line)}${line.text}`)
  };
}

interface FilePlan {
  file: DiffFile;
  collapsed: boolean;
  /** Rows of this file on the current page. */
  rows: Row[];
}

/** Pages content rows across all files with a fixed DOM limit. Collapsed
 * and raw files take no rows; a file without rows sits on the page where
 * its position in the row stream falls. */
function planPage(files: DiffFile[], allRows: Row[][], expanded: Set<string>, page: number, pageRows: number, collapseThreshold: number) {
  const positions: { file: DiffFile; collapsed: boolean; rows: Row[]; start: number }[] = [];
  let total = 0;
  files.forEach((file, index) => {
    const collapsed = allRows[index].length > collapseThreshold && !expanded.has(file.path);
    const rows = collapsed || file.raw !== null ? [] : allRows[index];
    positions.push({ file, collapsed, rows, start: total });
    total += rows.length;
  });
  const pageCount = Math.max(1, Math.ceil(total / pageRows));
  const current = Math.min(page, pageCount - 1);
  const from = current * pageRows;
  const to = from + pageRows;
  const plans: FilePlan[] = [];
  for (const { file, collapsed, rows, start } of positions) {
    const visible = rows.length > 0
      ? start < to && start + rows.length > from
      : Math.min(Math.floor(start / pageRows), pageCount - 1) === current;
    if (visible) plans.push({ file, collapsed, rows: rows.slice(Math.max(0, from - start), to - start) });
  }
  return { plans, total, page: current, pageCount, from };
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
  const [page, setPage] = useState(0);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());

  const files = useMemo(() => parseUnifiedDiff(patch), [patch]);

  // A new patch (or a whitespace refetch) resets collapse, budget and any
  // stale selection so nothing from the previous target stays selectable.
  useEffect(() => {
    setExpanded(new Set());
    setPage(0);
    setSelection(null);
    setActiveKey(null);
  }, [patch, hideWhitespace]);

  const selectable = onSelectLines !== undefined;

  const allRows = useMemo(() => files.map(fileRows), [files]);
  const plan = useMemo(
    () => planPage(files, allRows, expanded, page, maxRenderedRows, collapseThreshold),
    [files, allRows, expanded, page, maxRenderedRows, collapseThreshold]
  );
  // Keyboard navigation targets exactly the mounted row buttons.
  const navEntries = useMemo(
    () => plan.plans.flatMap(({ file, rows }) => rows.map((row) => rowEntry(file.path, row.line, layout))),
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

  const metaRows = (metas: DiffLine[]) => metas.map((meta, index) => (
    <div key={index} className="italic text-muted pl-[5.5rem]">{meta.text}</div>
  ));

  const renderUnifiedRow = (path: string, row: Row) => {
    const { line } = row;
    const entry = rowEntry(path, line, 'unified');
    return (
      <div key={entry.key}>
        <div className={`grid grid-cols-[2.5rem_2.5rem_minmax(0,1fr)] ${lineClass(line)}`}>
          {selectable && entry.side === 'old' ? gutterButton(entry) : plainGutter(line.oldLine)}
          {selectable && entry.side === 'new' ? gutterButton(entry) : plainGutter(line.newLine)}
          <span className={`whitespace-pre-wrap break-all px-2 ${isSelected(entry) ? 'bg-accent/20' : ''}`}>{lineText(line)}</span>
        </div>
        {metaRows(row.metas)}
      </div>
    );
  };

  const renderSplitCell = (path: string, row: Row | null, side: 'old' | 'new') => {
    // One button per row: removed and context rows on the left, added on the right.
    const entry = row && (side === 'old') === (row.line.type !== 'add') ? rowEntry(path, row.line, 'split') : null;
    return (
      <div className={lineClass(row?.line ?? null)}>
        <div className="grid grid-cols-[2.5rem_minmax(0,1fr)]">
          {selectable && entry ? gutterButton(entry) : plainGutter((side === 'old' ? row?.line.oldLine : row?.line.newLine) ?? null)}
          <span className={`whitespace-pre-wrap break-all px-2 ${entry && isSelected(entry) ? 'bg-accent/20' : ''}`}>{row && lineText(row.line)}</span>
        </div>
        {row && metaRows(row.metas)}
      </div>
    );
  };

  const sections: ReactNode[] = [];
  for (const { file, collapsed: isCollapsed, rows } of plan.plans) {
    const stats = diffFileStats(file);
    const selectedHere = selection?.path === file.path ? buildSelection(file, selection) : null;
    // Group the page's rows by hunk; a hunk continued from the previous page
    // repeats its header.
    const groups: { hunk: DiffHunk; rows: Row[] }[] = [];
    for (const row of rows) {
      if (groups.at(-1)?.hunk !== row.hunk) groups.push({ hunk: row.hunk, rows: [] });
      groups.at(-1)!.rows.push(row);
    }
    sections.push(
      <section key={file.path} className="mb-2 overflow-hidden rounded-md border border-subtle">
        <header className="flex flex-wrap items-center gap-2 border-b border-subtle bg-raised px-3 py-1.5">
          <button type="button" className="text-muted hover:text-primary" disabled={!stats || stats.total <= collapseThreshold}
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
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-all text-primary">
            {file.status === 'renamed' || file.status === 'copied' ? `${file.oldPath} → ${file.path}` : file.path}
          </span>
          <span className={`shrink-0 ${statusClass(file.status)}`}>{file.status}</span>
          {stats && <span className="shrink-0 tabular-nums text-good">+{stats.added}</span>}
          {stats && <span className="shrink-0 tabular-nums text-critical">-{stats.deleted}</span>}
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
        {isCollapsed ? (
          <button type="button" className="block w-full px-3 py-2 text-left text-muted hover:text-primary"
            onClick={() => setExpanded((current) => new Set(current).add(file.path))}>
            Show all {stats?.total} lines in {file.path}
          </button>
        ) : file.raw !== null ? (
          <pre className="overflow-x-auto whitespace-pre-wrap break-all px-3 py-1 text-secondary">{file.raw}</pre>
        ) : groups.length > 0 && (
          <div className="overflow-x-auto py-1">
            {groups.map(({ hunk, rows: hunkRows }) => (
              <div key={hunk.header + hunk.oldStart}>
                <div className="bg-overlay/5 px-3 py-0.5 text-muted">{hunk.header}</div>
                {layout === 'unified'
                  ? hunkRows.map((row) => renderUnifiedRow(file.path, row))
                  : toSplitRows(hunkRows).map((pair, index) => (
                    <div key={index} className="grid grid-cols-2 divide-x divide-subtle">
                      {renderSplitCell(file.path, pair.left, 'old')}
                      {renderSplitCell(file.path, pair.right, 'new')}
                    </div>
                  ))}
              </div>
            ))}
          </div>
        )}
      </section>
    );
  }

  const shownTo = Math.min(plan.total, plan.from + maxRenderedRows);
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
      {plan.pageCount > 1 && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
          <span>Rows {plan.from + 1}–{shownTo} of {plan.total}</span>
          <button type="button" className="btn-secondary !px-2 !py-1 text-[11px]" disabled={plan.page === 0}
            onClick={() => { setPage(plan.page - 1); setActiveKey(null); }}>Previous rows</button>
          <button type="button" className="btn-secondary !px-2 !py-1 text-[11px]" disabled={plan.page >= plan.pageCount - 1}
            onClick={() => { setPage(plan.page + 1); setActiveKey(null); }}>Next rows</button>
        </div>
      )}
    </div>
  );
}
