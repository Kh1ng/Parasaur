/**
 * Event-sourced chat session log (issue #955): the t3-style control-surface
 * chat spine.
 *
 * A project chat is an append-only log of typed session events. The message
 * transcript the UI renders is DERIVED from the log (a fold), never stored
 * separately -- so reload, resume, per-turn attribution, and compaction all
 * derive from the same stream. This mirrors the session architecture in
 * deepseek-harness (dsh): "model-visible means logged", and replay is
 * re-derivation.
 *
 * Every event is lossless JSON and carries a monotonic `seq`. An interrupted
 * turn (turn/start with no matching turn/end) is closed with a synthetic
 * `turn/end { reason: 'interrupted' }` on reload -- never truncated.
 */

import type { ManagerChatPermissionMode, SkillBindingSource } from './gah.js';

export type ChatInteractionMode = 'build' | 'plan';

export type ChatTaskStatus = 'pending' | 'inProgress' | 'completed';

export interface ChatTaskItem {
  step: string;
  status: ChatTaskStatus;
  /** Observed elapsed time in milliseconds when a step completes. */
  durationMs?: number;
}

export type ChatSessionEvent =
  | ChatTurnStart
  | ChatTurnEnd
  | ChatUserMessage
  | ChatAssistantChunk
  | ChatAssistantMessage
  | ChatToolCallEvent
  | ChatTaskListEvent
  | ChatPermissionRequest
  | ChatPermissionDecision
  | ChatPermissionModeChange
  | ChatToolResult
  | ChatHarnessError
  | ChatHumanCommand
  | ChatHandoff
  | ChatSkillsApplied
  | ChatSessionSettled
  | ChatSessionRewind
  | ChatSessionRewindUndone
  | ChatCompactionStart
  | ChatCompactionSummary
  | ChatCompactionEnd;

/** One model exchange (or a zero-step turn that spent no model call). */
export interface ChatTurnStart {
  type: 'turn/start';
  seq: number;
  turn: number;
  timestamp: number;
}

export type ChatTurnEndReason =
  | { kind: 'complete' }
  | { kind: 'error'; message?: string }
  | { kind: 'cancelled' }
  /** Synthetic, written only on reload repair for a turn left open by a crash. */
  | { kind: 'interrupted' };

export interface ChatTurnEnd {
  type: 'turn/end';
  seq: number;
  turn: number;
  reason: ChatTurnEndReason;
  timestamp: number;
}

export type ChatUserMessageSource = 'prompt' | 'inject' | 'steer';

/**
 * One file attached to a chat message. The bytes live in the chat session's
 * own storage on the node that runs the chat (see the server's
 * chatAttachments.ts); the descriptor travels with the message so every
 * surface (transcript, history reload, replay) can show the attachment
 * again. `kind` decides the ACP content block: `image` (PNG, JPEG, GIF or
 * WebP by magic bytes) rides an image block, `file` (UTF-8 text) an
 * embedded text resource. No node-local path is ever part of delivery.
 */
/** Backends that receive attachments (over ACP, as content blocks). Every
 * other backend refuses a send with attachments and the composer says so;
 * headless backends (Vibe, AGY, OpenHands) have no content channel yet. */
export const CHAT_ATTACHMENT_BACKENDS: readonly string[] = ['claude', 'codex'];

/** The stable refusal for a send with attachments to another backend. */
export function chatAttachmentsUnsupportedMessage(backend: string): string {
  return `Attachments are not supported on the ${backend} backend yet. Switch this chat to Claude or Codex, or remove the files.`;
}

export interface ChatAttachment {
  /** Server-assigned id, unique within the session's attachment store. */
  id: string;
  /** Original file name (validated: no path components, no control chars). */
  name: string;
  mimeType: string | null;
  /** Stored size in bytes. */
  size: number;
  kind: 'image' | 'file';
  /** History rendering only: the stored bytes are gone (reclaimed), so the
   * chip shows as unavailable instead of as a usable file. Absent = the
   * bytes were readable when the descriptor was served. */
  unavailable?: boolean;
}

