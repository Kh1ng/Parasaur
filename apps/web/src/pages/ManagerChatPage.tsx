import { useEffect, useMemo, useRef, useState } from 'react';
import { summarizeChatUsage, type SessionUsageSummary } from '../lib/chatUsage.js';
import ReactMarkdown from 'react-markdown';
import { MoreHorizontal, Send, Square, MessageSquare, GitBranch, GitFork, Plus, Archive, Wrench, ShieldAlert, MonitorPlay, X, ExternalLink, HardDrive, RefreshCw, Sparkles, GitPullRequest, AlertTriangle, FileText, Image as ImageIcon, Loader2, FileDiff, Search, ChevronUp, ChevronDown, TerminalSquare, ClipboardList, ListPlus } from 'lucide-react';
import { useWebSocket } from '../ws/WebSocketContext.js';
import { TerminalPanel } from '../components/TerminalPanel.js';
import { ExternalAnchor } from '../components/ExternalAnchor';
import { ChatAttachButton } from '../components/ChatAttachButton';
import { pastedFiles } from '../lib/chatAttachments.js';
import { useUiStore } from '../store/uiStore.js';
import { ChatNodePicker } from '../components/ChatNodePicker.js';
import { usePermissionModePicker } from '../components/PermissionModePicker.js';
import { useChatNodes } from '../hooks/useChatNodes.js';
import { NewChatPanel, type ChatProfile } from '../components/NewChatPanel.js';
import { toChatProfile } from '../hooks/useChatProfiles.js';
import { formatChatName } from '../lib/format.js';
import { DEFAULT_CONVERSATION_ID, readNavigation, updateNavigation, type Page } from '../lib/navigationState.js';
import { ProviderPicker, type ProviderSelection, type ProviderPickerProps } from '../components/ProviderPicker.js';
import { ProjectRail } from '../components/ProjectRail.js';
import { CommitPrDialog } from '../components/CommitPrDialog.js';
import { SessionDiffPanel } from '../components/SessionDiffPanel.js';
import { afterSend, formatDiffComments, formatLineRange, type DiffComment } from '../lib/diffComments.js';
import { ChatSessionDetailDrawer } from '../components/ChatSessionDetailDrawer.js';
import { ChatRewindDialog } from '../components/ChatRewindDialog.js';
import { PrChecksBadge } from '../components/PrChecksBadge.js';
import { CompareStrip } from '../components/CompareStrip.js';
import { OpenLocalCheckout } from '../components/OpenLocalCheckout.js';
import { gahApi } from '../api/client.js';
import { useAutoRefresh } from '../hooks/useAutoRefresh.js';
import { useWsReconnectRefresh } from '../hooks/useWsReconnectRefresh.js';
import { findTextMatches, frameApprovePlanPrompt, generateRequestId, highlightParts, searchableMessageText } from '@git-agent-harness/shared';
import { AgentTaskStrip } from '../components/AgentTaskStrip.js';
import { PlanReviewCard } from '../components/PlanReviewCard.js';
import { MessageQueueTray } from '../components/MessageQueueTray.js';
import {
  enqueueMessage,
  moveQueuedMessage,
  removeQueuedMessage,
  dequeueNextMessage,
  updateQueuedMessage,
  type QueuedChatMessage
} from '../lib/messageQueue.js';
import { ScheduledChatBanner } from '../components/ScheduledChatTasksSection.js';
import { embedContextPreamble, embedContextSignature, type EmbedContext } from '../lib/embed.js';
import type {
  ManagerChatTurn,
  ManagerCommandInfo,
  ManagerModelInfo,
  ManagerReasoningEffortInfo,
  ManagerBackendInfo,
  ChatSessionSummary,
  ChatPreviewInfo,
  ChatReclaimResult,
  SkillBindingSummary,
  ChatPrSummary,
  ChatIssueSummary,
  ChatUsage,
  ChatAttachment,
  ChatInteractionMode,
  ChatTaskItem,
  ChatPrChecksSummary,
  ChatPrCheckItem
} from '@git-agent-harness/contracts';
import { CHAT_ATTACHMENT_BACKENDS, chatAttachmentsUnsupportedMessage } from '@git-agent-harness/contracts';

interface ChatTurn {
  role: 'user' | 'assistant' | 'system' | 'error' | 'tool';
  text: string;
  /** Log position (event seq) from the server fold; the stable identity used
   * for scroll-to-message targets. Absent on locally appended turns. */
  seq?: number;
  /** Present on assistant turns: which backend + model produced this reply. */
  backend?: string;
  model?: string | null;
  nodeId?: string;
  nodeName?: string;
  usage?: ChatUsage | null;
  /** The log turn a user prompt opened; a rewind returns to it. */
  turn?: number;
  /** Optimistic mid-turn steer, removed again if the backend rejects it. */
  steeringRequestId?: string;
  /** Stable identity of this rendered row (from the server fold), used as
   * the scroll target for search hits. Absent on locally appended turns. */
  rowId?: string;
  /** Present on user turns: files attached to the prompt (draft chips
   * before send, chips again once the turn is in the transcript). */
  attachments?: ChatAttachment[];
  /** Interaction mode for this turn ('plan' vs 'build'). */
  interactionMode?: ChatInteractionMode;
  /** Present on tool turns (slice 3): structured info for the activity card. */
  tool?: {
    toolCallId: string;
    name: string | null;
    title: string;
    kind: string | null;
    status: 'pending' | 'completed' | 'failed';
    locations: string[];
    summary: string | null;
  };
}

interface PendingRequest {
  id: string;
  profile: string;
  nodeId: string;
  nodeName?: string;
}

/** One file picked in the composer, from selection until the send that
 * carries it: uploading -> ready (server-assigned descriptor) or failed.
 * `file` is absent on chips restored after a failed send -- only the
 * server's descriptor survives there. `origin` is the conversation the
 * file was uploaded under: discards always target it, even after the
 * composer has already switched to another conversation. */
interface PendingAttachment {
  key: string;
  file?: File;
  origin: { profile: string; sessionId: string };
  /** Object URL for a local image thumbnail; null for other files. */
  previewUrl: string | null;
  status: 'uploading' | 'ready' | 'failed';
  attachment?: ChatAttachment;
  error?: string;
}

interface StreamingTurn {
  turn: number;
  text: string;
}

interface LivePermission {
  permissionId: string;
  title: string;
  options: { optionId: string; name: string; kind: string }[];
  locations: string[];
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null) return 'Unknown';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024;
    unit = units[index];
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${unit}`;
}

function fromServerTurn(turn: ManagerChatTurn): ChatTurn {
  return {
    role: turn.role === 'assistant' ? 'assistant' : turn.role,
    text: turn.text,
    seq: turn.seq,
    rowId: turn.rowId,
    backend: turn.backend,
    model: turn.model,
    nodeId: turn.nodeId,
    nodeName: turn.nodeName,
    usage: turn.usage,
    tool: turn.tool,
    turn: turn.turn,
    attachments: turn.attachments,
    interactionMode: turn.interactionMode
  };
}

/** The consecutive logical match indices allotted to one transcript row. */
interface FindMarkRange {
  startIndex: number;
  count: number;
}

/** Walk a hast tree and wrap every occurrence of `needle` in a
 * <mark class="chat-find-mark">. Matches are computed over the concatenated
 * text of the whole block, so a phrase spanning inline nodes (e.g. "bold
 * plain" inside `**bold** plain`) is found and marked across them. Only text
 * nodes are split; element structure and attributes (links, code) are kept,
 * so highlighting happens inside the rendered markdown instead of replacing
 * the message with raw source. */
function highlightHastText(root: { children?: unknown[] }, needle: string, range: FindMarkRange): void {
  if (!root.children) return;
  const textNodes: { parent: { children: unknown[] }; node: { type: string; value: string }; start: number; end: number }[] = [];
  let full = '';
  const walk = (parent: { children?: unknown[] }): void => {
    for (const child of parent.children ?? []) {
      const node = child as { type?: string; value?: unknown; children?: unknown[] };
      if (node.type === 'text' && typeof node.value === 'string') {
        textNodes.push({ parent: parent as { children: unknown[] }, node: node as { type: string; value: string }, start: full.length, end: full.length + node.value.length });
        full += node.value;
      } else if (Array.isArray(node.children)) {
        walk(node as { children: unknown[] });
      }
    }
  };
  walk(root);
  if (full === '' || textNodes.length === 0) return;
  const matches = findTextMatches(full, needle, range.count);
  if (matches.length === 0) return;
  let matchIndex = 0;
  for (const entry of textNodes) {
    const value = entry.node.value;
    const parts: unknown[] = [];
    let cursor = 0;
    while (matchIndex < matches.length && matches[matchIndex].index < entry.end) {
      const match = matches[matchIndex];
      const matchEnd = match.index + match.text.length;
      const start = Math.max(match.index, entry.start) - entry.start;
      const end = Math.min(matchEnd, entry.end) - entry.start;
      if (end > start) {
        if (start > cursor) parts.push({ type: 'text', value: value.slice(cursor, start) });
        parts.push({
          type: 'element',
          tagName: 'mark',
          properties: { className: 'chat-find-mark', dataFindIndex: range.startIndex + matchIndex },
          children: [{ type: 'text', value: value.slice(start, end) }]
        });
        cursor = end;
      }
      if (matchEnd > entry.end) break;
      matchIndex += 1;
    }
    if (parts.length === 0) continue;
    if (cursor < value.length) parts.push({ type: 'text', value: value.slice(cursor) });
    const index = entry.parent.children.indexOf(entry.node);
    if (index >= 0) entry.parent.children.splice(index, 1, ...parts);
  }
}

function MarkdownMessage({ text, highlight, marks }: { text: string; highlight?: string; marks?: FindMarkRange }) {
  // While a find query is active, matches are highlighted inside the rendered
  // markdown via a rehype pass over text nodes -- the message keeps its normal
  // rendering (code blocks, links) instead of dropping to raw source.
  const needle = highlight?.trim() ?? '';
  const rehypeFind = useMemo(
    () => (needle && marks ? [() => (tree: { children?: unknown[] }) => highlightHastText(tree, needle, marks)] : []),
    [needle, marks]
  );
  return (
    <div className="chat-markdown">
      <ReactMarkdown
        rehypePlugins={rehypeFind}
        components={{
          a: ({ node: _node, ...props }) => (
            <ExternalAnchor {...props} />
          )
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

/** Query parameter carrying the preview listener's access secret. */
const PREVIEW_SECRET_PARAM = '__gah_preview';

/** Cap logical find hits. A hit may span multiple inline elements. */
const MAX_FIND_MARKS = 1000;

/** WP3: the preview URL comes from the server (node address + allocated
 * port + access secret), but the client never trusts it blindly --
 * validate the exact shape (plain http, host, numeric port, at most the
 * access-secret query) before it reaches an href or an iframe src, so a
 * tampered value can't redirect elsewhere. */
function safePreviewUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:') return null;
    if (!/^\d+$/.test(parsed.port) || parsed.port === '') return null;
    if (parsed.username || parsed.password || parsed.hash) return null;
    const keys = [...parsed.searchParams.keys()];
    const secret = parsed.searchParams.get(PREVIEW_SECRET_PARAM) ?? '';
    if (parsed.search && !(keys.length === 1 && keys[0] === PREVIEW_SECRET_PARAM && /^[A-Za-z0-9_-]+$/.test(secret))) return null;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

/** The preview URL as shown on screen: without the access secret. */
function previewDisplayUrl(url: string): string | null {
  const safe = safePreviewUrl(url);
  if (safe === null) return null;
  const parsed = new URL(safe);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
}

/** Slice 3: one agent activity card -- what the agent is doing, which files
 * it touched, and a bounded output summary once it finishes. */
function ToolCallCard({ tool, forceOpen = false, highlight, marks }: { tool: NonNullable<ChatTurn['tool']>; forceOpen?: boolean; highlight?: string; marks?: FindMarkRange }) {
  const [open, setOpen] = useState(false);
  // A find hit or a rail-chosen message inside this card expands it, so the
  // match is actually visible when the navigation lands here.
  const expanded = open || forceOpen;
  const titleParts = useMemo(
    () => highlight && marks ? highlightParts(tool.title ?? '', highlight, marks.count) : null,
    [tool.title, highlight, marks]
  );
  let matchIndex = marks?.startIndex ?? 0;
  const statusColor = tool.status === 'failed'
    ? 'text-critical'
    : tool.status === 'completed'
      ? 'text-good'
      : 'text-muted animate-pulse';
  const statusLabel = tool.status === 'pending' || tool.status === 'completed' ? tool.status : tool.status;
  return (
    <div className="w-full rounded-md border border-subtle bg-raised/60 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left hover:bg-overlay/5"
        aria-expanded={expanded}
      >
        <Wrench size={12} className="text-muted shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate text-secondary flex-1">
          {titleParts
            ? titleParts.map((part, index) => part.match
                ? <mark key={index} data-find-index={matchIndex++} className="chat-find-mark rounded-sm bg-accent/40 px-0.5 text-primary">{part.text}</mark>
                : <span key={index}>{part.text}</span>)
            : tool.title}
        </span>
        {tool.locations.length > 0 && (
          <span className="text-[10px] text-muted truncate max-w-[30%]" title={tool.locations.join(', ')}>
            {tool.locations.length === 1 ? tool.locations[0].split('/').pop() : `${tool.locations.length} files`}
          </span>
        )}
        <span className={`shrink-0 text-[10px] uppercase tracking-wide ${statusColor}`}>{statusLabel}</span>
      </button>
      {expanded && (
        <div className="px-2.5 pb-2 pt-1 border-t border-subtle space-y-1">
          {tool.name && <p className="text-[10px] text-muted font-mono">{tool.name}{tool.kind ? ` · ${tool.kind}` : ''}</p>}
          {tool.locations.length > 0 && (
            <ul className="text-[10px] text-muted font-mono space-y-0.5">
              {tool.locations.map((loc) => <li key={loc} className="truncate">{loc}</li>)}
            </ul>
          )}
          {tool.summary && (
            <pre className="text-[10px] text-secondary whitespace-pre-wrap break-words max-h-40 overflow-y-auto font-mono">{tool.summary}</pre>
          )}
        </div>
      )}
    </div>
  );
}

function SkillPicker({
  binding,
  busy,
  onToggle,
  onInherit
}: {
  binding: SkillBindingSummary | null;
  busy: boolean;
  onToggle: (id: string) => void;
  onInherit: () => void;
}) {
  const observed = new Map(binding?.observedSkills?.map((skill) => [skill.id, skill.version]) ?? []);
  const selected = new Set(binding?.selectedIds ?? []);
  const selectedVersions = new Map(binding?.skills.filter((skill) => selected.has(skill.id)).map((skill) => [skill.id, skill.version]) ?? []);
  const sourceLabel = binding?.source === 'session'
    ? 'Chat override'
    : binding?.source === 'profile' ? 'Project override' : 'Inherited default';
  const canInherit = binding?.source === 'session' || (binding?.source === 'profile' && !binding.sessionId);
  const drift = binding?.observedSkills != null
    && (selectedVersions.size !== observed.size || [...selectedVersions].some(([id, version]) => observed.get(id) !== version));

  return (
    <details className="group static sm:relative">
      <summary
        className="touch-target flex min-h-11 min-w-11 cursor-pointer list-none items-center gap-1.5 rounded-md border border-subtle bg-raised px-2 py-2 text-xs text-secondary hover:bg-overlay/5 sm:min-h-0 sm:min-w-0 [&::-webkit-details-marker]:hidden"
        aria-label="Skills"
        onClick={(event) => { if (busy) event.preventDefault(); }}
        title={busy ? 'Skill changes are disabled while a turn is in flight' : 'Choose the skills applied to the next turn'}
      >
        <Sparkles size={13} className="text-accent" aria-hidden="true" />
        <span className="max-sm:hidden">Skills ·</span> {binding?.selectedIds.length ?? 0}
        {drift && <span className="h-1.5 w-1.5 rounded-full bg-warning" title="Configured skills differ from the latest applied turn" />}
      </summary>
      <div className="absolute bottom-full left-2 right-2 z-30 mb-1 rounded-lg border border-subtle bg-raised p-3 shadow-xl sm:left-0 sm:right-auto sm:w-64 sm:max-w-[calc(100vw-2rem)]">
        <div className="mb-2 flex items-start justify-between gap-3">
          <div>
            <p className="text-sm font-medium text-primary">Skills</p>
            <p className="text-[11px] text-muted">
              {binding ? `${sourceLabel} · ${binding.backend}` : 'Loading…'}
            </p>
          </div>
          {canInherit && (
            <button type="button" onClick={onInherit} disabled={busy} className="text-[11px] text-accent hover:underline disabled:opacity-50">
              {binding?.source === 'session' ? 'Use project default' : 'Use default'}
            </button>
          )}
        </div>
        {!binding ? (
          <p className="py-3 text-xs text-muted">Loading available skills…</p>
        ) : !binding.supported ? (
          <p className="py-3 text-xs text-muted">This backend does not support bound skills.</p>
        ) : binding.skills.length === 0 ? (
          <p className="py-3 text-xs text-muted">No compatible skills are installed in the central bank.</p>
        ) : (
          <div className="space-y-1">
            {binding.skills.map((skill) => (
              <label key={skill.id} className="flex cursor-pointer gap-2 rounded-md px-2 py-1.5 hover:bg-overlay/5">
                <input
                  type="checkbox"
                  checked={selected.has(skill.id)}
                  disabled={busy}
                  onChange={() => onToggle(skill.id)}
                  className="mt-0.5 accent-[rgb(var(--accent))]"
                />
                <span className="min-w-0">
                  <span className="block text-xs text-primary">{skill.displayName} <span className="font-mono text-[10px] text-muted">{skill.version}</span></span>
                  <span className="block truncate text-[11px] text-muted" title={skill.description}>{skill.description}</span>
                </span>
              </label>
            ))}
          </div>
        )}
        {binding?.observedSkills != null && (
          <p className={`mt-2 border-t border-subtle pt-2 text-[11px] ${drift ? 'text-warning' : 'text-muted'}`}>
            {drift ? 'Changed since the latest applied turn. The next turn uses this selection.' : 'Matches the latest applied turn.'}
          </p>
        )}
      </div>
    </details>
  );
}

/**
 * Git strip: compact view of branch, changes count, open issues/PRs with actions.
 * Renders for the active session's project when git data is available.
 */
const GIT_STRIP_MAX_ENTRIES = 3;

/** Bounded, clickable list of PR/issue numbers -- up to GIT_STRIP_MAX_ENTRIES
 * entries plus a "+N" remaining-count, instead of a bare total count. */
function GitStripEntries({
  items,
  className
}: {
  items: { number: number; title: string; url: string | null }[];
  className: string;
}) {
  return (
    <span className="flex items-center gap-1.5 truncate">
      {items.slice(0, GIT_STRIP_MAX_ENTRIES).map((item) => (
        <ExternalAnchor
          key={item.number}
          href={item.url ?? undefined}
          title={item.title}
          className={`truncate max-w-[6rem] hover:underline ${className}`}
        >
          #{item.number}
        </ExternalAnchor>
      ))}
      {items.length > GIT_STRIP_MAX_ENTRIES && (
        <span className="text-muted shrink-0">+{items.length - GIT_STRIP_MAX_ENTRIES}</span>
      )}
    </span>
  );
}

function GitStrip({
  profile,
  openProfile,
  sessionId,
  nodeId,
  nodeName,
  activePrNumber,
  provider,
  repoUrl,
  status,
  issues,
  prs,
  loading,
  error,
  onRefresh
}: {
  profile: string;
  openProfile: string;
  sessionId: string | null;
  nodeId?: string;
  nodeName: string;
  activePrNumber?: number;
  provider: string;
  repoUrl: string | null;
  status: { branch: string; changes: { status: string; path: string }[]; cwd: string | null; readOnly?: boolean } | null;
  issues: ChatIssueSummary[];
  prs: ChatPrSummary[];
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}) {
  const [reviewOpen, setReviewOpen] = useState(false);

  if (!status) {
    if (loading) return <div className="text-xs text-muted">Loading git status…</div>;
    if (error) {
      return (
        <div className="flex items-center gap-2 text-xs text-critical">
          <AlertTriangle size={13} className="shrink-0" />
          <span className="truncate">{error}</span>
          <button onClick={onRefresh} className="text-muted hover:text-primary underline shrink-0">
            Retry
          </button>
        </div>
      );
    }
    return null;
  }

  const clean = status.changes.length === 0;
  const changedFiles = status.changes.length;
  // Prefer the session's own PR, then an exact branch match; never fall
  // back to an unrelated open PR.
  const branchPr =
    (activePrNumber !== undefined ? prs.find((pr) => pr.number === activePrNumber) : undefined) ??
    prs.find((pr) => pr.headRefName === status.branch) ??
    null;
  const activePrUrl = branchPr?.url ?? (
    activePrNumber !== undefined && repoUrl
      ? provider === 'github'
        ? `${repoUrl.replace(/\/$/, '')}/pull/${activePrNumber}`
        : provider === 'gitlab'
          ? `${repoUrl.replace(/\/$/, '')}/-/merge_requests/${activePrNumber}`
          : null
      : null
  );

  return (
    <div className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <GitBranch size={14} className="text-muted shrink-0" />
          <span className="min-w-0 break-all font-mono text-secondary">{status.branch}</span>
          {status.readOnly ? (
            <span className="text-muted">read only</span>
          ) : clean ? (
            <span className="text-muted">clean</span>
          ) : (
            <span className="flex items-center gap-1 text-warning">
              <span className="h-1.5 w-1.5 rounded-full bg-warning" />
              {changedFiles} changed
            </span>
          )}
          {loading && <RefreshCw size={12} className="animate-spin text-muted shrink-0" />}
          {prs.length > 0 && (
            <>
              <span className="text-muted">|</span>
              <GitPullRequest size={13} className="text-series-5 shrink-0" />
              <GitStripEntries items={prs} className="text-series-5" />
            </>
          )}
          {issues.length > 0 && (
            <>
              <span className="text-muted">|</span>
              <ShieldAlert size={13} className="text-accent shrink-0" />
              <GitStripEntries items={issues} className="text-accent" />
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1">
          <OpenLocalCheckout profile={openProfile} nodeId={nodeId} nodeName={nodeName}
            sessionId={status.cwd && !status.readOnly ? sessionId ?? undefined : undefined} />
          {!status.readOnly && (
            <button
              type="button"
              onClick={() => setReviewOpen(true)}
              className="flex items-center gap-1 text-muted hover:text-primary"
              title="Review commits and pull request"
            >
              <GitPullRequest size={13} />
              Commit / PR
            </button>
          )}
          {activePrUrl && (
            <ExternalAnchor
              href={activePrUrl}
              className="flex items-center gap-1 text-muted hover:text-primary hover:underline"
              title={branchPr ? `View #${branchPr.number}: ${branchPr.title}` : `View PR #${activePrNumber}`}
            >
              <ExternalLink size={13} />
              View PR
            </ExternalAnchor>
          )}
          <button
            type="button"
            onClick={onRefresh}
            className="text-muted hover:text-primary"
            title="Refresh git data"
            aria-label="Refresh git data"
          >
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 text-critical">
          <AlertTriangle size={12} className="shrink-0" />
          <span className="truncate">{error}</span>
          <button onClick={onRefresh} className="text-muted hover:text-primary underline shrink-0">
            Retry
          </button>
        </div>
      )}

      {reviewOpen && <CommitPrDialog profile={profile} sessionId={sessionId ?? undefined} nodeId={nodeId}
        onClose={() => setReviewOpen(false)} onChanged={onRefresh} />}
    </div>
  );
}

