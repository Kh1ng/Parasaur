import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Columns, Eye, EyeOff, FileDiff, MessageSquarePlus, Rows, X } from 'lucide-react';
import {
  applyHideWhitespace,
  countAdded,
  countDeleted,
  countDiffLines,
  parseUnifiedDiff,
  type DiffFile,
  type DiffLine
} from '../lib/diff.js';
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
  className?: string;
  emptyMessage?: string;
}

interface Selection {
  path: string;
  /** Index into the file's flattened line list. */
  anchor: number;
  current: number;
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

function flattenLines(file: DiffFile): DiffLine[] {
  return file.hunks.flatMap((hunk) => hunk.lines);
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

const STATUS_LABEL: Record<DiffFile['status'], string> = {
  added: 'added',
  deleted: 'deleted',
  modified: 'modified',
  renamed: 'renamed'
};

function statusClass(status: DiffFile['status']): string {
  if (status === 'added') return 'text-good';
  if (status === 'deleted') return 'text-critical';
  if (status === 'renamed') return 'text-accent';
  return 'text-muted';
}

function buildSelection(file: DiffFile, selection: Selection): DiffLineSelection {
  const lines = flattenLines(file);
  const from = Math.min(selection.anchor, selection.current);
  const to = Math.max(selection.anchor, selection.current);
  const picked = lines.slice(from, to + 1).filter((line) => line.type !== 'meta');
  const side: 'old' | 'new' = picked.every((line) => line.type === 'del') ? 'old' : 'new';
  const numberOf = (line: DiffLine) => (side === 'old' ? line.oldLine : line.newLine) ?? 0;
  const first = picked[0];
  const last = picked[picked.length - 1];
  return {
    path: file.path,
    side,
    startLine: numberOf(first),
    endLine: numberOf(last),
    lines: picked.map((line) => line.text)
  };
}

/** Reusable unified-diff viewer: per-file sections, line numbers, add/remove
 * colouring from the theme tokens, unified/split toggle, hide-whitespace
 * toggle, collapsed large files, and optional line-range selection for
 * review comments. */
export function DiffView({
  patch,
  showControls = true,
  onSelectLines,
  collapseThreshold = 400,
  className = '',
  emptyMessage = 'No diff.'
}: DiffViewProps) {
  const [layout, setLayout] = useState<'unified' | 'split'>('unified');
  const [hideWhitespace, setHideWhitespace] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selection, setSelection] = useState<Selection | null>(null);

  const files = useMemo(() => parseUnifiedDiff(patch), [patch]);
  const visibleFiles = useMemo(
    () => (hideWhitespace ? files.map(applyHideWhitespace).filter((file) => file.hunks.length > 0) : files),
    [files, hideWhitespace]
  );

  // A new patch (or a first render) resets collapse state to "large files
  // collapsed" and drops any stale selection.
  useEffect(() => {
    setCollapsed(new Set(files.filter((file) => countDiffLines(file) > collapseThreshold).map((file) => file.path)));
    setSelection(null);
  }, [files, collapseThreshold]);

  const selectable = onSelectLines !== undefined;

  const handleLineClick = (file: DiffFile, index: number, shiftKey: boolean) => {
    if (!selectable) return;
    setSelection((previous) => {
      if (shiftKey && previous && previous.path === file.path) {
        return { ...previous, current: index };
      }
      return { path: file.path, anchor: index, current: index };
    });
  };

  const isSelected = (file: DiffFile, index: number) =>
    !!selection && selection.path === file.path && index >= Math.min(selection.anchor, selection.current) && index <= Math.max(selection.anchor, selection.current);

  const gutter = (file: DiffFile, index: number, line: DiffLine | null, side: 'old' | 'new') => {
    const number = line === null ? null : side === 'old' ? line.oldLine : line.newLine;
    const selected = index >= 0 && isSelected(file, index);
    const common = `w-10 shrink-0 select-none px-1 text-right tabular-nums ${selected ? 'text-accent font-semibold' : 'text-muted'}`;
    if (!selectable || index < 0 || line === null) return <span className={common}>{number ?? ''}</span>;
    return (
      <button type="button" className={`${common} cursor-pointer hover:text-primary`} aria-pressed={selected}
        aria-label={`Select ${side} line ${number ?? ''} in ${file.path}`}
        onClick={(event) => handleLineClick(file, index, event.shiftKey)}>
        {number ?? ''}
      </button>
    );
  };

  const renderUnifiedLine = (file: DiffFile, line: DiffLine, index: number) => (
    <div key={index} className={`grid grid-cols-[2.5rem_2.5rem_minmax(0,1fr)] ${lineClass(line)}`}>
      {gutter(file, index, line, 'old')}
      {gutter(file, index, line, 'new')}
      <span className={`whitespace-pre-wrap break-all px-2 ${isSelected(file, index) ? 'bg-accent/20' : ''}`}>
        <span className={`mr-1 inline-block w-3 select-none ${markerClass(line)}`}>{marker(line)}</span>
        <span className={line.type === 'meta' ? 'text-muted italic' : 'text-primary'}>{line.text}</span>
      </span>
    </div>
  );

  const renderSplitRow = (file: DiffFile, rowIndex: number, row: SplitRow, rowLines: DiffLine[]) => {
    const leftIndex = row.left === null ? -1 : rowLines.indexOf(row.left);
    const rightIndex = row.right === null ? -1 : rowLines.indexOf(row.right);
    const leftSelected = leftIndex >= 0 && isSelected(file, leftIndex);
    const rightSelected = rightIndex >= 0 && isSelected(file, rightIndex);
    return (
      <div key={rowIndex} className="grid grid-cols-2 divide-x divide-subtle">
        <div className={`grid grid-cols-[2.5rem_minmax(0,1fr)] ${lineClass(row.left)}`}>
          {gutter(file, leftIndex, row.left, 'old')}
          <span className={`whitespace-pre-wrap break-all px-2 ${leftSelected ? 'bg-accent/20' : ''}`}>
            {row.left && (<><span className={`mr-1 inline-block w-3 select-none ${markerClass(row.left)}`}>{marker(row.left)}</span>
              <span className="text-primary">{row.left.text}</span></>)}
          </span>
        </div>
        <div className={`grid grid-cols-[2.5rem_minmax(0,1fr)] ${lineClass(row.right)}`}>
          {gutter(file, rightIndex, row.right, 'new')}
          <span className={`whitespace-pre-wrap break-all px-2 ${rightSelected ? 'bg-accent/20' : ''}`}>
            {row.right && row.left !== row.right && (<><span className={`mr-1 inline-block w-3 select-none ${markerClass(row.right)}`}>{marker(row.right)}</span>
              <span className="text-primary">{row.right.text}</span></>)}
          </span>
        </div>
      </div>
    );
  };

  if (files.length === 0) {
    return <p className={`text-xs text-muted ${className}`}>{emptyMessage}</p>;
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
          <button type="button" className="btn-secondary !px-2 !py-1 text-xs" aria-pressed={hideWhitespace}
            aria-label={hideWhitespace ? 'Show whitespace changes' : 'Hide whitespace changes'}
            title={hideWhitespace ? 'Show whitespace changes' : 'Hide whitespace changes'}
            onClick={() => setHideWhitespace((current) => !current)}>
            {hideWhitespace ? <Eye size={13} /> : <EyeOff size={13} />}
          </button>
        </div>
      )}