/** A user-role message: a turn prompt, injected context, or mid-turn steer. */
export interface ChatUserMessage {
  type: 'user/message';
  seq: number;
  turn: number;
  text: string;
  source: ChatUserMessageSource;
  timestamp: number;
  /** Files attached to this prompt (absent = none). Only meaningful on
   * source: 'prompt' events; carried into the folded transcript. */
  attachments?: ChatAttachment[];
  /** #961: provenance for injected context -- the policy and budget in force
   * when this context was injected, plus whether the budget truncated it.
   * Only present on source: 'inject' events. */
  policy?: { budgetChars?: number; tiers?: string[] };
  truncated?: boolean;
  /** The opening message of a PR, issue or planning chat. A rewind cannot
   * return to it, because the chat would lose its context. */
  seed?: true;
  /** Interaction mode requested by the user ('build' default, or 'plan' for read-only planning). */
  interactionMode?: ChatInteractionMode;
}

/** Raw assistant stream chunk -- token-level replay/typing fidelity. */
export interface ChatAssistantChunk {
  type: 'assistant/chunk';
  seq: number;
  turn: number;
  text: string;
  timestamp: number;
}

/**
 * The assembled assistant message for one step. Carries per-message
 * attribution (which backend + model produced it) plus usage when the
 * backend reported token accounting.
 */
export interface ChatAssistantMessage {
  type: 'assistant/message';
  seq: number;
  turn: number;
  text: string;
  backend: string;
  backendInstance?: string | null;
  model: string | null;
  usage: ChatUsage | null;
  timestamp: number;
  nodeId?: string;
  nodeName?: string;
  /** Interaction mode active for this turn ('plan' surfaces the Plan Review Card). */
  interactionMode?: ChatInteractionMode;
}

export interface ChatUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  /** Provider-reported categories; may overlap input/output. Never add to total. */
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  reasoning_tokens?: number | null;
  estimated_cost_usd: number | null;
  duration_seconds: number | null;
}

/** A backend tool result surfaced in chat (e.g. /command output). */
export interface ChatToolResult {
  type: 'tool/result';
  seq: number;
  turn: number;
  name: string;
  text: string;
  timestamp: number;
}

/**
 * A structured tool-call activity event (slice 3): the ACP tool_call stream
 * surfaced as first-class session events instead of flattened text, so the
 * UI renders what the agent is doing (with file locations) as it happens.
 * `pending` events are live (in-flight tool calls); `completed`/`failed`
 * carry a short output summary. Persisted in the session log, replayed on
 * resume, and pushed live over the WS.
 */
export interface ChatToolCallEvent {
  type: 'tool/call';
  seq: number;
  turn: number;
  /** Stable id within the backend session (ACP toolCallId). */
  toolCallId: string;
  /** Programmatic tool name, when the backend provides one. */
  name: string | null;
  /** Human-readable title ("Reading src/main.rs"). */
  title: string;
  kind: string | null;
  status: 'pending' | 'completed' | 'failed';
  /** Absolute paths the tool touched, for follow-along UI. */
  locations: string[];
  /** Short output summary once finished (content/rawOutput digest). */
  summary: string | null;
  timestamp: number;
}

/** Provider-neutral task-list snapshot emitted by TodoWrite / update_plan / ACP plan (#1403). */
export interface ChatTaskListEvent {
  type: 'task/list';
  seq: number;
  turn: number;
  tasks: ChatTaskItem[];
  timestamp: number;
}

/** A permission request from the backend, awaiting a human decision
 * (slice 3). One is live at a time per conversation; the turn blocks until
 * the client answers (manager.chat.permission.respond), the turn is
 * cancelled, or the timeout elapses (fail-closed: cancel). */
export interface ChatPermissionRequest {
  type: 'permission/request';
  seq: number;
  turn: number;
  /** Opaque id the client echoes back in the response. */
  permissionId: string;
  /** What the backend wants to do ("Run `cargo test`"). */
  title: string;
  /** The selectable options, in the backend's own order. */
  options: { optionId: string; name: string; kind: string }[];
  /** File locations involved, when known. */
  locations: string[];
  timestamp: number;
}

/** The recorded decision for a permission request. */
export interface ChatPermissionDecision {
  type: 'permission/decision';
  seq: number;
  turn: number;
  permissionId: string;
  /** The chosen optionId, or 'cancelled' when nobody answered in time. */
  optionId: string;
  /** True when the permission-mode bypass chose the option without asking
   * (issue #1382). Absent on older logs and human decisions. */
  autoApproved?: boolean;
  timestamp: number;
}

/** A person changed the chat's permission mode. Written outside any turn's
 * model exchange; the next tool request is judged by the new mode. */