function associatedWorkId(session: ChatSessionSummary): string | null {
  // Only the server knows the issue behind a session (the branch name is
  // ambiguous once a repo id contains digits); a PR number is a provider
  // identity, not a work id, so PR chats stay unassociated.
  return session.issueNumber ? `#${session.issueNumber}` : null;
}

export function ManagerChatPage({ docked = false, onNavigate, onOpenWork, gitlabContext = null }: { /** In the right sidebar: always the narrow layout. */ docked?: boolean; onNavigate?: (page: Page) => void; onOpenWork?: (workId: string) => void; /** The GitLab panel's page context (#1593): rides along with the
  * conversation's outgoing turns, the same resolved context the embed view's
  * seeded issue/MR chats carry. Absent outside the embed surfaces. */
  gitlabContext?: EmbedContext | null }) {
  const { sendMessage, messages, isConnected, reconnectSeq, chatQuotedContext, terminalAvailable } = useWebSocket();
  const wsProfile = useWebSocket().profile;
  const profileOverride = useUiStore((s) => s.profileOverride);
  const setProfileOverride = useUiStore((s) => s.setProfileOverride);
  const chatRequest = useUiStore((s) => s.chatRequest);
  const clearChatRequest = useUiStore((s) => s.clearChatRequest);
  const profile = profileOverride ?? wsProfile ?? 'gah';
  const [availableProfiles, setAvailableProfiles] = useState<ChatProfile[]>([]);
  const [nodeChoice, setNodeChoice] = useState<{ profile: string; sessionId: string | null; nodeId: string } | null>(null);
  const fleetChange = [...messages].reverse().find(({ message }) => message.type === 'fleet.changed')?.id ?? 0;
  const nodesRefreshKey = `${reconnectSeq}:${fleetChange}`;
  const currentProfileInfo = availableProfiles.find((p) => p.name === profile);

  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [draft, setDraft] = useState('');
  const [rewindTurn, setRewindTurn] = useState<number | null>(null);
  const [rewindNotice, setRewindNotice] = useState<string | null>(null);
  /** Server-reported: survives reloads and dismissing the notice. */
  const [undoAvailable, setUndoAvailable] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  /** Composer attachments: picked via the file picker, drag-and-drop, or
   * paste; uploaded to the session's store right away; shown as removable
   * chips until the send that carries their server-assigned ids. */
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [attachmentDragOver, setAttachmentDragOver] = useState(false);
  /** Shown after an attach attempt on a backend without attachments. */
  const [attachNotice, setAttachNotice] = useState<string | null>(null);
  const [pendingRequest, setPendingRequest] = useState<PendingRequest | null>(null);
  const [remoteTurnBusy, setRemoteTurnBusy] = useState(false);
  /** Live assistant turn (#959): a tee of the session log's chunks. The log
   * is the record; this state is just the live append. Replaced by the final
   * turn when manager.chat.reply arrives, and re-derived from history on
   * reload. */
  const [streaming, setStreaming] = useState<StreamingTurn | null>(null);
  /** Slice 3: live tool-call activity for the in-flight turn (keyed by
   * toolCallId; latest status wins). Rendered between the transcript and
   * the streaming bubble. */
  const [liveTools, setLiveTools] = useState<Record<string, NonNullable<ChatTurn['tool']>>>({});
  /** Slice 3: the live permission request, when the backend is blocked on
   * a human decision. */
  const [permission, setPermission] = useState<LivePermission | null>(null);
  /** WP3: the session's live preview + panel visibility. */
  const [preview, setPreview] = useState<ChatPreviewInfo | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [previewPortDraft, setPreviewPortDraft] = useState('');
  /** Diff panel for the active session's worktree, and the line comments
   * collected from it that ride along with the next outgoing message.
   * Comments are keyed to the checkout identity (profile/session/node) so a
   * switch never sends them to the wrong checkout; they survive reconnects. */
  const [diffOpen, setDiffOpen] = useState(false);
  const [pendingComments, setPendingComments] = useState<{ key: string; items: DiffComment[] } | null>(null);
  /** WP3: mixed-content detection — an HTTPS dashboard embedding an HTTP
   * preview gets blocked by the browser. A blocked frame keeps an
   * accessible-but-empty contentDocument (about:blank); a loaded frame is
   * cross-origin (different port) and access throws. */
  const [previewBlocked, setPreviewBlocked] = useState(false);
  /** Highest log seq this client has applied. Chunks at or below it are
   * already reflected in the rendered transcript (e.g. fetched via history),
   * so they're skipped -- gives exactly-once rendering for a client that
   * connects mid-turn. */
  const lastAppliedSeqRef = useRef(0);
  // The provider evicts old inbox entries to keep memory bounded. Track its
  // monotonic receive id rather than an array offset, which becomes invalid
  // as soon as the front of that array rolls over.
  const processedMessageIdRef = useRef(messages.at(-1)?.id ?? 0);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  /** Which harness answers this profile's chat (#945): a stored per-profile
   * override, not client state. The composer picker writes it via
   * POST /api/manager-chat/settings and the next turn uses it. */
  const [activeBackendId, setActiveBackendId] = useState<string | null>(null);
  const [availableBackends, setAvailableBackends] = useState<ManagerBackendInfo[]>([]);
  const [backendChanging, setBackendChanging] = useState(false);
  const [commands, setCommands] = useState<ManagerCommandInfo[]>([]);
  const [models, setModels] = useState<ManagerModelInfo[]>([]);
  const [currentModelId, setCurrentModelId] = useState<string | null>(null);
  const [reasoningEfforts, setReasoningEfforts] = useState<ManagerReasoningEffortInfo[]>([]);
  const [currentReasoningEffortId, setCurrentReasoningEffortId] = useState<string | null>(null);
  /** Context-window occupancy from the active backend's own usage_update
   * notification (issue #865, Hermes today) -- null hides the indicator. */
  const [contextUsage, setContextUsage] = useState<{ size: number; used: number } | null>(null);
  /** True once the model list fetch completed (an empty list is "this
   * backend exposes no picker", not "still loading"). */
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [modelChanging, setModelChanging] = useState(false);
  const [reasoningEffortChanging, setReasoningEffortChanging] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const processedRequestIds = useRef(new Set<string>());
  const steeringRequestIds = useRef(new Set<string>());
  const historyRequestId = useRef<string | null>(null);
  const activeProfileRef = useRef(profile);
  activeProfileRef.current = profile;
  const scrollAnchorRef = useRef<HTMLDivElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const findButtonRef = useRef<HTMLButtonElement>(null);
  /** Scroll-to-message target chosen from the rail's search results, held as
   * state and bound to the chat it belongs to: it is consumed only when that
   * chat's history is actually rendered (tracked in renderedHistoryRef), never
   * against the previous chat's transcript. The row is identified by its
   * stable rowId, so compaction or new messages cannot point it at a
   * different message. */
  const [pendingMessageTarget, setPendingMessageTarget] = useState<{ profile: string; sessionId: string | null; rowId: string } | null>(null);
  /** Set when a target scroll was applied, so the scroll-to-bottom effect
   * stays suppressed through the render that clears the target. */
  const targetAppliedRef = useRef(false);
  /** Identity of the history actually rendered (set when a manager.chat.history
   * response lands), used to gate scroll-target consumption. */
  const renderedHistoryRef = useRef<{ profile: string; sessionId: string | null } | null>(null);
  /** Find-in-chat bar state. */
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findIndex, setFindIndex] = useState(0);

  /** WP2 sessions: null = the profile's default conversation; otherwise a
   * session bound to its own worktree. */
  const [selection, setSelection] = useState(() => {
    const saved = readNavigation();
    return { profile, sessionId: saved.profile === profile && saved.chat !== DEFAULT_CONVERSATION_ID ? saved.chat : null };
  });
  // A profile change must not request the previous project's conversation.
  const sessionId = selection.profile === profile ? selection.sessionId : null;
  const setSessionId = (sessionId: string | null) => setSelection({ profile, sessionId });
  useEffect(() => updateNavigation({ profile, chat: sessionId }), [profile, sessionId]);
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [sessionsError, setSessionsError] = useState(false);
  /** True once the active profile's session list has loaded at least once;
   * next/previous chat waits for it instead of cycling an empty list. */
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [accountLabels, setAccountLabels] = useState<{ scope: string; labels: Record<string, string> } | null>(null);
  /** A new chat created for another project lands in the same render batch
   * as the profile switch; the [profile] effect restores its session id. */
  const pendingSessionRef = useRef<string | null>(null);
  /** The GitLab panel's context actions (#1593) open a conversation with a
   * first turn attached; it is held until that conversation is on screen
   * with its history loaded and no turn in flight, then sent once. */
  const pendingIntroRef = useRef<{ profile: string; sessionId: string; message: string } | null>(null);
  /** The GitLab page context already delivered to this conversation (#1593
   * round 2): the context block rides the first outgoing turn — and the
   * first turn after the panel reports a different page. */
  const deliveredContextRef = useRef<string | null>(null);
  useEffect(() => { deliveredContextRef.current = null; }, [profile, sessionId]);
  // Uploads are scoped to the conversation they were attached to; a switch
  // discards them server-side (they were never sent) instead of carrying
  // them into another session's send.
  useEffect(() => {
    setPendingAttachments((current) => {
      for (const pending of current) {
        if (pending.previewUrl) URL.revokeObjectURL(pending.previewUrl);
        if (pending.status === 'ready' && pending.attachment) {
          // Discard against the upload's OWN conversation, not the one the
          // composer just switched to.
          void gahApi.deleteChatAttachment(pending.origin.profile, pending.origin.sessionId, pending.attachment.id).catch(() => undefined);
        } else if (pending.status === 'uploading') {
          // The upload may still land after the switch: mark it discarded
          // so its result is deleted against its originating conversation
          // the moment it arrives.
          discardedUploadKeysRef.current.add(pending.key);
        }
      }
      sentAttachmentsRef.current.clear();
      return [];
    });
  }, [profile, sessionId]);
  /** Chips removed while their upload was still in flight: the upload may
   * still complete, so its result is discarded the moment it lands. */
  const discardedUploadKeysRef = useRef(new Set<string>());
  /** Attachments carried by sends still awaiting their reply: a failure
   * before the prompt is logged restores them to the composer. */
  const sentAttachmentsRef = useRef(new Map<string, ChatAttachment[]>());
  const pendingAttachmentsRef = useRef<PendingAttachment[]>([]);
  pendingAttachmentsRef.current = pendingAttachments;
  // Revoke the last preview URLs when the page unmounts.
  useEffect(() => () => {
    for (const pending of pendingAttachmentsRef.current) {
      if (pending.previewUrl) URL.revokeObjectURL(pending.previewUrl);
    }
  }, []);
  /** Uploads each picked file and tracks it as a removable chip until the
   * next send. Blocked while a turn runs and for worker-node chats (the
   * hub stores the files; a worker chat would fail at send). A failed
   * upload stays as a chip with its error so nothing disappears silently;
   * remove it (or fix and re-attach) to send. A backend without an
   * attachment channel uploads nothing and says so. */
  const attachFiles = (files: Iterable<File>) => {
    if (attachmentsUnsupported) {
      setAttachNotice(attachmentsUnsupported);
      return;
    }
    if (turnBusy || selectedNode?.role === 'worker') return;
    const origin = { profile, sessionId: sessionId ?? 'default' };
    const entries = [...files].map((file, index) => {
      const key = `${Date.now().toString(36)}-${index}-${Math.random().toString(36).slice(2, 8)}`;
      return {
        key,
        file,
        origin,
        previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
        status: 'uploading' as const
      };
    });
    if (entries.length === 0) return;
    setPendingAttachments((current) => [...current, ...entries]);
    for (const entry of entries) {
      gahApi.uploadChatAttachment(entry.origin.profile, entry.origin.sessionId, entry.file)
        .then((attachment) => {
          // The chip was removed (or its conversation switched away)
          // before the upload finished: discard the now-orphaned upload
          // against its originating conversation.
          if (discardedUploadKeysRef.current.delete(entry.key)) {
            void gahApi.deleteChatAttachment(entry.origin.profile, entry.origin.sessionId, attachment.id).catch(() => undefined);
            if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
            return;
          }
          setPendingAttachments((current) => current.map((pending) =>
            pending.key === entry.key ? { ...pending, status: 'ready', attachment } : pending));
        })
        .catch((error) => {
          discardedUploadKeysRef.current.delete(entry.key);
          if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
          setPendingAttachments((current) => current.map((pending) =>
            pending.key === entry.key
              ? { ...pending, status: 'failed', error: error instanceof Error ? error.message : String(error) }
              : pending));
        });
    }
  };
  const removePendingAttachment = (key: string) => {
    setPendingAttachments((current) => {
      const removed = current.find((pending) => pending.key === key);
      if (!removed) return current;
      if (removed.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      if (removed.status === 'uploading') {
        discardedUploadKeysRef.current.add(key);
      } else if (removed.status === 'ready' && removed.attachment) {
        // The unsent upload is discarded server-side too -- against the
        // conversation it was uploaded to: an abandoned chip must not
        // occupy that conversation's storage until expiry.
        void gahApi.deleteChatAttachment(removed.origin.profile, removed.origin.sessionId, removed.attachment.id).catch(() => undefined);
      }
      return current.filter((pending) => pending.key !== key);
    });
  };
  const [storageOpen, setStorageOpen] = useState(false);
  const [storage, setStorage] = useState<ChatReclaimResult | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [storageLoading, setStorageLoading] = useState(false);
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set());
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [sessionDetailOpen, setSessionDetailOpen] = useState(false);
  /** Provider-neutral agent task list (#1403) for the active conversation. */
  const [sessionTasks, setSessionTasks] = useState<ChatTaskItem[]>([]);
  /** Interaction mode for the next outgoing turn ('build' default or read-only 'plan'). */
  const [interactionMode, setInteractionMode] = useState<ChatInteractionMode>('build');
  /** Per-conversation follow-up message queue (drains sequentially after active turn ends). */
  const [messageQueueByConv, setMessageQueueByConv] = useState<Record<string, QueuedChatMessage[]>>({});
  const [queuePausedByConv, setQueuePausedByConv] = useState<Record<string, boolean>>({});
  const conversationQueueKey = `${profile}::${sessionId ?? 'default'}`;
  const activeQueue = messageQueueByConv[conversationQueueKey] ?? [];
  const activeQueuePaused = queuePausedByConv[conversationQueueKey] ?? false;
  const activeSession = useMemo(
    () => sessions.find((s) => s.id === sessionId) ?? null,
    [sessions, sessionId]
  );
  /** Find-in-chat: every case-insensitive hit in the open conversation, in
   * transcript order, over the same searchable text the rail search uses
   * (derived from the parsed markdown: link destinations, entities and markup
   * are not rendered; tool cards contribute their always-visible title).
   * One shared budget caps both the counted hits and the rendered marks. */
  const { visibleFindMatches, findMarksByTurn, findCapped } = useMemo(() => {
    const needle = findQuery.trim();
    const visibleFindMatches: number[] = [];
    const findMarksByTurn = new Map<number, FindMarkRange>();
    let findCapped = false;
    if (findOpen && needle) {
      for (const [turnIndex, turn] of turns.entries()) {
        if (turn.tool && liveTools[turn.tool.toolCallId]) continue;
        const text = turn.role === 'tool' && turn.tool ? (turn.tool.title ?? '') : searchableMessageText(turn.text);
        const startIndex = visibleFindMatches.length;
        const remaining = MAX_FIND_MARKS - startIndex;
        // Check one extra match so the counter can show "N+".
        const count = findTextMatches(text, needle, remaining + 1).length;
        const allowed = Math.min(count, remaining);
        if (allowed > 0) {
          findMarksByTurn.set(turnIndex, { startIndex, count: allowed });
          for (let index = 0; index < allowed; index += 1) visibleFindMatches.push(turnIndex);
        }
        if (count > remaining) {
          findCapped = true;
          break;
        }
      }
    }
    return { visibleFindMatches, findMarksByTurn, findCapped };
  }, [turns, findOpen, findQuery, liveTools]);
  const clampedFindIndex = visibleFindMatches.length === 0 ? 0 : Math.min(findIndex, visibleFindMatches.length - 1);
  // Consume a rail-chosen scroll target only against the history that is
  // actually rendered for the target's chat. Runs every render: the target
  // survives the renders in between (session switch, history reset) and is
  // cleared once the authoritative history for that chat has arrived --
  // applied if the row exists, dropped if it does not.
  useEffect(() => {
    if (!pendingMessageTarget || pendingMessageTarget.profile !== profile || !historyLoaded) return;
    const rendered = renderedHistoryRef.current;
    if (!rendered || rendered.profile !== pendingMessageTarget.profile) return;
    if (rendered.sessionId !== pendingMessageTarget.sessionId) return;
    const element = chatScrollRef.current?.querySelector(`[data-msg-row="${CSS.escape(pendingMessageTarget.rowId)}"]`);
    setPendingMessageTarget(null);
    if (element) {
      targetAppliedRef.current = true;
      element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });
  // Style and scroll to the current find hit: the <mark> itself, not just its
  // message wrapper, so the second match inside one long message is visible.
  useEffect(() => {
    if (!findOpen || visibleFindMatches.length === 0) return;
    const marks = chatScrollRef.current?.querySelectorAll('mark.chat-find-mark');
    if (!marks || marks.length === 0) return;
    let current: Element | undefined;
    marks.forEach((mark) => {
      const active = mark.getAttribute('data-find-index') === String(clampedFindIndex);
      mark.classList.toggle('chat-find-current', active);
      if (active) current ??= mark;
    });
    current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [findOpen, clampedFindIndex, visibleFindMatches, turns]);
  useEffect(() => {
    setNodeChoice(null); setRewindTurn(null); setRewindNotice(null); setUndoAvailable(false);
    setTerminalOpen(false);
  }, [profile, sessionId]);
  const skillBackend = activeSession?.backend ?? activeBackendId;
  /** The plain refusal when this chat's backend cannot take attachments. */
  const attachmentsUnsupported = skillBackend && !CHAT_ATTACHMENT_BACKENDS.includes(skillBackend)
    ? chatAttachmentsUnsupportedMessage(skillBackend)
    : null;
  useEffect(() => setAttachNotice(null), [profile, sessionId, skillBackend]);
  const skillSessionId = sessionId && sessionId !== 'default' ? sessionId : undefined;
  const nodeSnapshot = useChatNodes(profile, skillBackend, isConnected, nodesRefreshKey);
  const centralNodeId = nodeSnapshot.nodes.find(node => node.role === 'central')?.nodeId;
  const chosenNode = nodeChoice?.profile === profile && nodeChoice.sessionId === sessionId ? nodeChoice.nodeId
    : activeSession?.nodeId ?? currentProfileInfo?.node_id ?? centralNodeId ?? '';
  const selectedNode = nodeSnapshot.nodes.find(node => node.nodeId === chosenNode);
  // Pending diff comments are keyed to the checkout identity
  // (profile/session/node): a switch drops them, a reconnect keeps them.
  const checkoutKey = `${profile}|${sessionId ?? ''}|${chosenNode ?? ''}`;
  const activeComments = pendingComments?.key === checkoutKey ? pendingComments.items : [];
  useEffect(() => {
    setPendingComments(null);
    setDiffOpen(false);
  }, [profile, sessionId, chosenNode]);
  const nodeReady = !nodeSnapshot.loading && !nodeSnapshot.error && !!(selectedNode?.eligible ?? selectedNode?.chatCapable);
  const accountLabelScope = JSON.stringify([profile, skillBackend, chosenNode]);
  const backendInstanceLabels = accountLabels?.scope === accountLabelScope ? accountLabels.labels : {};
  useEffect(() => {
    if (!activeSession?.backendInstance || !skillBackend || !chosenNode || !nodeReady) return;
    let cancelled = false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    setAccountLabels(null);
    gahApi.getChatAccounts(profile, skillBackend, chosenNode, controller.signal)
      .then(({ accounts }) => {
        if (!cancelled) setAccountLabels({ scope: accountLabelScope, labels: Object.fromEntries(accounts.map(account => [account.instance, account.label])) });
      })
      .catch(() => { if (!cancelled) setAccountLabels(null); })
      .finally(() => clearTimeout(timer));
    return () => { cancelled = true; clearTimeout(timer); controller.abort(); };
  }, [profile, skillBackend, chosenNode, nodeReady, accountLabelScope, activeSession?.backendInstance, reconnectSeq]);
  const remoteSession = !!activeSession && (!!currentProfileInfo?.remote || (!!activeSession.nodeId && activeSession.nodeId !== centralNodeId));
  const permissionMode = usePermissionModePicker({
    profile, session: activeSession ?? undefined, remote: remoteSession, disabled: !isConnected,
    onChanged: updated => setSessions(current => current.map(item => item.id === updated.id ? updated : item))
  });
  const showTerminal = terminalOpen && activeSession?.archivedAt === null && !remoteSession;
  const showPreview = previewOpen && !!activeSession && !remoteSession;
  const workspaceColumns = showTerminal && showPreview
    ? 'wide:grid-cols-[15rem_minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]'
    : showTerminal || showPreview
      ? 'wide:grid-cols-[15rem_minmax(0,1fr)_minmax(0,26rem)]'
      : 'wide:grid-cols-[15rem_minmax(0,1fr)]';
  const [skillBinding, setSkillBinding] = useState<SkillBindingSummary | null>(null);
  const [skillBindingChanging, setSkillBindingChanging] = useState(false);

  // Git strip data for active profile/project
  const [gitStatus, setGitStatus] = useState<{ branch: string; changes: { status: string; path: string }[]; cwd: string | null; readOnly?: boolean } | null>(null);
  const [gitIssues, setGitIssues] = useState<ChatIssueSummary[]>([]);
  const [gitPrs, setGitPrs] = useState<ChatPrSummary[]>([]);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [setupHookBanner, setSetupHookBanner] = useState<{ commands: string[]; running: boolean; output: string | null; status: string | null } | null>(null);
  const [prChecks, setPrChecks] = useState<ChatPrChecksSummary | null>(null);
  const [prChecksLoading, setPrChecksLoading] = useState(false);
  const [forkBusy, setForkBusy] = useState(false);
  // Guards loadGitData against a slow, superseded request overwriting a
  // newer profile/session selection's results (stale-response guard).
  const gitRequestIdRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setSkillBinding(null);
    if (!skillBackend) return;
    gahApi.getSkillBindings(profile, skillBackend, skillSessionId)
      .then((binding) => { if (!cancelled) setSkillBinding(binding); })
      .catch(() => { if (!cancelled) setSkillBinding(null); });
    return () => { cancelled = true; };
  }, [profile, skillBackend, skillSessionId, turns.length, reconnectSeq]);

  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([gahApi.getProfiles(), gahApi.getProjects()]).then(([local, catalog]) => {
      if (cancelled) return;
      setAvailableProfiles(previous => {
        const localProfiles = local.status === 'fulfilled' ? local.value : previous.filter(item => !item.remote);
        const projects = catalog.status === 'fulfilled'
          ? catalog.value.map(toChatProfile)
          : previous.filter(item => item.remote);
        return [...new Map([...localProfiles, ...projects].map(project => [project.name, project])).values()];
      });
    });
    return () => { cancelled = true; };
  }, [reconnectSeq, fleetChange]);

  const loadGitData = async () => {
    const requestId = ++gitRequestIdRef.current;
    const forSessionId = sessionId ?? undefined;
    setGitLoading(true);
    setGitError(null);
    try {
      // null sentinel on failure (not []) so a transient refresh error
      // doesn't overwrite last-known issues/PRs with an empty list.
      const [status, issuesResult, prsResult] = await Promise.all([
        gahApi.getGitStatus(profile, forSessionId, chosenNode || undefined),
        gahApi.getChatIssues(profile).then(({ issues }) => issues).catch((error) => {
          // Surface individual fetch errors to the UI
          if (gitRequestIdRef.current === requestId) {
            setGitError(`Failed to load issues: ${error instanceof Error ? error.message : String(error)}`);
          }
          return null;
        }),
        gahApi.getChatPrs(profile).then(({ prs }) => prs).catch((error) => {
          // Surface individual fetch errors to the UI
          if (gitRequestIdRef.current === requestId) {
            setGitError(`Failed to load PRs: ${error instanceof Error ? error.message : String(error)}`);
          }
          return null;
        })
      ]);
      if (gitRequestIdRef.current !== requestId) return;
      setGitStatus(status);
      if (issuesResult !== null) setGitIssues(issuesResult);
      if (prsResult !== null) setGitPrs(prsResult);
    } catch (error) {
      if (gitRequestIdRef.current !== requestId) return;
      setGitError(error instanceof Error ? error.message : String(error));
    } finally {
      if (gitRequestIdRef.current === requestId) setGitLoading(false);
    }
  };

  useEffect(() => {
    setGitStatus(null);
    setGitIssues([]);
    setGitPrs([]);
    setPrChecks(null);
    void loadGitData();
  }, [profile, sessionId, chosenNode]);
  useWsReconnectRefresh(() => { void loadGitData(); });

  useEffect(() => {
    if (!sessionId || remoteSession) {
      setSetupHookBanner(null);
      return;
    }
    let cancelled = false;
    gahApi.getWorkspaceConfig(profile)
      .then((cfg) => {
        if (cancelled) return;
        if (cfg.setup.length > 0 && cfg.policy === 'ask') {
          setSetupHookBanner({ commands: cfg.setup, running: false, output: null, status: null });
        } else {
          setSetupHookBanner(null);
        }
      })
      .catch(() => { if (!cancelled) setSetupHookBanner(null); });
    return () => { cancelled = true; };
  }, [profile, sessionId, remoteSession]);

  const runSessionSetupHook = async () => {
    if (!activeSession || !setupHookBanner || setupHookBanner.running) return;
    setSetupHookBanner((prev) => prev ? { ...prev, running: true, output: null, status: null } : prev);
    try {
      const result = await gahApi.runWorkspaceHook(profile, activeSession.id, 'setup');
      setSetupHookBanner((prev) => prev ? { ...prev, running: false, status: result.status, output: result.output } : prev);
    } catch (cause) {
      setSetupHookBanner((prev) => prev ? { ...prev, running: false, status: 'failed', output: cause instanceof Error ? cause.message : String(cause) } : prev);
    }
  };

  const handleSendPendingDiffComments = () => {
    if (activeComments.length === 0 || !isConnected || sendBlocked || turnBusy || !chatQuotedContext) return;
    const { block, included } = formatDiffComments(activeComments);
    if (!block || included === 0) return;
    const prompt = `Please address the ${included} inline diff review ${included === 1 ? 'comment' : 'comments'} attached below.`;
    const requestId = generateRequestId();
    setTurns((prev) => [...prev, { role: 'user', text: `${prompt}\n\n${block}` }]);
    setPendingRequest({ id: requestId, profile, nodeId: chosenNode, nodeName: selectedNode?.displayName });
    const sent = sendMessage({
      type: 'manager.chat.send',
      requestId,
      profile,
      nodeId: chosenNode,
      message: prompt,
      quotedContext: block,
      ...(sessionId ? { sessionId } : {})
    });
    const { remaining, notice } = afterSend(activeComments, included, sent, undefined);
    setPendingComments(remaining.length ? { key: checkoutKey, items: remaining } : null);
    if (notice) setTurns((prev) => [...prev, { role: 'system', text: notice }]);
  };

  const loadPrChecks = () => {
    if (!sessionId || remoteSession) {
      setPrChecks(null);
      return;
    }
    const forProfile = profile;
    const forSession = sessionId;
    setPrChecksLoading(true);
    gahApi.getGitPrChecks(forProfile, forSession)
      .then((summary) => {
        if (activeProfileRef.current === forProfile) setPrChecks(summary);
      })
      .catch(() => {
        if (activeProfileRef.current === forProfile) setPrChecks(null);
      })
      .finally(() => {
        if (activeProfileRef.current === forProfile) setPrChecksLoading(false);
      });
  };
  useEffect(() => { loadPrChecks(); }, [profile, sessionId, remoteSession, reconnectSeq]);

  const compareSiblings = useMemo(() => {
    const groupId = activeSession?.compareGroupId;
    if (!groupId) return [];
    return sessions.filter((s) => s.compareGroupId === groupId && s.outcome === 'live');
  }, [sessions, activeSession?.compareGroupId]);

  const handleTogglePin = async (targetSessionId: string, pinned: boolean) => {
    try {
      await gahApi.updateChatSession(profile, targetSessionId, { pinned });
      refreshSessions(profile);
    } catch (error) {
      setTurns((prev) => [...prev, { role: 'error', text: `Failed to update pin: ${error instanceof Error ? error.message : String(error)}` }]);
    }
  };

  const handleForkSession = async (upToTurn?: number) => {
    if (!activeSession || activeSession.archivedAt !== null || remoteSession || forkBusy) return;
    setForkBusy(true);
    try {
      const forked = await gahApi.forkChatSession(profile, activeSession.id, upToTurn ? { upToTurn } : {});
      refreshSessions(profile);
      setSessionId(forked.id);
    } catch (error) {
      setTurns((prev) => [...prev, { role: 'error', text: `Failed to fork chat: ${error instanceof Error ? error.message : String(error)}` }]);
    } finally {
      setForkBusy(false);
    }
  };

  const handleSendFailingCheck = (check: ChatPrCheckItem, prNumber: number | null) => {
    if (!isConnected || sendBlocked || turnBusy) return;
    const prompt = `CI check "${check.name}"${check.workflow ? ` (${check.workflow})` : ''} failed on ${prNumber ? `PR #${prNumber}` : 'this branch'}${check.url ? ` (${check.url})` : ''}. Inspect the failure, fix the root cause, and verify locally.`;
    const requestId = generateRequestId();
    setTurns((prev) => [...prev, { role: 'user', text: prompt }]);
    setPendingRequest({ id: requestId, profile, nodeId: chosenNode, nodeName: selectedNode?.displayName });
    sendMessage({
      type: 'manager.chat.send',
      requestId,
      profile,
      nodeId: chosenNode,
      message: prompt,
      ...(sessionId ? { sessionId } : {})
    });
  };
  const refreshSessions = (forProfile: string) => {
    gahApi
      .getChatSessions(forProfile)
      .then(({ sessions: fetched }) => {
        if (activeProfileRef.current !== forProfile) return;
        setSessions(fetched);
        setSessionsError(false);
        setSessionsLoaded(true);
      })
      .catch(() => {
        // #1002: a transient fetch failure must not wipe the rail — that made
        // every session "disappear" on a blip. Keep the last known list and
        // surface the failure instead of silently emptying.
        if (activeProfileRef.current === forProfile) setSessionsError(true);
      });
  };

  useAutoRefresh(() => refreshSessions(profile), 5_000);
  useWsReconnectRefresh(() => refreshSessions(profile));
  // #865: Hermes pushes usage_update per turn, so the context meter is
  // polled independently of the models/reasoning-effort list (which only
  // refreshes on explicit profile/backend/model changes) to stay live
  // through an ongoing conversation. Only the default (non-session)
  // conversation shows the meter, so skip the request while a session owns
  // the composer settings.
  useAutoRefresh(() => {
    if (activeSession || !skillBackend || !chosenNode || !nodeReady) return;
    const requestedProfile = profile;
    gahApi.getManagerChatModelsForBackend(profile, skillBackend, chosenNode)
      .then(({ contextUsage: usage }) => {
        if (activeProfileRef.current === requestedProfile) setContextUsage(usage ?? null);
      })
      .catch(() => {});
  }, 5_000);

  useEffect(() => {
    const pendingSession = pendingSessionRef.current;
    pendingSessionRef.current = null;
    setPendingMessageTarget(null);
    setSessions([]);
    setSessionsLoaded(false);
    setStorage(null);
    setSelectedSessionIds(new Set());
    if (selection.profile !== profile || pendingSession !== null) setSessionId(pendingSession);
    refreshSessions(profile);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile]);
  // After the [profile] effect, so a conversation opened in another project wins over its reset.
  useEffect(() => {
    if (!chatRequest) return;
    setSelection({ profile: chatRequest.profile, sessionId: chatRequest.sessionId });
    // A context action (#1593) may carry the conversation's first turn; it is
    // sent once that conversation's history has loaded (see the pending-intro
    // effect below `sendBlocked`).
    pendingIntroRef.current = chatRequest.message != null
      ? { profile: chatRequest.profile, sessionId: chatRequest.sessionId, message: chatRequest.message }
      : null;
    refreshSessions(chatRequest.profile);
    clearChatRequest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatRequest, clearChatRequest]);

  const refreshStorage = async (forProfile = profile) => {
    setStorageLoading(true);
    try {
      const result = await gahApi.getChatStorage(forProfile);
      if (activeProfileRef.current !== forProfile) return;
      setStorage(result);
      setStorageError(null);
    } catch (error) {
      if (activeProfileRef.current === forProfile) {
        setStorageError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (activeProfileRef.current === forProfile) setStorageLoading(false);
    }
  };

  useEffect(() => {
    if (storageOpen) void refreshStorage(profile);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageOpen, profile, reconnectSeq]);

  // Restore history on mount, on profile change, on session change, and
  // after a reconnect -- otherwise leaving the page (or a dropped
  // connection) silently loses the conversation even though the server
  // keeps it.
  useEffect(() => {
    setHistoryLoaded(false);
    renderedHistoryRef.current = null;
    targetAppliedRef.current = false;
    setTurns([]);
    setPendingRequest(null);
    setRemoteTurnBusy(false);
    setStreaming(null);
    setLiveTools({});
    setSessionTasks([]);
    setInteractionMode('build');
    setPermission(null);
    setPreview(null);
    setPreviewOpen(false);
    setPreviewPortDraft('');
    setDiffOpen(false);
    steeringRequestIds.current.clear();
    if (sessionId && sessionId !== DEFAULT_CONVERSATION_ID) {
      gahApi
        .getChatPreview(profile, sessionId)
        .then(({ preview }) => { if (activeProfileRef.current === profile) setPreview(preview); })
        .catch(() => {});
    }
    lastAppliedSeqRef.current = 0;
    if (!isConnected) return;
    const requestId = generateRequestId();
    historyRequestId.current = requestId;
    sendMessage({
      type: 'manager.chat.historyRequest',
      requestId,
      profile,
      ...(sessionId ? { sessionId } : {})
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, sessionId, isConnected, reconnectSeq]);

  useEffect(() => {
    let cancelled = false;
    setActiveBackendId(null);
    setAvailableBackends([]);
    setCommands([]);
    setModels([]);
    setCurrentModelId(null);
    setReasoningEfforts([]);
    setCurrentReasoningEffortId(null);
    setContextUsage(null);
    setModelsLoaded(false);
    setModelChanging(false);
    gahApi
      .getManagerChatSettings()
      .then((settings) => {
        const backendId = settings.profileOverrides[profile] ?? settings.defaultBackend;
        if (!cancelled) {
          setAvailableBackends(settings.availableBackends);
          setActiveBackendId(backendId);
        }
      })
      .catch(() => { if (!cancelled) setActiveBackendId(null); });
    return () => { cancelled = true; };
  }, [profile, reconnectSeq]);

  useEffect(() => {
    let cancelled = false;
    setCommands([]);
    setModels([]);
    setCurrentModelId(null);
    setModelsLoaded(false);
    setReasoningEfforts([]);
    setCurrentReasoningEffortId(null);
    setContextUsage(null);
    if (!chosenNode || !nodeReady || !skillBackend) return;
    // Real commands from the active backend's own registry (e.g. Hermes's
    // live ACP available-commands push) -- not something GAH invents. Fetched
    // eagerly so the "/" palette has data the moment the user types it;
    // this also happens to be what warms up the backend's session.
    gahApi
      .getManagerChatCommands(profile, chosenNode || undefined)
      .then(({ commands }) => { if (!cancelled) setCommands(commands); })
      .catch(() => { if (!cancelled) setCommands([]); });
    // Real selectable models and reasoning efforts from the backend's own
    // ACP session state. Empty means no corresponding picker renders.
    gahApi
      .getManagerChatModelsForBackend(profile, skillBackend, chosenNode)
      .then(({ models, currentModelId, reasoningEfforts: advertisedEfforts, currentReasoningEffortId: effortId, contextUsage: usage }) => {
        if (!cancelled) {
          setModels(models);
          setCurrentModelId(currentModelId);
          setReasoningEfforts(advertisedEfforts ?? []);
          setCurrentReasoningEffortId(effortId ?? null);
          setContextUsage(usage ?? null);
          setModelsLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setModels([]);
          setCurrentModelId(null);
          setReasoningEfforts([]);
          setCurrentReasoningEffortId(null);
          setContextUsage(null);
          setModelsLoaded(true);
        }
      });
    return () => { cancelled = true; };
  }, [profile, reconnectSeq, chosenNode, nodeReady, skillBackend]);

  // Session-scoped model list: when a session is active, the composer's
  // provider picker needs that session's backend models, and changes go to
  // the session record (not the profile-wide default).
  const [sessionModels, setSessionModels] = useState<ManagerModelInfo[]>([]);
  const [sessionModelsLoaded, setSessionModelsLoaded] = useState(false);
  const [sessionEfforts, setSessionEfforts] = useState<ManagerReasoningEffortInfo[]>([]);
  const [sessionSelectionChanging, setSessionSelectionChanging] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setSessionModels([]);
    setSessionModelsLoaded(false);
    setSessionEfforts([]);
    if (!activeSession || !isConnected || !chosenNode || !nodeReady) return;
    gahApi
      .getManagerChatModelsForBackend(profile, activeSession.backend, chosenNode || undefined, activeSession.backendInstance)
      .then(({ models, reasoningEfforts: advertisedEfforts }) => {
        if (!cancelled) {
          setSessionModels(models);
          setSessionModelsLoaded(true);
          setSessionEfforts(advertisedEfforts ?? []);
        }
      })
      .catch(() => { if (!cancelled) { setSessionModels([]); setSessionModelsLoaded(true); } });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, sessionId, activeSession?.backend, activeSession?.backendInstance, isConnected, reconnectSeq, chosenNode, nodeReady]);

  /** Composer provider picker, session variant: one PATCH carries the full
   *  desired selection. A backend switch resets model + effort (the picker
   *  sends null for them), matching the old select semantics — same
   *  worktree, next turn on the new provider's defaults. */
  const applySessionSelection = async (next: ProviderSelection) => {
    if (!activeSession) return;
    const backendChanged = next.backendId !== activeSession.backend;
    const modelChanged = (next.modelId ?? null) !== (activeSession.model ?? null);
    const effortChanged = (next.reasoningEffortId ?? null) !== (activeSession.reasoningEffort ?? null);
    if (!backendChanged && !modelChanged && !effortChanged) return;
    setSessionSelectionChanging(true);
    try {
      await gahApi.updateChatSession(profile, activeSession.id, {
        ...(backendChanged ? { backend: next.backendId } : {}),
        ...(backendChanged ? { backendInstance: null } : {}),
        model: next.modelId,
        reasoningEffort: next.reasoningEffortId
      });
      refreshSessions(profile);
    } catch (err) {
      setTurns((prev) => [...prev, { role: 'error', text: `Failed to switch session provider: ${err instanceof Error ? err.message : String(err)}` }]);
    } finally {
      setSessionSelectionChanging(false);
    }
  };

  const handleModelChange = async (modelId: string) => {
    setModelChanging(true);
    const requestedProfile = profile;
    try {
      await gahApi.setManagerChatModel(requestedProfile, modelId, chosenNode || undefined);
      const summary = await gahApi.getManagerChatModels(requestedProfile, chosenNode || undefined);
      if (activeProfileRef.current === requestedProfile) {
        setModels(summary.models);
        setCurrentModelId(summary.currentModelId);
        setReasoningEfforts(summary.reasoningEfforts ?? []);
        setCurrentReasoningEffortId(summary.currentReasoningEffortId ?? null);
        setContextUsage(summary.contextUsage ?? null);
      }
    } catch (err) {
      if (activeProfileRef.current === requestedProfile) {
        setTurns((prev) => [...prev, { role: 'error', text: `Failed to switch model: ${err instanceof Error ? err.message : String(err)}` }]);
      }
    } finally {
      if (activeProfileRef.current === requestedProfile) setModelChanging(false);
    }
  };

  const handleReasoningEffortChange = async (effortId: string) => {
    if (turnBusy) return;
    setReasoningEffortChanging(true);
    const requestedProfile = profile;
    try {
      await gahApi.setManagerChatReasoningEffort(requestedProfile, effortId, chosenNode || undefined);
      if (activeProfileRef.current === requestedProfile) setCurrentReasoningEffortId(effortId);
    } catch (err) {
      if (activeProfileRef.current === requestedProfile) {
        setTurns((prev) => [...prev, { role: 'error', text: `Failed to switch reasoning effort: ${err instanceof Error ? err.message : String(err)}` }]);
      }
    } finally {
      if (activeProfileRef.current === requestedProfile) setReasoningEffortChanging(false);
    }
  };

  useEffect(() => {
    // Process every not-yet-consumed message in order. React can batch
    // several websocket frames into one render, so only looking at the last
    // message would silently drop intermediate chunk fragments.
    const batch = messages.filter(({ id }) => id > processedMessageIdRef.current);
    if (batch.length === 0) return;
    processedMessageIdRef.current = batch.at(-1)!.id;

    for (const { message: last } of batch) {
      // Generic errors carry no profile/session fields. Match known steering
      // request ids before applying the conversation-scoping guard below.
      if (last.type === 'error' && steeringRequestIds.current.delete(last.requestId)) {
        setTurns((prev) => [
          ...prev.filter((turn) => turn.steeringRequestId !== last.requestId),
          { role: 'error', text: `Steering failed: ${last.error}` }
        ]);
        continue;
      }

      // Session-scoped messages must match the conversation being rendered;
      // messages without a sessionId belong to the default conversation.
      const messageProfile = 'profile' in last ? last.profile : undefined;
      const messageSession = 'sessionId' in last ? last.sessionId : undefined;
      const sameConversation =
        messageProfile === profile
        && (messageSession ?? undefined) === (sessionId ?? undefined);
      if (!sameConversation) continue;

      if (last.type === 'manager.chat.history' && last.requestId === historyRequestId.current) {
        const restored = last.turns.map(fromServerTurn);
        setTurns(restored);
        renderedHistoryRef.current = { profile: last.profile, sessionId: 'sessionId' in last ? (last.sessionId ?? null) : null };
        setHistoryLoaded(true);
        // Reconcile restored chips against the authoritative transcript:
        // attachments the server shows on a logged user turn were really
        // sent -- a restored draft copy of them comes back off the composer.
        const loggedAttachmentIds = new Set(restored.flatMap((turn) => turn.attachments?.map((attachment) => attachment.id) ?? []));
        if (loggedAttachmentIds.size > 0) {
          setPendingAttachments((current) => current.filter((pending) => !(pending.attachment && loggedAttachmentIds.has(pending.attachment.id))));
          for (const [requestId, attachments] of sentAttachmentsRef.current) {
            if (attachments.every((attachment) => loggedAttachmentIds.has(attachment.id))) {
              sentAttachmentsRef.current.delete(requestId);
            }
          }
        }
        // #1002: reconcile live tool cards against what the log durably
        // persisted. Cards whose toolCallId is back in the restored turns are
        // dropped — the transcript now owns them; anything still live (e.g. a
        // tool event from a turn that just ended before its fold landed) stays
        // visible rather than vanishing at the turn boundary.
        const covered = new Set<string>();
        for (const t of restored) {
          if (t.role === 'tool' && t.tool) covered.add(t.tool.toolCallId);
        }
        setLiveTools((prev) => {
          const next: typeof prev = {};
          for (const [id, tool] of Object.entries(prev)) {
            if (!covered.has(id)) next[id] = tool;
          }
          return next;
        });
        // #1001: only drop the pending request once the server reports no
        // turn in flight. A mid-turn history resync (reconnect, updated push,
        // session switch) previously nulled pendingRequest while the turn was
        // still running, so the turn's terminal reply could never match again
        // and Stop left the panel busy forever.
        if (!last.streaming) setPendingRequest(null);
        lastAppliedSeqRef.current = Math.max(lastAppliedSeqRef.current, last.cursor);
        setStreaming(last.streaming?.partialText ? { turn: last.streaming.turn, text: last.streaming.partialText } : null);
        setRemoteTurnBusy(Boolean(last.streaming));
        setUndoAvailable(last.rewind?.undo ?? false);
        setSessionTasks(last.tasks ?? []);
        setPermission(last.permission ? {
          permissionId: last.permission.permissionId,
          title: last.permission.title,
          options: last.permission.options,
          locations: last.permission.locations
        } : null);
        continue;
      }

      if (last.type === 'manager.chat.updated') {
        // #960: with our own turn in flight (pendingRequest set), an updated
        // for a *different* requestId belongs to another client — resyncing
        // here would prematurely resolve our busy state. When no request is
        // pending (reconnect mid-turn, foreign turn) resync unconditionally:
        // history is authoritative and reports the live streaming turn, and
        // #1001 keeps pendingRequest alive across that resync so the turn's
        // terminal reply/update still resolves cleanly.
        if (pendingRequest && last.requestId !== pendingRequest.id) continue;
        setRemoteTurnBusy(true);
        const requestId = generateRequestId();
        historyRequestId.current = requestId;
        sendMessage({
          type: 'manager.chat.historyRequest',
          requestId,
          profile,
          ...(sessionId ? { sessionId } : {})
        });
        continue;
      }

      // Live chunk tee (#959). Dedupe by seq: chunks at or below what we've
      // already applied are already part of the rendered transcript (history
      // refetch mid-turn restores the partial text plus its cursor).
      if (last.type === 'manager.chat.chunk') {
        if (last.seq <= lastAppliedSeqRef.current) continue;
        lastAppliedSeqRef.current = last.seq;
        setStreaming((prev) => (prev && prev.turn === last.turn
          ? { turn: last.turn, text: prev.text + last.text }
          : { turn: last.turn, text: last.text }));
        setRemoteTurnBusy(true);
        continue;
      }

      // Slice 3: structured tool-call activity. Latest status per toolCallId
      // wins; the cards live under the streaming bubble until the turn ends.
      if (last.type === 'manager.chat.toolCall') {
        setLiveTools((prev) => ({
          ...prev,
          [last.toolCallId]: {
            toolCallId: last.toolCallId,
            name: last.name,
            title: last.title,
            kind: last.kind,
            status: last.status,
            locations: last.locations,
            summary: last.summary
          }
        }));
        setRemoteTurnBusy(true);
        continue;
      }

      // Provider-neutral agent task-list snapshot (#1403).
      if (last.type === 'manager.chat.tasks') {
        setSessionTasks(last.tasks);
        continue;
      }

      // Slice 3: a permission request blocks the turn until answered.
      if (last.type === 'manager.chat.permission') {
        setPermission({
          permissionId: last.permissionId,
          title: last.title,
          options: last.options,
          locations: last.locations
        });
        setRemoteTurnBusy(true);
        continue;
      }

      if (last.type === 'manager.chat.steered') {
        steeringRequestIds.current.delete(last.requestId);
        continue;
      }

      // WP3: preview went live for this session (manual set or
      // auto-detected dev-server port from tool output mid-turn). The
      // conversation guard above already matched profile+sessionId.
      if (last.type === 'manager.chat.preview') {
        setPreview({
          profile: last.profile,
          sessionId: last.sessionId,
          devPort: last.devPort,
          listenPort: last.listenPort,
          url: last.url
        });
        continue;
      }

      if (!pendingRequest || pendingRequest.profile !== profile) continue;
      if (!('requestId' in last) || last.requestId !== pendingRequest.id) continue;
      if (processedRequestIds.current.has(pendingRequest.id)) continue;
      processedRequestIds.current.add(pendingRequest.id);

      if (last.type === 'manager.chat.reply') {
        sentAttachmentsRef.current.delete(last.requestId);
        setStreaming(null);
        setPermission(null);
        // #1002: tool cards survive the turn boundary. Clearing them here
        // made every tool call vanish at the moment its turn completed; the
        // manager.chat.updated→history refetch below restores the persisted
        // tool turns, and rendering dedupes live vs restored by toolCallId.
        setRemoteTurnBusy(false);
        setPendingRequest(null);
        if (!last.cancelled) {
          setTurns((prev) => [...prev, {
            role: 'assistant',
            text: last.reply,
            backend: last.backend,
            model: last.model,
            nodeId: last.nodeId ?? pendingRequest.nodeId,
            nodeName: last.nodeName ?? (last.nodeId && last.nodeId !== pendingRequest.nodeId ? undefined : pendingRequest.nodeName),
            usage: last.usage,
            ...(last.interactionMode ? { interactionMode: last.interactionMode } : {})
          }]);
        }
      } else if (last.type === 'error') {
        setStreaming(null);
        setPermission(null);
        setRemoteTurnBusy(false);
        setPendingRequest(null);
        setTurns((prev) => [...prev, { role: 'error', text: last.error }]);
        // A send that failed before the prompt was logged never consumed
        // its attachments: put them back on the composer. If the failure
        // came after logging, the history reconcile below removes them
        // again as soon as the refetch shows the sent turn.
        const undelivered = sentAttachmentsRef.current.get(last.requestId);
        sentAttachmentsRef.current.delete(last.requestId);
        if (undelivered && undelivered.length > 0) {
          const attachmentIds = new Set(undelivered.map((attachment) => attachment.id));
          setPendingAttachments((current) => [
            ...current.filter((pending) => !(pending.attachment && attachmentIds.has(pending.attachment.id))),
            ...undelivered.map((attachment) => ({
              key: `restored-${attachment.id}`,
              origin: { profile, sessionId: sessionId ?? 'default' },
              previewUrl: null,
              status: 'ready' as const,
              attachment
            }))
          ]);
        }
      }
    }
  }, [messages, pendingRequest, profile, sessionId]);

  const turnBusy = pendingRequest !== null || remoteTurnBusy || streaming !== null;
  const canRewind = !!activeSession && activeSession.archivedAt === null && !activeSession.remoteWorkspace;
  const sendBlocked = !historyLoaded || (!turnBusy && !nodeReady);
  const readyAttachments = pendingAttachments.filter(
    (pending): pending is PendingAttachment & { attachment: ChatAttachment } => pending.status === 'ready' && !!pending.attachment
  );
  const attachmentsUploading = pendingAttachments.some((pending) => pending.status === 'uploading');
  const attachmentsFailed = pendingAttachments.some((pending) => pending.status === 'failed');
  // A send waits for every upload (ready or failed); a failed chip must be
  // removed first. Steering has no attachment channel, so attachments also
  // block sending into a running turn.
  const attachmentSendBlocked = attachmentsUploading || attachmentsFailed || (turnBusy && readyAttachments.length > 0)
    || (attachmentsUnsupported !== null && readyAttachments.length > 0);

  // The stashed first turn goes out only when the requested conversation is
  // the one on screen, its history has loaded, and no turn is in flight —
  // the same guard the composer's send button uses. Anything else drops it.
  useEffect(() => {
    const intro = pendingIntroRef.current;
    if (!intro || sendBlocked || turnBusy) return;
    if (intro.profile !== profile || intro.sessionId !== sessionId) return;
    pendingIntroRef.current = null;
    const requestId = generateRequestId();
    setTurns((prev) => [...prev, { role: 'user', text: intro.message }]);
    setPendingRequest({ id: requestId, profile, nodeId: chosenNode, nodeName: selectedNode?.displayName });
    sendMessage({
      type: 'manager.chat.send',
      requestId,
      profile,
      nodeId: chosenNode,
      message: intro.message,
      sessionId
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendBlocked, turnBusy, profile, sessionId]);

  const refreshSkillBinding = async () => {
    if (!skillBackend) return;
    setSkillBinding(await gahApi.getSkillBindings(profile, skillBackend, skillSessionId));
  };

  const handleSkillToggle = async (id: string) => {
    if (!skillBackend || !skillBinding || turnBusy) return;
    const selected = skillBinding.selectedIds.includes(id)
      ? skillBinding.selectedIds.filter((current) => current !== id)
      : [...skillBinding.selectedIds, id];
    const previous = skillBinding;
    setSkillBinding({ ...skillBinding, source: skillSessionId ? 'session' : 'profile', selectedIds: selected });
    setSkillBindingChanging(true);
    try {
      await gahApi.setSkillBindings({ profile, backend: skillBackend, sessionId: skillSessionId, skillIds: selected });
      await refreshSkillBinding();
    } catch (error) {
      setSkillBinding(previous);
      setTurns((current) => [...current, { role: 'error', text: `Failed to update skills: ${error instanceof Error ? error.message : String(error)}` }]);
    } finally {
      setSkillBindingChanging(false);
    }
  };

  const handleSkillInherit = async () => {
    if (!skillBackend || turnBusy) return;
    setSkillBindingChanging(true);
    try {
      await gahApi.inheritSkillBindings({ profile, backend: skillBackend, sessionId: skillSessionId });
      await refreshSkillBinding();
    } catch (error) {
      setTurns((current) => [...current, { role: 'error', text: `Failed to restore default skills: ${error instanceof Error ? error.message : String(error)}` }]);
    } finally {
      setSkillBindingChanging(false);
    }
  };

  const handleBackendChange = async (backendId: string) => {
    // #945 AC5: never apply mid-turn -- it would misattribute the in-flight
    // reply. The picker is disabled while a turn is in flight, and this guard
    // is the belt-and-suspenders.
    if (turnBusy) return;
    setBackendChanging(true);
    const requestedProfile = profile;
    try {
      await gahApi.setManagerChatBackend(requestedProfile, backendId);
      if (activeProfileRef.current === requestedProfile) {
        setActiveBackendId(backendId);
        setModelsLoaded(false);
        setReasoningEfforts([]);
        setCurrentReasoningEffortId(null);

      }
    } catch (err) {
      if (activeProfileRef.current === requestedProfile) {
        setTurns((prev) => [...prev, { role: 'error', text: `Failed to switch harness: ${err instanceof Error ? err.message : String(err)}` }]);
      }
    } finally {
      if (activeProfileRef.current === requestedProfile) setBackendChanging(false);
    }
  };

  useEffect(() => {
    // Explicit navigation (a rail search hit) takes priority over the
    // scroll-to-bottom that follows every transcript update, through the
    // render that applies and clears the target.
    if (pendingMessageTarget) return;
    if (targetAppliedRef.current) {
      targetAppliedRef.current = false;
      return;
    }
    scrollAnchorRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns, turnBusy, pendingMessageTarget]);

  /** Composer provider picker, profile variant: drives the profile-level
   *  settings. A favorite can carry
   *  backend + model + effort, so a backend switch is followed by the
   *  pinned model/effort when the favorite specified them. */
  const applyProfileSelection = async (next: ProviderSelection) => {
    if (turnBusy) return;
    const backendChanged = next.backendId !== activeBackendId;
    if (backendChanged) {
      await handleBackendChange(next.backendId);
      if (next.modelId) await handleModelChange(next.modelId);
      if (next.reasoningEffortId) await handleReasoningEffortChange(next.reasoningEffortId);
      return;
    }
    if (next.modelId && next.modelId !== currentModelId) await handleModelChange(next.modelId);
    if (next.reasoningEffortId && next.reasoningEffortId !== currentReasoningEffortId) {
      await handleReasoningEffortChange(next.reasoningEffortId);
    }
  };

  /** Which conversation the composer's pill controls: the active session
   *  carries its own backend/model/effort; the default conversation drives
   *  the profile-level settings. */
  const composerPicker: ProviderPickerProps | null = (() => {
    if (availableBackends.length === 0) return null;
    if (activeSession) {
      if (activeSession.archivedAt !== null) return null;
      return {
        variant: 'session',
        backends: availableBackends,
        selectedBackendId: activeSession.backend,
        selectedInstanceLabel: activeSession.backendInstance ? backendInstanceLabels[activeSession.backendInstance] ?? activeSession.backendInstance : undefined,
        models: sessionModels,
        currentModelId: activeSession.model,
        reasoningEfforts: sessionEfforts,
        currentReasoningEffortId: activeSession.reasoningEffort,
        modelsLoaded: sessionModelsLoaded,
        busy: turnBusy || !nodeReady || sessionSelectionChanging,
        catalog: {
          profile,
          ...(chosenNode ? { nodeId: chosenNode } : {}),
          ...(activeSession.backendInstance ? {
            instance: {
              backendId: activeSession.backend,
              id: activeSession.backendInstance,
              label: backendInstanceLabels[activeSession.backendInstance] ?? activeSession.backendInstance
            }
          } : {})
        },
        onSelect: applySessionSelection
      };
    }
    if (!activeBackendId) return null;
    return {
      variant: 'profile',
      backends: availableBackends,
      selectedBackendId: activeBackendId,
      models,
      currentModelId,
      reasoningEfforts,
      currentReasoningEffortId,
      modelsLoaded,
      busy: turnBusy || !nodeReady || backendChanging || modelChanging || reasoningEffortChanging,
      catalog: { profile, ...(chosenNode ? { nodeId: chosenNode } : {}) },
      onSelect: applyProfileSelection
    };
  })();

  // "/" palette: matches commands by prefix against whatever's typed after
  // the leading slash, only while the draft is exactly a slash-command in
  // progress (not once the user has moved on to a space-separated arg or a
  // second word).
  const paletteQuery = /^\/([a-zA-Z0-9_-]*)$/.exec(draft)?.[1];
  const paletteMatches = useMemo(() => {
    if (paletteQuery === undefined) return [];
    return commands.filter((cmd) => cmd.name.startsWith(paletteQuery.toLowerCase()));
  }, [commands, paletteQuery]);

  useEffect(() => {
    setPaletteOpen(paletteQuery !== undefined && paletteMatches.length > 0);
    setPaletteIndex(0);
  }, [paletteQuery, paletteMatches.length]);

  const applyPaletteSelection = (cmd: ManagerCommandInfo) => {
    setDraft(`/${cmd.name} `);
    setPaletteOpen(false);
    inputRef.current?.focus();
  };

  const sendImmediatePrompt = (text: string, modeOverride?: ChatInteractionMode) => {
    const trimmed = text.trim();
    if (!trimmed || sendBlocked || turnBusy) return;
    const effectiveMode = modeOverride ?? interactionMode;
    const requestId = generateRequestId();
    setTurns((prev) => [...prev, {
      role: 'user',
      text: trimmed,
      ...(effectiveMode === 'plan' ? { interactionMode: 'plan' as const } : {})
    }]);
    setPendingRequest({ id: requestId, profile, nodeId: chosenNode, nodeName: selectedNode?.displayName });
    sendMessage({
      type: 'manager.chat.send',
      requestId,
      profile,
      nodeId: chosenNode,
      message: trimmed,
      ...(sessionId ? { sessionId } : {}),
      ...(effectiveMode === 'plan' ? { interactionMode: 'plan' as const } : {})
    });
  };

  const handleQueueDraft = () => {
    const text = draft.trim();
    if (!text || !isConnected || sendBlocked) return;
    const key = conversationQueueKey;
    setMessageQueueByConv((prev) => ({
      ...prev,
      [key]: enqueueMessage(prev[key] ?? [], text, interactionMode)
    }));
    setDraft('');
    setPaletteOpen(false);
  };

  // Auto-drain the active conversation's queued messages sequentially once the
  // current turn finishes (unless paused by a manual Stop).
  useEffect(() => {
    if (turnBusy || sendBlocked || !isConnected || activeQueuePaused || activeQueue.length === 0) return;
    const { next, rest } = dequeueNextMessage(activeQueue);
    if (!next) return;
    const key = conversationQueueKey;
    setMessageQueueByConv((prev) => ({ ...prev, [key]: rest }));
    sendImmediatePrompt(next.text, next.mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnBusy, sendBlocked, isConnected, activeQueuePaused, activeQueue, conversationQueueKey]);

  const handleSend = () => {
    const text = draft.trim();
    if ((!text && readyAttachments.length === 0) || sendBlocked || attachmentSendBlocked) return;
    // The embed view's ordinary chat carries the resolved GitLab page
    // context (#1593): the same project/kind/iid/ref/path the seeded
    // issue/MR chats carry, as the opening block of the first outgoing
    // turn (and the first turn after a context update). The composed text
    // is what the transcript and the server both see.
    let message = text;
    if (gitlabContext !== null) {
      const signature = embedContextSignature(gitlabContext);
      if (deliveredContextRef.current !== signature) {
        message = `${embedContextPreamble(gitlabContext)}\n\n${text}`;
        deliveredContextRef.current = signature;
      }
    }
    // Pending diff comments travel as quoted context on a send: the server
    // frames the block for the agent and titles a new session from the draft
    // alone. A slash command (checked on the draft, before any preamble), a
    // steer into a running turn, and a server without quotedContext carry none.
    const withheld = text.startsWith('/') ? 'command' : turnBusy ? 'steer' : !chatQuotedContext ? 'server' : undefined;
    const { block, included } = withheld ? { block: '', included: 0 } : formatDiffComments(activeComments);
    const shown = block ? `${message}\n\n${block}` : message;
    const requestId = generateRequestId();
    const sentAttachments = readyAttachments.map((pending) => pending.attachment);
    if (sentAttachments.length > 0) {
      // Remember them until the reply settles: a failure before the server
      // logs the prompt restores the chips (and their uploads) to the draft.
      sentAttachmentsRef.current.set(requestId, sentAttachments);
    }
    setTurns((prev) => [...prev, {
      role: 'user',
      text: shown,
      ...(sentAttachments.length > 0 ? { attachments: sentAttachments } : {}),
      ...(turnBusy ? { steeringRequestId: requestId } : {}),
      ...(!turnBusy && interactionMode === 'plan' ? { interactionMode: 'plan' as const } : {})
    }]);
    setDraft('');
    setRewindNotice(null);
    // The uploaded files are now the turn's: drop the pending chips (and
    // their local preview URLs) — the transcript carries the descriptors.
    for (const pending of pendingAttachments) {
      if (pending.previewUrl) URL.revokeObjectURL(pending.previewUrl);
    }
    setPendingAttachments([]);
    setPaletteOpen(false);
    let sent: boolean;
    if (turnBusy) {
      steeringRequestIds.current.add(requestId);
      sent = sendMessage({
        type: 'manager.chat.steer',
        requestId,
        profile,
        message,
        ...(sessionId ? { sessionId } : {})
      });
    } else {
      setPendingRequest({ id: requestId, profile, nodeId: chosenNode, nodeName: selectedNode?.displayName });
      sent = sendMessage({
        type: 'manager.chat.send',
        requestId,
        profile,
        nodeId: chosenNode,
        message,
        ...(block ? { quotedContext: block } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(interactionMode === 'plan' ? { interactionMode: 'plan' as const } : {}),
        ...(sentAttachments.length > 0 ? { attachments: sentAttachments.map((attachment) => attachment.id) } : {})
      });
    }
    // Only comments that went out on an enqueued message are cleared; the
    // rest stay pending and the user is told.
    const { remaining, notice } = afterSend(activeComments, included, sent, withheld);
    if (remaining.length !== activeComments.length) setPendingComments(remaining.length ? { key: checkoutKey, items: remaining } : null);
    if (notice) setTurns((prev) => [...prev, { role: 'system', text: notice }]);
  };

  const handleCancel = () => {
    if (!turnBusy) return;
    if (activeQueue.length > 0) {
      setQueuePausedByConv((prev) => ({ ...prev, [conversationQueueKey]: true }));
    }
    const requestId = generateRequestId();
    sendMessage({
      type: 'manager.chat.cancel',
      requestId,
      profile,
      ...(sessionId ? { sessionId } : {})
    });
  };

  /** Slice 3: answer the live permission request; the blocked turn resumes
   * (allow) or unwinds (reject) server-side. */
  const handlePermissionRespond = (optionId: string) => {
    if (!permission) return;
    const requestId = generateRequestId();
    sendMessage({
      type: 'manager.chat.permission.respond',
      requestId,
      profile,
      ...(sessionId ? { sessionId } : {}),
      permissionId: permission.permissionId,
      optionId
    });
    setPermission(null);
  };

  const handleArchiveSession = async (resetSelection = false) => {
    if (!activeSession) return;
    const archived = await gahApi.archiveChatSession(profile, activeSession.id);
    setSessions((current) => current.map((session) => session.id === archived.id ? archived : session));
    refreshSessions(profile);
    if (resetSelection) setSessionId(null);
  };

  const handleRestoreSession = async () => {
    if (!activeSession) return;
    const restored = await gahApi.restoreChatSession(profile, activeSession.id);
    setSessions((current) => current.map((session) => session.id === restored.id ? restored : session));
    refreshSessions(profile);
  };

  const handleRenameSession = async (title: string) => {
    if (!activeSession) return;
    const updated = await gahApi.updateChatSession(profile, activeSession.id, { title });
    setSessions((current) => current.map((session) => session.id === updated.id ? updated : session));
    refreshSessions(profile);
  };

  const handleBulkArchive = async () => {
    const ids = [...selectedSessionIds];
    if (ids.length === 0) return;
    setArchiveBusy(true);
    try {
      await gahApi.bulkArchiveChatSessions(profile, ids);
      if (sessionId && selectedSessionIds.has(sessionId)) setSessionId(null);
      setSelectedSessionIds(new Set());
      refreshSessions(profile);
      await refreshStorage(profile);
    } catch (error) {
      setStorageError(error instanceof Error ? error.message : String(error));
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleReclaimNow = async () => {
    setArchiveBusy(true);
    try {
      const result = await gahApi.reclaimChatSessions(profile, false);
      if (sessionId && result.sessions.some((session) => session.id === sessionId)) setSessionId(null);
      setStorage(result);
      setStorageError(result.warnings[0] ?? null);
      setSelectedSessionIds(new Set());
      refreshSessions(profile);
      await refreshStorage(profile);
    } catch (error) {
      setStorageError(error instanceof Error ? error.message : String(error));
    } finally {
      setArchiveBusy(false);
    }
  };

  const [newChatOpen, setNewChatOpen] = useState(false);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const pendingAction = useUiStore((state) => state.pendingAction);
  useEffect(() => { if (pendingAction === 'import') setNavigationOpen(true); }, [pendingAction]);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);

  // The tools menu closes on an outside click or Escape, like any other menu.
  useEffect(() => {
    if (!toolsOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (!toolsRef.current?.contains(event.target as Node)) setToolsOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) setToolsOpen(false); };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [toolsOpen]);

  useEffect(() => {
    if (!previewOpen || !preview) return;
    setPreviewBlocked(false);
    const timer = setTimeout(() => {
      const frame = document.querySelector<HTMLIFrameElement>('iframe[title="Session preview"]');
      if (!frame) return;
      try {
        // Accessible document with no content = the load never happened.
        const doc = frame.contentDocument;
        setPreviewBlocked(Boolean(doc && !doc.body?.childNodes.length && !doc.title));
      } catch {
        // Cross-origin access throws = the frame loaded a real page.
        setPreviewBlocked(false);
      }
    }, 2000);
    return () => clearTimeout(timer);
  }, [previewOpen, preview?.url]);

  /** WP3 preview: manual port set/clear + panel toggle. */
  const applyPreviewPort = async (raw: string) => {
    if (!activeSession) return;
    const port = Number.parseInt(raw, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setTurns((prev) => [...prev, { role: 'error', text: 'Preview port must be a number between 1 and 65535.' }]);
      return;
    }
    try {
      const { preview: updated } = await gahApi.setChatPreview(profile, activeSession.id, port);
      setPreview(updated);
      setPreviewPortDraft('');
    } catch (err) {
      setTurns((prev) => [...prev, { role: 'error', text: `Failed to set preview: ${err instanceof Error ? err.message : String(err)}` }]);
    }
  };

  const stopPreview = async () => {
    if (!activeSession) return;
    try {
      await gahApi.setChatPreview(profile, activeSession.id, null);
      setPreview(null);
    } catch (err) {
      setTurns((prev) => [...prev, { role: 'error', text: `Failed to stop preview: ${err instanceof Error ? err.message : String(err)}` }]);
    }
  };

  /** New-chat completion: switch project if the panel picked another one,
   * then select the fresh session (its history effect clears the view).
   * The pending ref keeps the id alive through the profile-switch effect,
   * same as a cross-project picker selection. */
  const handleChatCreated = (createdProfile: string, createdSessionId: string) => {
    if (createdProfile !== profile) {
      pendingSessionRef.current = createdSessionId;
      setProfileOverride(createdProfile);
    }
    refreshSessions(createdProfile);
    setSessionId(createdSessionId);
  };

  const chatTitle = activeSession ? formatChatName(activeSession) : 'Default conversation';
  const projectName = currentProfileInfo?.repo?.split('/').pop() ?? profile;
  const liveChatSessions = sessions.filter((session) => session.outcome === 'live');
  const archivedChatSessions = sessions.filter((session) => session.outcome !== 'live');
  // Global shortcuts forward chat commands through the ui store (the app shell
  // cannot reach this page's composer, turn, and session list directly). Only
  // the shell's own chat page claims commands — the GitLab embed view mounts a
  // second instance that must not run them — and exactly one claim wins.
  const isEmbedChat = gitlabContext != null;
  const chatCommand = useUiStore((s) => s.chatCommand);
  const claimChatCommand = useUiStore((s) => s.claimChatCommand);
  const clearChatCommand = useUiStore((s) => s.clearChatCommand);
  const setChatTurnRunning = useUiStore((s) => s.setChatTurnRunning);
  useEffect(() => {
    if (isEmbedChat) return;
    setChatTurnRunning(turnBusy);
    return () => setChatTurnRunning(false);
  }, [turnBusy, isEmbedChat, setChatTurnRunning]);
  useEffect(() => {
    if (!chatCommand || chatCommand.claimed || isEmbedChat) return;
    // The command was issued for a specific project; on another profile it is
    // stale — drop it instead of running it against this project's sessions.
    if (chatCommand.profile !== profile) {
      clearChatCommand();
      return;
    }
    // Cycle needs the session list; wait for it instead of clearing the
    // command against an empty list (this effect re-runs when it loads).
    if ((chatCommand.kind === 'nextChat' || chatCommand.kind === 'prevChat') && !sessionsLoaded) return;
    if (!claimChatCommand()) return;
    clearChatCommand();
    const kind = chatCommand.kind;
    if (kind === 'focusComposer') inputRef.current?.focus();
    else if (kind === 'stopTurn') handleCancel();
    else if (kind === 'togglePlanMode') setInteractionMode((mode) => mode === 'plan' ? 'build' : 'plan');
    else if (kind === 'newChat') { if (isConnected) setNewChatOpen(true); } // same guard as the New chat button
    else if (kind === 'nextChat' || kind === 'prevChat') {
      // Cycle the default conversation through the live sessions.
      const order: (string | null)[] = [null, ...liveChatSessions.map((session) => session.id)];
      if (order.length > 1) {
        const current = Math.max(order.indexOf(sessionId), 0);
        const delta = kind === 'nextChat' ? 1 : -1;
        setSessionId(order[(current + delta + order.length) % order.length]);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatCommand, profile, sessionsLoaded, isEmbedChat, isConnected, claimChatCommand, clearChatCommand]);
  const closeTools = () => setToolsOpen(false);
  const sessionUsage = useMemo<SessionUsageSummary>(() => summarizeChatUsage(
    turns.filter((turn) => turn.role === 'assistant').map((turn) => turn.usage)
  ), [turns]);

  return (
    <div className={`flex min-h-0 min-w-0 flex-1 flex-col gap-3 ${docked ? 'chat-docked' : ''}`}>
      {/* One slim bar: where you are, git at a glance, and everything else behind ⋯. */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="grid min-w-0 basis-full grid-cols-2 gap-1.5 wide:hidden">
          <label className="min-w-0">
            <span className="sr-only">Project</span>
            <select
              aria-label="Project"
              value={profile}
              onChange={(event) => setProfileOverride(event.target.value)}
              className="min-h-11 w-full truncate rounded-md border border-subtle bg-raised px-2 text-sm text-primary"
            >
              {availableProfiles.map((project) => (
                <option key={project.name} value={project.name}>{project.display_name || project.name}</option>
              ))}
            </select>
          </label>
          <label className="min-w-0">
            <span className="sr-only">Chat</span>
            <select
              aria-label="Chat"
              value={sessionId ?? ''}
              onChange={(event) => setSessionId(event.target.value || null)}
              className="min-h-11 w-full truncate rounded-md border border-subtle bg-raised px-2 text-sm text-primary"
            >
              <option value="">Default conversation</option>
              {liveChatSessions.length > 0 && (
                <optgroup label="Chats">
                  {liveChatSessions.map((session) => (
                    <option key={session.id} value={session.id}>{formatChatName(session)}</option>
                  ))}
                </optgroup>
              )}
              {archivedChatSessions.length > 0 && (
                <optgroup label={`Archived (${archivedChatSessions.length})`}>
                  {archivedChatSessions.map((session) => (
                    <option key={session.id} value={session.id}>{formatChatName(session)}</option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        </div>
        <div className="hidden min-w-0 flex-1 items-baseline gap-1.5 wide:flex">
          <h2 className="shrink-0 text-sm text-muted" title={currentProfileInfo?.repo ?? profile}>{projectName}</h2>
          <span className="text-sm text-muted" aria-hidden="true">/</span>
          <span className="truncate text-base font-semibold text-primary">{chatTitle}</span>
        </div>
        {activeSession && activeSession.outcome !== 'live' && (
          <span className="hidden shrink-0 text-[11px] text-muted sm:inline">
            {activeSession.outcome === 'settled' ? `settled · ${activeSession.settledReason ?? 'delivered'}` : 'archived'} · read only
          </span>
        )}
        {gitStatus && (
          <button type="button" onClick={() => setToolsOpen(true)}
            className="touch-target inline-flex min-h-11 min-w-11 max-w-[16rem] shrink-0 items-center justify-center gap-1.5 rounded-md border border-subtle px-2 py-1 text-xs text-secondary hover:bg-overlay/5 sm:min-h-0 sm:min-w-0"
            aria-label={`Git status for ${gitStatus.branch}: ${gitStatus.readOnly ? 'read only' : `${gitStatus.changes.length} changed ${gitStatus.changes.length === 1 ? 'file' : 'files'}`}. Open chat tools for details.`}
            title="Git status — open chat tools for details">
            <GitBranch size={13} className="shrink-0 text-muted" aria-hidden="true" />
            <span className="hidden truncate font-mono sm:inline">{gitStatus.branch}</span>
            {gitStatus.changes.length > 0 && !gitStatus.readOnly && (
              <span className="flex shrink-0 items-center gap-1 text-warning">
                <span className="h-1.5 w-1.5 rounded-full bg-warning" aria-hidden="true" />{gitStatus.changes.length}
              </span>
            )}
          </button>
        )}
        <button type="button" onClick={() => setNewChatOpen(true)} disabled={!isConnected}
          className="btn-secondary shrink-0 !px-2.5 text-xs" aria-label="New chat"
          title="New chat: choose project, node, and provider/model — starts in a fresh worktree">
          <Plus size={15} aria-hidden="true" /><span className="hidden md:inline">New chat</span>
        </button>
        <button
          type="button"
          onClick={() => setInteractionMode((mode) => mode === 'plan' ? 'build' : 'plan')}
          aria-pressed={interactionMode === 'plan'}
          data-testid="plan-mode-toggle"
          title={interactionMode === 'plan'
            ? 'Plan mode (read-only planning — click to switch back to Build mode)'
            : 'Build mode (click to switch to read-only Plan mode)'}
          className={`shrink-0 !px-2.5 text-xs ${
            interactionMode === 'plan'
              ? 'btn-secondary border-accent bg-accent/15 text-accent'
              : 'btn-secondary'
          }`}
        >
          <ClipboardList size={15} aria-hidden="true" />
          <span className="hidden md:inline">{interactionMode === 'plan' ? 'Plan' : 'Build'}</span>
        </button>
        <button type="button" ref={findButtonRef} onClick={() => {
          const next = !findOpen;
          setFindOpen(next);
          if (!next) {
            setFindQuery('');
            setFindIndex(0);
            findButtonRef.current?.focus();
          }
        }}
          className="btn-secondary shrink-0 !px-2.5 text-xs" aria-label="Find in chat" aria-expanded={findOpen}
          title="Find in this chat">
          <Search size={15} aria-hidden="true" /><span className="hidden md:inline">Find</span>
        </button>
        {activeSession && !remoteSession && (
          <PrChecksBadge
            summary={prChecks}
            loading={prChecksLoading}
            onRefresh={loadPrChecks}
            onSendFailure={handleSendFailingCheck}
          />
        )}
        {activeSession && <button type="button" onClick={() => setSessionDetailOpen(true)} className="btn-secondary shrink-0 !px-2.5 text-xs" aria-label="Session details">
          <MessageSquare size={15} aria-hidden="true" /><span className="hidden md:inline">Details</span>
        </button>}
        <div ref={toolsRef} className="relative shrink-0">
          <button type="button" onClick={() => setToolsOpen((open) => !open)}
            className="btn-secondary relative !px-2.5" aria-label="Chat tools" aria-expanded={toolsOpen} aria-controls="chat-tools">
            <MoreHorizontal size={16} aria-hidden="true" />
            {gitError && <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-critical" aria-hidden="true" />}
          </button>
          {toolsOpen && (
            <div id="chat-tools" className="fixed inset-x-3 bottom-3 z-30 max-h-[calc(100dvh-1.5rem)] space-y-1 overflow-y-auto rounded-lg border border-subtle bg-card p-2 shadow-xl narrow:[&_button]:min-h-11 narrow:[&_button]:min-w-11 wide:absolute wide:inset-x-auto wide:bottom-auto wide:right-0 wide:top-full wide:mt-1 wide:w-80 wide:max-w-[calc(100vw-2rem)]">
              <div className="flex items-center justify-between pl-2 wide:hidden">
                <span className="text-sm font-semibold text-primary">Chat tools</span>
                <button type="button" onClick={closeTools}
                  className="inline-flex items-center justify-center rounded-md text-muted hover:text-primary"
                  aria-label="Close chat tools">
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
              {currentProfileInfo && (
                <div id="chat-git" className="rounded-md border border-subtle p-2.5">
                  <GitStrip
                    profile={profile}
                    openProfile={currentProfileInfo.catalogName ?? currentProfileInfo.name}
                    sessionId={sessionId}
                    nodeId={chosenNode || undefined}
                    nodeName={selectedNode?.displayName ?? (currentProfileInfo.remote ? 'remote worker' : 'central node')}
                    activePrNumber={activeSession?.prNumber}
                    provider={currentProfileInfo.provider}
                    repoUrl={currentProfileInfo.web_url}
                    status={gitStatus}
                    issues={gitIssues}
                    prs={gitPrs}
                    loading={gitLoading}
                    error={gitError}
                    onRefresh={loadGitData}
                  />
                </div>
              )}
              {currentProfileInfo && (
                <button
                  type="button"
                  onClick={() => { setDiffOpen((open) => !open); closeTools(); }}
                  disabled={remoteSession}
                  className="chat-menu-item"
                  aria-expanded={diffOpen}
                  title={remoteSession
                    ? 'The diff is not available for chats on another node yet.'
                    : "Show this session's diff; select lines to leave a comment on them"}
                >
                  <FileDiff size={14} aria-hidden="true" /> Diff
                </button>
              )}
              {activeSession && activeSession.archivedAt === null && (
                <button
                  type="button"
                  onClick={() => { setPreviewOpen((v) => !v); closeTools(); }}
                  disabled={remoteSession || (turnBusy && !preview)}
                  className="chat-menu-item"
                  title={remoteSession
                    ? 'Preview is unavailable for a chat running on another node.'
                    : preview
                      ? `Preview live: dev server on :${preview.devPort} → ${previewDisplayUrl(preview.url) ?? 'blocked URL'}`
                      : 'Open the preview panel — set the dev-server port, or let Parasaur auto-detect it from tool output'}
                >
                  <MonitorPlay size={14} aria-hidden="true" />
                  Preview{preview ? ` :${preview.devPort}` : ''}
                </button>
              )}
              {activeSession && activeSession.archivedAt === null && (
                <button
                  type="button"
                  onClick={() => { setTerminalOpen((v) => !v); closeTools(); }}
                  disabled={remoteSession || !terminalAvailable}
                  className="chat-menu-item"
                  aria-expanded={terminalOpen}
                  title={remoteSession
                    ? 'The terminal is unavailable for a chat running on another node.'
                    : !terminalAvailable
                      ? 'Terminals are available only to the owner, on a node with the terminal addon installed.'
                      : 'Open a shell in this session’s workspace'}
                >
                  <TerminalSquare size={14} aria-hidden="true" /> Terminal
                </button>
              )}
              <button
                type="button"
                onClick={() => { setStorageOpen((open) => !open); closeTools(); }}
                className="chat-menu-item"
                aria-expanded={storageOpen}
                title="Inspect per-session storage and preview safe reclaim"
              >
                <HardDrive size={14} aria-hidden="true" /> Storage
              </button>
              <button
                type="button"
                onClick={() => { setNavigationOpen(true); closeTools(); }}
                className="chat-menu-item wide:hidden"
              >
                <GitBranch size={14} aria-hidden="true" /> Manage projects
              </button>
              {activeSession && activeSession.archivedAt === null && !remoteSession && (
                <button
                  type="button"
                  onClick={() => { closeTools(); void handleForkSession(); }}
                  disabled={turnBusy || forkBusy}
                  className="chat-menu-item"
                  title="Fork this chat into a new sibling worktree with the conversation so far"
                >
                  <GitFork size={14} aria-hidden="true" /> {forkBusy ? 'Forking…' : 'Fork chat'}
                </button>
              )}
              {activeSession && activeSession.archivedAt === null && (
                <button type="button" onClick={() => { closeTools(); void handleArchiveSession(true).catch((error) => setTurns((current) => [...current, { role: 'error', text: `Failed to archive session: ${error instanceof Error ? error.message : String(error)}` }])); }} disabled={turnBusy} className="chat-menu-item"
                  title="Archive this session (dirty work is saved as a patch; the branch survives)">
                  <Archive size={14} aria-hidden="true" /> Archive
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {activeSession?.quotaHandoff && <p className="truncate text-xs text-muted" title={activeSession.quotaHandoff.reason}>
        On {activeSession.backend}{activeSession.backendInstance ? ` [${backendInstanceLabels[activeSession.backendInstance] ?? activeSession.backendInstance}]` : ''}: {activeSession.quotaHandoff.backend} quota limit
        {activeSession.quotaHandoff.resetAt ? ` · resets ${new Date(activeSession.quotaHandoff.resetAt).toLocaleString()}` : ' · reset unknown'}
      </p>}
      {activeSession && <ScheduledChatBanner profile={profile} sessionId={activeSession.id} />}

      {storageOpen && (() => {
        const profileStorage = storage?.profiles[0];
        const storageBySession = new Map(profileStorage?.sessions.map((item) => [item.sessionId, item]) ?? []);
        const liveSessions = sessions.filter((session) => session.outcome === 'live');
        const idleIds = liveSessions.filter((session) => storageBySession.get(session.id)?.idle).map((session) => session.id);
        return (
          <section className="card-padded max-h-[45%] shrink-0 space-y-3 overflow-y-auto" aria-label="Chat storage">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-primary">Chat storage · {profile}</h2>
                <p className="text-[11px] text-muted">
                  {profileStorage
                    ? `${formatBytes(profileStorage.worktreeBytes)} in worktrees · ${formatBytes(profileStorage.projectedReclaimBytes)} projected reclaim · idle after ${profileStorage.idleDays} days`
                    : 'Calculating worktree usage and dry-run projection…'}
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setSelectedSessionIds(new Set(idleIds))}
                  disabled={idleIds.length === 0 || archiveBusy}
                  className="btn-secondary text-xs"
                >
                  Select idle ({idleIds.length})
                </button>
                <button
                  type="button"
                  onClick={() => void handleBulkArchive()}
                  disabled={selectedSessionIds.size === 0 || archiveBusy}
                  className="btn-secondary text-xs inline-flex items-center gap-1"
                >
                  <Archive size={12} aria-hidden="true" /> Archive selected ({selectedSessionIds.size})
                </button>
                <button
                  type="button"
                  onClick={() => void handleReclaimNow()}
                  disabled={!storage || storage.candidates.length === 0 || archiveBusy}
                  className="btn-primary text-xs"
                  title="Apply this dry-run plan through the patch-preserving archive path"
                >
                  Reclaim now ({storage?.candidates.length ?? 0})
                </button>
                <button
                  type="button"
                  onClick={() => void refreshStorage(profile)}
                  disabled={storageLoading || archiveBusy}
                  className="btn-secondary text-xs"
                  aria-label="Refresh storage dry run"
                >
                  <RefreshCw size={12} className={storageLoading ? 'animate-spin' : ''} aria-hidden="true" />
                </button>
                <button type="button" onClick={() => setStorageOpen(false)} className="btn-secondary text-xs" aria-label="Close storage">
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            </div>
            {storageError && <p className="text-xs text-critical" role="alert">{storageError}</p>}
            {storage?.warnings.map((warning) => <p key={warning} className="text-xs text-warning">{warning}</p>)}
            <div className="divide-y divide-subtle rounded-md border border-subtle">
              {liveSessions.map((session) => {
                const item = storageBySession.get(session.id);
                const candidate = storage?.candidates.find((entry) => entry.sessionId === session.id);
                return (
                  <label key={session.id} className="flex cursor-pointer items-center gap-3 px-3 py-2 text-xs hover:bg-overlay/5">
                    <input
                      type="checkbox"
                      checked={selectedSessionIds.has(session.id)}
                      onChange={(event) => setSelectedSessionIds((current) => {
                        const next = new Set(current);
                        if (event.target.checked) next.add(session.id); else next.delete(session.id);
                        return next;
                      })}
                      aria-label={`Select ${formatChatName(session)}`}
                    />
                    <span className="min-w-0 flex-1 truncate text-primary">{formatChatName(session)}</span>
                    {item?.idle && <span className="text-warning">idle</span>}
                    {candidate && <span className="text-accent">{candidate.outcome === 'settled' ? `settle · ${candidate.reason}` : 'archive · idle'}</span>}
                    <span className="font-mono text-muted">{formatBytes(item?.worktreeBytes)}</span>
                    {(item?.projectedReclaimBytes ?? 0) > 0 && (
                      <span className="font-mono text-accent">→ {formatBytes(item?.projectedReclaimBytes)}</span>
                    )}
                  </label>
                );
              })}
              {liveSessions.length === 0 && <p className="px-3 py-4 text-xs text-muted">No live chat sessions.</p>}
            </div>
            <p className="text-[10px] text-muted">Dry run only until you choose Reclaim now or Archive selected. Dirty work is saved as a patch; every branch survives.</p>
          </section>
        );
      })()}

      {sessionDetailOpen && activeSession && (
        <ChatSessionDetailDrawer
          session={activeSession}
          turnBusy={turnBusy}
          providerPicker={composerPicker}
          skillBinding={skillBinding}
          skillBusy={skillBindingChanging}
          usage={sessionUsage}
          tasks={sessionTasks}
          workId={associatedWorkId(activeSession)}
          onRename={handleRenameSession}
          onArchive={() => handleArchiveSession(false)}
          onRestore={handleRestoreSession}
          onToggleSkill={handleSkillToggle}
          onInheritSkills={handleSkillInherit}
          onOpenWork={onOpenWork}
          onClose={() => setSessionDetailOpen(false)}
        />
      )}

      <div className={`relative grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] gap-4 narrow:overflow-y-auto ${workspaceColumns}`}>
        {/* Below xl the rail floats over the conversation so opening it never reflows the chat. */}
        <div id="chat-navigation" className={`narrow:[&_button]:!min-h-11 narrow:[&_summary]:min-h-11 min-h-0 ${navigationOpen ? 'narrow:absolute narrow:inset-x-0 narrow:top-0 narrow:z-20 narrow:max-h-full narrow:flex narrow:flex-col narrow:shadow-2xl' : 'narrow:hidden'}`}>
          {navigationOpen && (
            <button type="button" onClick={() => setNavigationOpen(false)}
              className="touch-target absolute right-2 top-2 z-10 inline-flex items-center justify-center rounded-md bg-raised text-muted hover:text-primary wide:hidden"
              aria-label="Close project manager">
              <X size={16} aria-hidden="true" />
            </button>
          )}
          <ProjectRail
            currentProfile={profile}
            profiles={availableProfiles.map(project => ({ ...project, name: project.catalogName ?? project.name }))}
            sessions={sessions}
            selectedSessionId={sessionId}
            onSelect={(selectedProfile) => { setProfileOverride(selectedProfile); setNavigationOpen(false); }}
            onSessionSelect={(selectedSession, focusMessage) => {
              setSessionId(selectedSession);
              setPendingMessageTarget(focusMessage
                ? { profile, sessionId: selectedSession, rowId: focusMessage.rowId }
                : null);
              setNavigationOpen(false);
            }}
            sessionsError={sessionsError}
            onRetrySessions={() => refreshSessions(profile)}
            onTogglePin={(id, pinned) => void handleTogglePin(id, pinned)}
            onProjectAdded={(project) => {
              setAvailableProfiles((profiles) => [...profiles.filter((profile) => profile.name !== project.chat_profile), toChatProfile(project)]);
            }}
          />
        </div>

      <div className="flex h-full min-h-0 min-w-0 flex-col">
        {findOpen && (
          <div className="mb-2 flex shrink-0 items-center gap-1.5 rounded-lg border border-subtle bg-card px-2 py-1.5" role="search" aria-label="Find in chat">
            <Search size={14} className="shrink-0 text-muted" aria-hidden="true" />
            <input
              ref={findInputRef}
              type="search"
              value={findQuery}
              autoFocus
              onChange={(event) => { setFindQuery(event.target.value); setFindIndex(0); }}
              onKeyDown={(event) => {
                // Input-local handling only; no global shortcuts are bound.
                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (visibleFindMatches.length === 0) return;
                  setFindIndex(event.shiftKey
                    ? (clampedFindIndex - 1 + visibleFindMatches.length) % visibleFindMatches.length
                    : (clampedFindIndex + 1) % visibleFindMatches.length);
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setFindOpen(false);
                  setFindQuery('');
                  setFindIndex(0);
                  findButtonRef.current?.focus();
                }
              }}
              aria-label="Find in chat" placeholder="Find in chat"
              className="min-w-0 flex-1 rounded-md border border-subtle bg-raised px-2 py-1 text-sm text-primary placeholder:text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent" />
            <span className="shrink-0 text-xs tabular-nums text-muted" role="status" aria-live="polite">
              {visibleFindMatches.length === 0 ? (findQuery.trim() === '' ? '' : 'No matches') : `${clampedFindIndex + 1}/${findCapped ? `${MAX_FIND_MARKS}+` : visibleFindMatches.length}`}
            </span>
            <button type="button" aria-label="Previous match" disabled={visibleFindMatches.length === 0}
              onClick={() => setFindIndex(visibleFindMatches.length === 0 ? 0 : (clampedFindIndex - 1 + visibleFindMatches.length) % visibleFindMatches.length)}
              className="btn-secondary !px-1.5"><ChevronUp size={14} aria-hidden="true" /></button>
            <button type="button" aria-label="Next match" disabled={visibleFindMatches.length === 0}
              onClick={() => setFindIndex(visibleFindMatches.length === 0 ? 0 : (clampedFindIndex + 1) % visibleFindMatches.length)}
              className="btn-secondary !px-1.5"><ChevronDown size={14} aria-hidden="true" /></button>
            <button type="button" aria-label="Close find" onClick={() => { setFindOpen(false); setFindQuery(''); setFindIndex(0); findButtonRef.current?.focus(); }}
              className="btn-secondary !px-1.5"><X size={14} aria-hidden="true" /></button>
          </div>
        )}
        {activeSession && compareSiblings.length >= 2 && (
          <div className="mb-2">
            <CompareStrip
              activeSessionId={activeSession.id}
              siblings={compareSiblings}
              onSelect={(id) => setSessionId(id)}
            />
          </div>
        )}
        <div ref={chatScrollRef} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto h-full max-w-3xl space-y-4 px-1 pb-2">
          {!newChatOpen && activeSession && activeSession.archivedAt === null && setupHookBanner && (
            <div role="region" aria-label="Workspace setup hook" data-testid="workspace-setup-hook-banner" className="rounded-lg border border-subtle bg-raised px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-secondary">
                  Workspace setup hook ({setupHookBanner.commands.length} {setupHookBanner.commands.length === 1 ? 'command' : 'commands'}):{' '}
                  <span className="font-mono text-primary">{setupHookBanner.commands[0]}</span>
                </span>
                <div className="flex items-center gap-1.5">
                  <button type="button" disabled={setupHookBanner.running} onClick={() => void runSessionSetupHook()} className="btn-primary !px-2 !py-1 text-[11px]">
                    {setupHookBanner.running ? 'Running…' : 'Approve & run'}
                  </button>
                  <button type="button" onClick={() => setSetupHookBanner(null)} className="btn-secondary !px-2 !py-1 text-[11px]">
                    Skip
                  </button>
                </div>
              </div>
              {setupHookBanner.status && (
                <pre className="mt-2 max-h-32 overflow-auto rounded bg-page p-2 font-mono text-[11px] text-secondary whitespace-pre-wrap">
                  [{setupHookBanner.status}] {setupHookBanner.output}
                </pre>
              )}
            </div>
          )}
          {newChatOpen && (
            <NewChatPanel
              currentProfile={profile}
              profiles={availableProfiles}
              backends={availableBackends}
              nodesRefreshKey={nodesRefreshKey}
              onClose={() => setNewChatOpen(false)}
              onCreated={handleChatCreated}
            />
          )}
          {!newChatOpen && !historyLoaded && turns.length === 0 && (
            <div className="h-full flex flex-col items-center justify-center text-center text-muted gap-2">
              <MessageSquare size={24} className="opacity-50 animate-pulse" aria-hidden="true" />
              <p className="text-sm">Loading conversation…</p>
            </div>
          )}
          {!newChatOpen && historyLoaded && turns.length === 0 && (
            <div className="h-full flex flex-col items-center justify-center text-center text-muted gap-2">
              <MessageSquare size={24} className="opacity-50" aria-hidden="true" />
              <p className="text-sm" title="Context is shared across backends — switching models keeps this session's memory.">Ask about status, blockers, or next steps. Type "/" for commands.</p>
            </div>
          )}
          {!newChatOpen && turns.map((turn, i) => {
            // Live tool activity renders separately below; keep the original
            // transcript index for React keys.
            if (turn.tool && liveTools[turn.tool.toolCallId]) return null;
            // The current find hit or a rail-chosen message inside a tool card
            // expands that card so the match is visible.
            const cardForcedOpen = turn.tool != null && (
              visibleFindMatches[clampedFindIndex] === i
              || (pendingMessageTarget?.profile === profile && turn.rowId != null && turn.rowId === pendingMessageTarget.rowId)
            );
            return (
            <div key={i} data-msg-row={turn.rowId} className={`flex flex-col ${turn.role === 'user' ? 'items-end' : 'items-start'}`}>
              {turn.role === 'tool' && turn.tool ? (
                <ToolCallCard tool={turn.tool} forceOpen={cardForcedOpen} highlight={findQuery} marks={findMarksByTurn.get(i)} />
              ) : (
                <div
                  className={`min-w-0 text-sm break-words ${
                    turn.role === 'user'
                      ? 'max-w-[85%] rounded-2xl bg-raised px-3.5 py-2 text-primary'
                      : turn.role === 'error'
                        ? 'max-w-full rounded-lg bg-critical/10 px-3 py-2 text-critical border border-critical/30'
                        : turn.role === 'system'
                          ? 'text-muted italic text-xs'
                          : 'w-full text-primary'
                  }`}
                >
                  <MarkdownMessage text={turn.text} highlight={findQuery} marks={findMarksByTurn.get(i)} />
                </div>
              )}
              {turn.role === 'user' && turn.attachments && turn.attachments.length > 0 && (
                <div className="mt-1 flex max-w-[85%] flex-wrap justify-end gap-1.5">
                  {turn.attachments.map((attachment) => (
                    <span
                      key={attachment.id}
                      className={`flex max-w-[16rem] items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] ${attachment.unavailable ? 'border-subtle bg-overlay/5 text-muted line-through' : 'border-subtle bg-overlay/5 text-secondary'}`}
                      title={attachment.unavailable
                        ? `${attachment.name} (no longer available; the uploaded file was reclaimed)`
                        : `${attachment.name} (${formatBytes(attachment.size)})`}
                    >
                      {attachment.kind === 'image'
                        ? <ImageIcon size={11} className="shrink-0" aria-hidden="true" />
                        : <FileText size={11} className="shrink-0" aria-hidden="true" />}
                      <span className="truncate">{attachment.name}</span>
                      {attachment.unavailable
                        ? <span className="shrink-0 text-[10px] text-muted">unavailable</span>
                        : <span className="shrink-0 text-[10px] text-muted">{formatBytes(attachment.size)}</span>}
                    </span>
                  ))}
                </div>
              )}
              {turn.role === 'user' && turn.turn !== undefined && canRewind && (
                <div className="mt-1 flex items-center gap-3">
                  <button type="button" onClick={() => setRewindTurn(turn.turn!)} disabled={turnBusy}
                    className="text-[11px] text-muted hover:text-primary disabled:opacity-50">
                    Rewind to here
                  </button>
                  <button type="button" onClick={() => void handleForkSession(turn.turn!)} disabled={turnBusy || forkBusy}
                    className="text-[11px] text-muted hover:text-primary disabled:opacity-50">
                    Fork from here
                  </button>
                </div>
              )}
              {turn.role === 'assistant' && (turn.backend || turn.nodeId) && (
                <span className="mt-1 text-[10px] text-muted">
                  {turn.backend}
                  {turn.model ? ` / ${turn.model}` : ''}
                  {turn.nodeId ? ` · ${turn.nodeName ?? turn.nodeId}` : ''}
                  {turn.interactionMode === 'plan' ? ' · Plan' : ''}
                </span>
              )}
              {turn.role === 'assistant' && turn.interactionMode === 'plan' && i === turns.length - 1 && !turnBusy && (
                <PlanReviewCard
                  disabled={!isConnected || sendBlocked}
                  onApprove={() => {
                    setInteractionMode('build');
                    sendImmediatePrompt(frameApprovePlanPrompt(turn.text), 'build');
                  }}
                  onRevise={() => {
                    setInteractionMode('plan');
                    inputRef.current?.focus();
                  }}
                />
              )}
            </div>
          );})}
          {/* Slice 3: live tool activity for the in-flight turn. */}
          {Object.entries(liveTools).map(([id, tool]) => (
            <ToolCallCard key={id} tool={tool} />
          ))}
          {/* Slice 3: permission prompt -- the turn is blocked until one of
              these is clicked (or it times out / is cancelled server-side). */}
          {permission && (
            <div className="w-full rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 space-y-2" role="alertdialog" aria-label="Permission request">
              <div className="flex items-start gap-2">
                <ShieldAlert size={15} className="text-warning shrink-0 mt-0.5" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="text-sm text-primary font-medium break-words">{permission.title}</p>
                  {permission.locations.length > 0 && (
                    <p className="text-[11px] text-muted truncate">{permission.locations.join(', ')}</p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5 justify-end">
                {permission.options.map((opt) => (
                  <button
                    key={opt.optionId}
                    type="button"
                    onClick={() => handlePermissionRespond(opt.optionId)}
                    className={
                      opt.kind.startsWith('allow')
                        ? 'btn-primary text-xs'
                        : 'bg-raised border border-subtle rounded-md px-2.5 py-1 text-xs text-secondary hover:bg-overlay/5'
                    }
                  >
                    {opt.name}
                  </button>
                ))}
              </div>
            </div>
          )}
          {streaming && (
            <div className="flex justify-start">
              <div className="w-full min-w-0 text-sm break-words text-primary">
                <MarkdownMessage text={streaming.text} />
              </div>
            </div>
          )}
          {turnBusy && !streaming && (
            <div className="flex justify-start">
              <div className="text-sm text-muted animate-pulse">
                Thinking…
              </div>
            </div>
          )}
          <div ref={scrollAnchorRef} />
        </div>
        </div>

        {diffOpen && currentProfileInfo && !remoteSession && (
          <div className="mx-auto mt-2 w-full max-w-3xl shrink-0 overflow-hidden rounded-xl border border-subtle bg-card">
            <SessionDiffPanel
              key={checkoutKey}
              profile={profile}
              sessionId={sessionId}
              nodeId={chosenNode || undefined}
              onAddComment={(comment) => setPendingComments((current) => ({
                key: checkoutKey,
                items: [...(current?.key === checkoutKey ? current.items : []), comment]
              }))}
              onClose={() => setDiffOpen(false)}
            />
          </div>
        )}
        {activeComments.length > 0 && (
          <div className="mx-auto mt-2 flex w-full max-w-3xl shrink-0 flex-wrap items-center gap-1.5" aria-label="Pending diff comments attached to the next message">
            <span className="text-[11px] text-muted">Next message quotes:</span>
            {activeComments.map((comment, index) => (
              <span key={index} className="inline-flex max-w-full items-center gap-1 rounded-md border border-subtle bg-raised px-2 py-0.5 text-[11px] text-secondary">
                <span className="shrink-0 font-mono text-primary">{comment.path} {formatLineRange(comment.startLine, comment.endLine)}</span>
                <span className="truncate" title={comment.text}>{comment.text}</span>
                <button type="button" aria-label={`Remove comment on ${comment.path}`} className="shrink-0 text-muted hover:text-primary"
                  onClick={() => setPendingComments((current) => current && current.key === checkoutKey
                    ? { key: checkoutKey, items: current.items.filter((_, i) => i !== index) }
                    : current)}>
                  <X size={11} />
                </button>
              </span>
            ))}
            {chatQuotedContext && !turnBusy && isConnected && (
              <button
                type="button"
                onClick={handleSendPendingDiffComments}
                disabled={sendBlocked}
                data-testid="send-diff-comments-btn"
                className="btn-primary !px-2 !py-0.5 text-[11px]"
              >
                Send {activeComments.length} {activeComments.length === 1 ? 'comment' : 'comments'} to agent
              </button>
            )}
          </div>
        )}
        {rewindTurn !== null && activeSession && (
          <ChatRewindDialog profile={profile} sessionId={activeSession.id} turn={rewindTurn} onClose={() => setRewindTurn(null)}
            laterMessages={Math.max(1, turns.length - turns.findIndex((turn) => turn.role === 'user' && turn.turn === rewindTurn))}
            onRewound={(result) => {
              setRewindTurn(null);
              setDraft(result.text);
              setRewindNotice(`Rewound the conversation. ${result.notice}`);
              inputRef.current?.focus();
            }} />
        )}
        {activeSession && canRewind && (rewindNotice || undoAvailable) && (
          <div role="status" className="mx-auto mt-2 flex w-full max-w-3xl flex-wrap items-start gap-2 rounded-lg border border-subtle bg-raised px-3 py-2 text-xs text-secondary">
            <p className="min-w-0 flex-1">{rewindNotice ?? 'The last rewind can be undone until you send a message.'}</p>
            {undoAvailable && (
              <button type="button" className="text-accent hover:underline disabled:opacity-50" disabled={turnBusy || undoBusy} onClick={() => {
                setUndoBusy(true);
                gahApi.undoChatRewind(profile, activeSession.id)
                  .then(() => setRewindNotice(null), (cause) => setRewindNotice(`Undo failed: ${cause instanceof Error ? cause.message : String(cause)}`))
                  .finally(() => setUndoBusy(false));
              }}>Undo rewind</button>
            )}
            {rewindNotice && (
              <button type="button" className="text-muted hover:text-primary" onClick={() => setRewindNotice(null)} aria-label="Dismiss rewind notice"><X size={12} aria-hidden="true" /></button>
            )}
          </div>
        )}
        {sessionTasks.length > 0 && (
          <div className="mx-auto mt-2 w-full max-w-3xl shrink-0">
            <AgentTaskStrip tasks={sessionTasks} />
          </div>
        )}
        <MessageQueueTray
          queue={activeQueue}
          paused={activeQueuePaused}
          canSteer={turnBusy && isConnected}
          onRemove={(id) => setMessageQueueByConv((prev) => ({ ...prev, [conversationQueueKey]: removeQueuedMessage(prev[conversationQueueKey] ?? [], id) }))}
          onUpdate={(id, text) => setMessageQueueByConv((prev) => ({ ...prev, [conversationQueueKey]: updateQueuedMessage(prev[conversationQueueKey] ?? [], id, text) }))}
          onMove={(id, dir) => setMessageQueueByConv((prev) => ({ ...prev, [conversationQueueKey]: moveQueuedMessage(prev[conversationQueueKey] ?? [], id, dir) }))}
          onSteerNow={(id) => {
            const target = activeQueue.find((item) => item.id === id);
            if (!target || !turnBusy) return;
            setMessageQueueByConv((prev) => ({ ...prev, [conversationQueueKey]: removeQueuedMessage(prev[conversationQueueKey] ?? [], id) }));
            const requestId = generateRequestId();
            steeringRequestIds.current.add(requestId);
            setTurns((prev) => [...prev, { role: 'user', text: target.text, steeringRequestId: requestId }]);
            sendMessage({ type: 'manager.chat.steer', requestId, profile, message: target.text, ...(sessionId ? { sessionId } : {}) });
          }}
          onResumeQueue={() => setQueuePausedByConv((prev) => ({ ...prev, [conversationQueueKey]: false }))}
          onClearAll={() => {
            setMessageQueueByConv((prev) => ({ ...prev, [conversationQueueKey]: [] }));
            setQueuePausedByConv((prev) => ({ ...prev, [conversationQueueKey]: false }));
          }}
        />
        <div
          className={`chat-composer relative mx-auto mt-2 w-full max-w-3xl shrink-0 rounded-xl border bg-raised focus-within:border-accent/60 ${attachmentDragOver ? 'border-accent ring-1 ring-accent/30' : 'border-subtle'}`}
          onDragOver={(e) => {
            if (![...e.dataTransfer.types].includes('Files')) return;
            e.preventDefault();
            setAttachmentDragOver(true);
          }}
          onDragLeave={(e) => {
            // Only leaving the composer itself clears the highlight; hopping
            // across child elements must not flicker.
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setAttachmentDragOver(false);
          }}
          onDrop={(e) => {
            if (e.dataTransfer.files.length === 0) return;
            e.preventDefault();
            setAttachmentDragOver(false);
            attachFiles(e.dataTransfer.files);
          }}
        >
          {(attachNotice ?? (pendingAttachments.length > 0 ? attachmentsUnsupported : null)) && (
            <p role="status" className="px-3 pt-2 text-xs text-warning">
              {attachNotice ?? attachmentsUnsupported}
            </p>
          )}
          {pendingAttachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2">
              {pendingAttachments.map((pending) => {
                const chipName = pending.attachment?.name ?? pending.file?.name ?? 'attachment';
                const chipSize = pending.attachment?.size ?? pending.file?.size ?? 0;
                return (
                <div
                  key={pending.key}
                  className={`flex max-w-[16rem] items-center gap-1.5 rounded-full border px-2 py-1 text-xs ${
                    pending.status === 'failed' ? 'border-critical/40 bg-critical/10 text-critical' : 'border-subtle bg-overlay/5 text-secondary'
                  }`}
                  title={pending.status === 'failed' ? `${chipName}: ${pending.error ?? 'upload failed'}` : chipName}
                >
                  {pending.previewUrl
                    ? <img src={pending.previewUrl} alt="" className="h-5 w-5 shrink-0 rounded-sm object-cover" />
                    : pending.attachment?.kind === 'image' || pending.file?.type.startsWith('image/')
                      ? <ImageIcon size={12} className="shrink-0" aria-hidden="true" />
                      : <FileText size={12} className="shrink-0" aria-hidden="true" />}
                  <span className="truncate">{chipName}</span>
                  <span className="shrink-0 text-[10px] text-muted">{formatBytes(chipSize)}</span>
                  {pending.status === 'uploading' && <Loader2 size={11} className="shrink-0 animate-spin" aria-label="Uploading" />}
                  <button
                    type="button"
                    onClick={() => removePendingAttachment(pending.key)}
                    className="shrink-0 rounded-full p-0.5 hover:bg-overlay/10"
                    aria-label={`Remove ${chipName}`}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </div>
                );
              })}
            </div>
          )}
          {paletteOpen && (
            <div className="absolute bottom-full left-0 mb-1 w-full max-w-sm bg-card border border-subtle rounded-md shadow-lg overflow-hidden z-10">
              {paletteMatches.map((cmd, i) => (
                <button
                  key={cmd.name}
                  onClick={() => applyPaletteSelection(cmd)}
                  onMouseEnter={() => setPaletteIndex(i)}
                  className={`w-full text-left px-3 py-1.5 text-xs flex items-baseline gap-2 ${
                    i === paletteIndex ? 'bg-accent-fill text-on-fill' : 'text-secondary hover:bg-overlay/5'
                  }`}
                >
                  <span className="font-mono shrink-0">/{cmd.name}</span>
                  <span className="truncate opacity-80">{cmd.description}</span>
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              const files = pastedFiles(e.clipboardData);
              if (files.length === 0) return;
              e.preventDefault();
              attachFiles(files);
            }}
            onKeyDown={(e) => {
              if (paletteOpen) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setPaletteIndex((i) => (i + 1) % paletteMatches.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setPaletteIndex((i) => (i - 1 + paletteMatches.length) % paletteMatches.length);
                  return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                  e.preventDefault();
                  applyPaletteSelection(paletteMatches[paletteIndex]);
                  return;
                }
                if (e.key === 'Escape') {
                  setPaletteOpen(false);
                  return;
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder={isConnected ? 'Message the manager… (try "/")' : 'Not connected to server'}
            disabled={!isConnected}
            rows={2}
            className="block w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-base text-primary placeholder:text-muted focus:outline-none disabled:opacity-50 sm:text-sm"
          />
          <div className="flex items-end gap-1.5 px-2 pb-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 min-[360px]:flex-nowrap">

            <ChatAttachButton
              disabled={!isConnected || turnBusy || selectedNode?.role === 'worker'}
              unsupported={attachmentsUnsupported !== null}
              onFiles={attachFiles}
              onUnsupported={() => setAttachNotice(attachmentsUnsupported)}
              title={attachmentsUnsupported
                ?? (turnBusy
                  ? 'Attachments can be sent once this turn finishes'
                  : selectedNode?.role === 'worker'
                    ? 'Attachments are not available for chats on another node'
                    : 'Attach images (PNG, JPEG, GIF, WebP) or text files')}
            />
            {composerPicker && <ProviderPicker {...composerPicker} />}
            <ChatNodePicker compact {...nodeSnapshot} value={chosenNode} disabled={turnBusy || !isConnected || backendChanging || modelChanging || reasoningEffortChanging || sessionSelectionChanging}
              onChange={nodeId => setNodeChoice({ profile, sessionId, nodeId })} />
            {/* Changeable mid-turn: the next tool request uses the new mode. */}
            {permissionMode.control}
            {skillBackend && (
              <SkillPicker
                binding={skillBinding}
                busy={turnBusy || skillBindingChanging}
                onToggle={(id) => void handleSkillToggle(id)}
                onInherit={() => void handleSkillInherit()}
              />
            )}
            {!activeSession && contextUsage && (
              <span
                aria-label="Context usage"
                className="shrink-0 px-1 text-[11px] tabular-nums text-muted"
                title={`${contextUsage.used.toLocaleString()} / ${contextUsage.size.toLocaleString()} tokens in context`}
              >
                {Math.round((contextUsage.used / contextUsage.size) * 100)}% context
              </span>
            )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {turnBusy && (
                <>
                  {draft.trim().length > 0 && (
                    <button
                      type="button"
                      onClick={handleQueueDraft}
                      disabled={!isConnected || sendBlocked}
                      className="btn-secondary !px-2.5 max-sm:!min-h-11 max-sm:!min-w-11 disabled:opacity-40"
                      aria-label="Queue message"
                      title="Queue this message to run after the current turn finishes"
                    >
                      <ListPlus size={14} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    onClick={handleCancel}
                    className="btn-secondary !px-2.5 max-sm:!min-h-11 max-sm:!min-w-11"
                    aria-label="Stop"
                    title="Stop this turn"
                  >
                    <Square size={14} aria-hidden="true" />
                  </button>
                </>
              )}
              <button
                onClick={handleSend}
                disabled={!isConnected || (!draft.trim() && readyAttachments.length === 0) || sendBlocked || attachmentSendBlocked}
                className="btn-primary !px-2.5 max-sm:!min-h-11 max-sm:!min-w-11 disabled:opacity-40"
                aria-label="Send"
                title={attachmentsUnsupported && readyAttachments.length > 0 ? attachmentsUnsupported : attachmentsFailed ? 'Remove failed attachment uploads before sending' : attachmentsUploading ? 'Waiting for attachment uploads' : turnBusy ? 'Steer this turn' : undefined}
              >
                <Send size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
          {permissionMode.note}
        </div>
      </div>

      {showTerminal && activeSession && (
        <div className="card-padded flex min-w-0 flex-col narrow:h-[65vh]">
          <div className="flex items-center justify-between gap-2 pb-2">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
              <TerminalSquare size={13} aria-hidden="true" /> Terminal
            </h3>
            <button
              onClick={() => setTerminalOpen(false)}
              className="rounded p-1 text-muted hover:bg-overlay/5 hover:text-primary"
              aria-label="Close terminal panel"
              title="Hide the panel; the shell keeps running"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          <TerminalPanel profile={profile} sessionId={activeSession.id} />
        </div>
      )}

      {/* WP3 preview panel: the session's dev server through the node's
          dedicated preview port. Auto-detect lights it up mid-turn; the
          port can also be set manually. */}
      {showPreview && (
        <div className="card-padded flex min-w-0 flex-col narrow:h-[65vh]">
          <div className="flex items-center justify-between gap-2 pb-2">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
              <MonitorPlay size={13} aria-hidden="true" /> Preview
            </h3>
            <div className="flex items-center gap-1">
              {preview && safePreviewUrl(preview.url) !== null && (
                <ExternalAnchor
                  href={safePreviewUrl(preview.url) ?? undefined}
                  className="rounded p-1 text-muted hover:bg-overlay/5 hover:text-primary"
                  title="Open preview"
                >
                  <ExternalLink size={13} aria-hidden="true" />
                </ExternalAnchor>
              )}
              <button
                onClick={() => setPreviewOpen(false)}
                className="rounded p-1 text-muted hover:bg-overlay/5 hover:text-primary"
                aria-label="Close preview"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
          {preview && safePreviewUrl(preview.url) === null ? (
            <p className="text-xs text-critical px-4 py-6">
              Preview URL failed validation and was blocked.
            </p>
          ) : preview ? (
            <>
              <p className="text-[11px] text-muted pb-2">
                dev server <span className="font-mono">:{preview.devPort}</span> → <span className="font-mono">{previewDisplayUrl(preview.url)}</span>
              </p>
              <div className="relative flex-1 min-h-0">
                <iframe
                  src={safePreviewUrl(preview.url) ?? undefined}
                  title="Session preview"
                  className="h-full min-h-0 w-full rounded-md border border-subtle bg-white"
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
                />
                {previewBlocked && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-md bg-card/95 px-4 text-center">
                    <p className="text-xs leading-relaxed text-secondary">
                      The browser blocked the embedded preview (HTTPS page, HTTP preview).
                      Opening it in a new tab works — the preview URL is served over the
                      tailnet.
                    </p>
                    <ExternalAnchor
                      href={safePreviewUrl(preview.url) ?? '#'}
                      className="btn-primary text-xs"
                    >
                      <ExternalLink size={13} aria-hidden="true" /> Open preview
                    </ExternalAnchor>
                  </div>
                )}
              </div>
              <button
                onClick={stopPreview}
                className="btn-secondary text-xs mt-2 self-start"
                title="Stop proxying this port"
              >
                Stop preview
              </button>
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center text-muted gap-3 px-4">
              <MonitorPlay size={24} className="opacity-50" aria-hidden="true" />
              <p className="text-xs leading-relaxed">
                No preview yet. Ask the agent to start a dev server in this session
                (e.g. <span className="font-mono">npm run dev</span>) — Parasaur auto-detects
                the port from the tool output. Or set it manually:
              </p>
              <form
                className="flex gap-1.5 w-full max-w-[14rem]"
                onSubmit={(e) => { e.preventDefault(); void applyPreviewPort(previewPortDraft); }}
              >
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={previewPortDraft}
                  onChange={(e) => setPreviewPortDraft(e.target.value)}
                  placeholder="e.g. 5173"
                  className="min-w-0 flex-1 rounded-md border border-subtle bg-raised px-2 py-1.5 text-xs text-primary"
                  aria-label="Dev server port"
                />
                <button type="submit" className="btn-primary text-xs" disabled={!previewPortDraft}>
                  Set
                </button>
              </form>
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}