      {visibleFiles.length === 0 && <p className="text-xs text-muted">{hideWhitespace ? 'No changes once whitespace is ignored.' : emptyMessage}</p>}

      {visibleFiles.map((file) => {
        const total = countDiffLines(file);
        const isCollapsed = collapsed.has(file.path);
        const flat = flattenLines(file);
        const flatIndex = new Map(flat.map((line, index) => [line, index] as const));
        const selectedHere = selection?.path === file.path ? buildSelection(file, selection) : null;
        return (
          <section key={file.path} className="mb-2 overflow-hidden rounded-md border border-subtle">
            <header className="flex flex-wrap items-center gap-2 border-b border-subtle bg-raised px-3 py-1.5">
              <button type="button" className="text-muted hover:text-primary" disabled={total <= collapseThreshold}
                aria-label={isCollapsed ? `Expand ${file.path}` : `Collapse ${file.path}`}
                aria-expanded={!isCollapsed}
                onClick={() => setCollapsed((current) => {
                  const next = new Set(current);
                  if (next.has(file.path)) next.delete(file.path); else next.add(file.path);
                  return next;
                })}>
                {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              </button>
              <FileDiff size={13} className="shrink-0 text-muted" />
              <span className="min-w-0 flex-1 break-all text-primary">{file.path}</span>
              <span className={`shrink-0 ${statusClass(file.status)}`}>{STATUS_LABEL[file.status]}</span>
              <span className="shrink-0 tabular-nums text-good">+{countAdded(file)}</span>
              <span className="shrink-0 tabular-nums text-critical">-{countDeleted(file)}</span>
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
                {file.hunks.map((hunk, hunkIndex) => (
                  <div key={hunkIndex}>
                    <div className="bg-overlay/5 px-3 py-0.5 text-muted">{hunk.header}</div>
                    {layout === 'unified'
                      ? hunk.lines.map((line) => renderUnifiedLine(file, line, flatIndex.get(line) ?? 0))
                      : toSplitRows(hunk.lines).map((row, rowIndex) => renderSplitRow(file, rowIndex, row, hunk.lines))}
                  </div>
                ))}
                {total > collapseThreshold && (
                  <button type="button" className="block px-3 py-1 text-left text-muted hover:text-primary"
                    onClick={() => setCollapsed((current) => { const next = new Set(current); next.delete(file.path); return next; })}>
                    Show all {total} lines
                  </button>
                )}
              </div>
            )}
            {isCollapsed && (
              <button type="button" className="block w-full px-3 py-2 text-left text-muted hover:text-primary"
                onClick={() => setCollapsed((current) => { const next = new Set(current); next.delete(file.path); return next; })}>
                Show all {total} lines in {file.path}
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}