export interface ChatPermissionModeChange {
  type: 'permission/mode';
  seq: number;
  turn: number;
  /** The explicit chat mode, or null when the chat now inherits. */
  mode: ManagerChatPermissionMode | null;
  /** The mode in force after the change (defaults and ceiling applied). */
  effective: ManagerChatPermissionMode;
  actor: 'owner' | 'device';
  /** The paired device or other non-owner principal, when not the owner. */
  deviceId?: string;
  /** 'settings' when an owner's change to a default or ceiling lowered a
   * live turn; absent (chat) on older logs. */
  source?: 'chat' | 'settings';
  /** A backend whose own permissions stay as they were at turn start until
   * this turn ends. */
  nativeUntilNextTurn?: string;
  timestamp: number;
}

/** An infrastructure failure shown in chat but never replayed to a model. */
export interface ChatHarnessError {
  type: 'harness/error';
  seq: number;
  turn: number;
  text: string;
  timestamp: number;
}

/** A human slash-command result (e.g. /clear, /compact). */
export interface ChatHumanCommand {
  type: 'human/command';
  seq: number;
  turn: number;
  command: string;
  result: string;
  timestamp: number;
}

/** An automatic mid-turn handoff to a fallback backend after a usage/quota
 * limit (#962). Recorded so the transcript explains why the answering model
 * changed -- the per-message backend/model badge then shows the switch. */
export interface ChatHandoff {
  type: 'handoff';
  seq: number;
  turn: number;
  from: string;
  fromModel: string | null;
  to: string;
  toModel: string | null;
  reason: string;
  timestamp: number;
  resetAt?: number | null;
  modelChanged?: boolean;
}

/** The exact central-bank skill versions applied to one backend attempt.
 * Empty skills are recorded too, so replay distinguishes "none" from an
 * old session whose skill state was never observed. */
export interface ChatSkillsApplied {
  type: 'skills/applied';
  seq: number;
  turn: number;
  backend: string;
  source: SkillBindingSource;
  skills: { id: string; version: string }[];
  timestamp: number;
}

/** Terminal lifecycle event (#1036): the session's work is provably done --
 * its branch's PR merged or closed, its issue closed, or the work was
 * delivered another way. Written when the session settles, not per turn,
 * so it carries no turn number (turn: 0 = outside any conversation turn). */
export interface ChatSessionSettled {
  type: 'session/settled';
  seq: number;
  turn: 0;
  reason: 'merged' | 'closed' | 'delivered';
  /** The provider PR whose merge/closure triggered the settle, when one
   * matched the session's branch. */
  pullRequest?: { id: string | null; url: string | null; sourceSha?: string | null } | null;
  /** The provider issue whose closure triggered the settle. */
  issue?: { number: number } | null;
  timestamp: number;
}

/** Rewind: hides every earlier event of turn `fromTurn` and later from the
 * transcript and the model history. The events stay in the log, so usage
 * totals keep them and the rewind can be undone. Turn and seq numbers keep
 * increasing after it. */
export interface ChatSessionRewind {
  type: 'session/rewind';
  seq: number;
  turn: 0;
  fromTurn: number;
  timestamp: number;
}

/** Cancels the latest rewind still in force (undo). */
export interface ChatSessionRewindUndone {
  type: 'session/rewind-undone';
  seq: number;
  turn: 0;
  timestamp: number;
}

/** Delimits one backend context-compaction operation. */
export interface ChatCompactionStart {
  type: 'compaction/start';
  seq: number;
  turn: number;
  timestamp: number;
}

/** Recorded when context is compacted; the transcript carries the summary. */
export interface ChatCompactionSummary {
  type: 'compaction/summary';
  seq: number;
  turn: number;
  summary: string;
  timestamp: number;
}

export interface ChatCompactionEnd {
  type: 'compaction/end';
  seq: number;
  turn: number;
  timestamp: number;
}

/** The derived transcript: message turns with per-message attribution. */
export interface ChatTranscriptTurn {
  role: 'user' | 'assistant' | 'system' | 'tool';
  text: string;
  timestamp: number;
  /** Log position (event seq) of the event that produced this turn. */
  seq?: number;
  /** Stable identity of this rendered row, shared with search results and
   * scroll targets: `seq:<n>` for event rows, `tool:<toolCallId>` for tool
   * cards (kept across status updates), with a suffix for extra rows folded
   * from one event (e.g. the `[cancelled]` marker). Survives compaction and
   * new messages, unlike the array index. */
  rowId?: string;
  /** Present on a turn's opening user prompt: the log turn it starts, which
   * names the point a rewind returns to. */
  turn?: number;
  nodeId?: string;
  nodeName?: string;
  /** Present on assistant turns: which backend + model produced this reply. */
  backend?: string;
  backendInstance?: string | null;
  model?: string | null;
  usage?: ChatUsage | null;
  /** Present on tool turns (slice 3): structured tool-call info for cards. */
  tool?: {
    toolCallId: string;
    name: string | null;
    title: string;
    kind: string | null;
    status: 'pending' | 'completed' | 'failed';
    locations: string[];
    summary: string | null;
  };
  /** Present on user turns: the files attached to this prompt, so the
   * transcript reload and replay show them again. */
  attachments?: ChatAttachment[];
  /** Interaction mode for this turn ('plan' vs 'build'). */
  interactionMode?: ChatInteractionMode;
}

/** The folded view the chat UI renders from the log. */
export interface ChatSessionView {
  profile: string;
  /** Monotonic log position -- the client can resume requesting after it. */
  cursor: number;
  turns: ChatTranscriptTurn[];
  /** Latest open-turn reason, when a turn is still in progress. */
  streaming?: {
    turn: number;
    partialText: string;
    backend?: string;
    model?: string | null;
  } | null;
  /** Actionable permission still blocking the live turn. Durable so a
   * reconnect can render the same choices and answer by permissionId. */
  permission?: {
    turn: number;
    permissionId: string;
    title: string;
    options: { optionId: string; name: string; kind: string }[];
    locations: string[];
  } | null;
  /** Whether the last rewind can be undone right now (not after the next
   * message). */
  rewind?: { undo: boolean };
  /** Latest provider-neutral task list reported by the agent (#1403). */
  tasks?: ChatTaskItem[];
}

/**
 * A durable chat session bound to one worktree (WP2 session service).
 *
 * The session is the portable object: its event log + branch survive backend
 * swaps, server restarts, and worktree reclamation. The worktree itself is a
 * disposable materialization of the branch -- pruned when idle (the
 * `gah-chat-<repo_id>-` prefix makes `gah prune` see it), rematerialized on
 * resume. A session's conversation runs with its worktree as cwd, which is
 * what makes a worktree interchangeable between models.
 */
export interface ChatSessionSummary {
  quotaHandoff?: { backend: string; backendInstance: string | null; model: string | null; reasoningEffort: string | null; reason: string; resetAt: number | null } | null;
  id: string;
  /** Node selected for the next turn; workspaces stay on their owning nodes. */
  nodeId?: string;
  workspaceNodes?: string[];
  workspaces?: Record<string, { branch: string; worktreePath: string | null }>;
  remoteWorkspace?: boolean;
  profile: string;
  /** Pull request identity for PR chats; absent for legacy, issue, and general sessions. */
  prNumber?: number;
  /** Issue identity for issue chats (the provider issue this session
   * implements); absent for other sessions. */
  issueNumber?: number;
  /** Absolute worktree path; null once the worktree was reclaimed. */
  worktreePath: string | null;
  /** Branch backing the session (survives worktree reclamation). */
  branch: string;
  /** Backend serving this session (per-session override of the profile default). */
  backend: string;
  /** Named backend account. Null/absent preserves the legacy shared backend session. */
  backendInstance?: string | null;
  /** Model override for the session's backend; null = the backend's default.
   * Applied on the session's connection before each turn. */
  model: string | null;
  /** Per-session reasoning-effort selection; null = the backend's (or the
   * profile override's) default. Applied like model: only on the session's
   * own backend, only when the backend advertises the control. */
  reasoningEffort: string | null;
  /** Explicit permission mode for this chat; null/absent inherits the
   * project default, then the global default. */
  permissionMode?: ManagerChatPermissionMode | null;
  /** Who last set permissionMode, and what it was before. */
  permissionModeChange?: { by: 'owner' | 'device'; deviceId?: string; from: ManagerChatPermissionMode | null; at: number };
  title: string | null;
  /** Present only while the automatic title remains unedited. */
  titleSuggestion?: { backend: string; backendInstance: string | null; effectiveModel: string; actualModel: string | null };
  createdAt: number;
  lastActiveAt: number;
  archivedAt: number | null;
  /** Live sessions are resumable; archived is an operator/idle outcome;
   * settled means provider state proved the work terminal. */
  outcome: 'live' | 'archived' | 'settled';
  settledAt: number | null;
  settledReason: 'merged' | 'closed' | 'delivered' | null;
  /** Pinned/starred in the chat rail so it stays at the top of the project's list. */
  pinned?: boolean;
  /** Source session id when this chat was forked from an existing conversation. */
  forkedFromSessionId?: string;
  /** Shared group id linking parallel multi-model comparison chats. */
  compareGroupId?: string;
}

/** One project's chat sessions for the cross-project picker: the profile
 * id, its config display name when the profile list resolved (else the id
 * itself), and that profile's sessions sorted by last activity. */
export interface ChatSessionProjectGroup {
  profile: string;
  profileName: string;
  sessions: ChatSessionSummary[];
}

/** One message-text hit in a chat search (GET /api/manager-chat/search). */
export interface ChatSearchMatch {
  /** Stable identity of the transcript row this hit belongs to -- the same
   * `rowId` the rendered message carries, so the client can scroll to it. */
  rowId: string;
  /** Position of the message in the chat's rendered transcript (0-based). */
  index: number;
  /** Short context window around this hit, trimmed with ellipses. */
  snippet: string;
}

/** One chat with message-text hits, plus the session identity needed to open it. */
export interface ChatSearchResult {
  profile: string;
  sessionId: string;
  title: string | null;
  branch: string;
  outcome: ChatSessionSummary['outcome'];
  prNumber?: number;
  matches: ChatSearchMatch[];
}

/** Response of GET /api/manager-chat/search?q=…&profile=…&includeArchived=1. */
export interface ChatSearchResponse {
  query: string;
  results: ChatSearchResult[];
  /** True when the result caps stopped the scan before every chat was read. */
  truncated: boolean;
  /** Log lines skipped because a single line exceeded the parse budget
   * (they are reported, never parsed in one piece). */
  skippedLines?: number;
}

export interface ChatSessionStorage {
  sessionId: string;
  /** Unknown when workspaces live on another node. */
  worktreeBytes: number | null;
  projectedReclaimBytes: number | null;
  idle: boolean;
}

export interface ChatProfileStorage {
  profile: string;
  idleDays: number;
  /** Unknown when workspaces live on another node. */
  worktreeBytes: number | null;
  projectedReclaimBytes: number | null;
  sessions: ChatSessionStorage[];
}

export interface ChatReclaimCandidate {
  profile: string;
  sessionId: string;
  outcome: 'archived' | 'settled';
  reason: 'idle' | 'merged' | 'closed' | 'delivered';
  reclaimBytes: number;
}

export interface ChatReclaimResult {
  dryRun: boolean;
  profiles: ChatProfileStorage[];
  candidates: ChatReclaimCandidate[];
  sessions: ChatSessionSummary[];
  warnings: string[];
}

/** A node offered by the new-chat flow's node step. Chat runs on the
 * central node today; workers are listed for visibility but not yet
 * chat-capable (fleet chat is future work). The local control-plane node --
 * including a `standalone` host -- is reported as `central`, so this wire
 * surface never carries the host-local `standalone` role and every consumer
 * (old or new) sees the same values. */
/** Safe node-local account metadata for a chat runner; never credentials or paths. */
export interface ChatAccountInfo {
  instance: string;
  backend: string;
  label: string;
  enabled: boolean;
  executableReady: boolean | null;
  authReady: boolean | null;
}

export interface ChatNodeInfo {
  nodeId: string;
  displayName: string;
  role: 'central' | 'worker';
  chatCapable: boolean;
  lastSeenAt: string | null;
  state?: import('./registry.js').NodeObservationState | 'unknown';
  observedAt?: string | null;
  eligible?: boolean;
  reason?: string | null;
  profiles?: string[];
}

/** WP3: a live session preview — the dedicated port proxying the dev
 * server the agent started inside the session's worktree. */
export interface ChatPreviewInfo {
  profile: string;
  sessionId: string;
  /** Port the dev server listens on inside the node. */
  devPort: number;
  /** Dedicated port the proxy listens on. */
  listenPort: number;
  /** Browser-facing URL (tailscale IP when available). */
  url: string;
}

/** An open provider issue offered by the issue → chat flow. */
export interface ChatIssueSummary {
  number: number;
  title: string;
  url: string | null;
  labels: string[];
  updatedAt: string | null;
}

/** Result of grabbing an issue into a chat session. */
export interface ChatIssueStartResult {
  session: ChatSessionSummary;
  /** True when a live session for this issue already existed and was
   * returned as-is (idempotent grab). */
  existing: boolean;
}

/** An open provider pull request offered by the PR → chat flow. */
export interface ChatPrSummary {
  number: number;
  title: string;
  url: string | null;
  author: string | null;
  headRefName: string | null;
  isDraft: boolean;
  /** Provider review state (e.g. APPROVED, CHANGES_REQUESTED) when reported. */
  reviewState: string | null;
  updatedAt: string | null;
}

/** Result of opening a chat seeded from a pull request. */
export interface ChatPrStartResult {
  session: ChatSessionSummary;
  /** True when a live session for this PR already existed and was
   * returned as-is (idempotent open). */
  existing: boolean;
}

export interface ChatPrCheckItem {
  name: string;
  status: 'pass' | 'fail' | 'pending' | 'skipped';
  url: string | null;
  workflow?: string | null;
}

export interface ChatPrChecksSummary {
  prNumber: number | null;
  prTitle: string | null;
  prUrl: string | null;
  branch: string | null;
  checks: ChatPrCheckItem[];
  passed: number;
  failed: number;
  pending: number;
}

export interface ChatRewindResult {
  /** The rewound user message, returned to the composer for editing. */
  text: string;
  /** What happened to the backend's context, in words for the user. */
  notice: string;
}

/** Backends whose manager chat adapters route tool permission requests to Parasaur. */
export const SCHEDULED_CHAT_BACKENDS: readonly string[] = ['claude', 'codex'];

/** When a scheduled chat prompt runs. Local times are `HH:MM` in the named
 * IANA time zone; `weekday` is 0 (Sunday) to 6. */
export type ScheduledChatSchedule =
  | { kind: 'once'; at: string }
  | { kind: 'interval'; every: number; unit: 'minutes' | 'hours' }
  | { kind: 'daily'; time: string; timeZone: string }
  | { kind: 'weekly'; time: string; timeZone: string; weekday: number };

/** A new chat per run, or one existing chat that every run continues. */
export type ScheduledChatTarget = { kind: 'new' } | { kind: 'session'; sessionId: string };

/** The owner-editable fields of a scheduled chat prompt. `backend` and
 * `model` are pinned for every run, whatever the target chat currently
 * uses; `model` is null only for a backend that offers no model choice. A
 * `session` target runs on that chat's node, fixed at save time. Every
 * permission request in a scheduled run waits for a person. */
export interface ScheduledChatTaskInput {
  name: string;
  prompt: string;
  profile: string;
  backend: string;
  model: string | null;
  nodeId: string | null;
  schedule: ScheduledChatSchedule;
  target: ScheduledChatTarget;
  enabled: boolean;
}

export type ScheduledChatRunOutcome = 'running' | 'succeeded' | 'cancelled' | 'failed' | 'skipped';

export interface ScheduledChatRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  outcome: ScheduledChatRunOutcome;
  /** The chat this run wrote to, once known. */
  sessionId: string | null;
  error: string | null;
}

export interface ScheduledChatTask extends ScheduledChatTaskInput {
  id: string;
  createdAt: string;
  updatedAt: string;
  /** The regular slot. Null when paused, suspended, or when a one-off run has already happened. */
  nextRunAt: string | null;
  /** An earlier or later retry after a failure; the regular slot keeps its cadence. */
  retryAt: string | null;
  /** Why the scheduler stopped this task; cleared by an edit or resume. */
  suspendedReason: string | null;
  consecutiveFailures: number;
  /** Newest first, bounded. */
  runs: ScheduledChatRun[];
  /** Chats a `new` target opened, newest first, with their title and log
   * position when the run ended. Older ones are archived only if nobody has
   * renamed or written to them since. */
  chats: ScheduledChatOwnedChat[];
}

export interface ScheduledChatOwnedChat {
  sessionId: string;
  title: string | null;
  seq: number;
}

export interface ScheduledChatTaskList {
  tasks: ScheduledChatTask[];
  /** Stored entries that failed validation; kept in the file, never run. */
  quarantined: number;
  /** Why the store refuses changes and does not schedule, if it does. */
  unavailable: string | null;
  limits: { maxTasks: number; minIntervalMinutes: number; minNewChatIntervalMinutes: number; backends: string[] };
}
