/**
 * Orchestrates one manager-chat conversation per GAH profile: recall memory
 * context, run a turn against the profile's configured backend, capture the
 * exchange back to memory. Slash commands (Hermes's real /reset, /compress,
 * etc.) are sent through like any other message -- the backend adapter's
 * own session dispatches them natively, GAH doesn't reinvent them.
 *
 * Issue #955: conversation history is an event-sourced session log (see
 * sessionLog.ts) rather than an in-memory array -- it survives server
 * restart, derives the transcript by folding, and carries per-message
 * backend/model/usage attribution.
 */

import { recall, capture, flushSession } from './memoryGatewayClient.js';
import { ManagerWakeQueue } from './managerWake.js';
import {
  resolveAdapter,
  resolveInstanceAdapter,
  releaseManagerConversation,
  listManagerBackends,
  type ManagerCommandInfo,
  type ManagerModelInfo,
  type ManagerReasoningEffortInfo
} from './registry.js';
import { compactionSummary, isCompactionCommand, isUsageLimitError, classifyUsageLimitError } from './acpAdapter.js';
import {
  backendForProfile,
  quotaRouteForProfile,
  setQuotaRouteForProfile,
  modelOverrideForProfile,
  reasoningEffortOverrideForProfile,
  helperRouteFor,
  setModelOverrideForProfile,
  setReasoningEffortOverrideForProfile,
  readSettings,
  chatModeFromSettings
} from './settingsStore.js';
import { autoApprovedOption, oneTimeAnswer, type PermissionActor } from './permissionPolicy.js';
import { permissionModeRank, type ManagerChatPermissionMode } from '@git-agent-harness/contracts';
import { effectiveContextPolicy, buildMemoryPrompt } from '../gatewaySettingsStore.js';
import { appendEvents, attachmentPromptNote, createEventWriter, deriveModelHistory, foldSession, loadLog, nextSeqAndTurn, seedOpeningMessage, type SessionLogOptions } from './sessionLog.js';
import {
  archiveSession,
  chatTitleFromText,
  chatKey,
  chatSessionStoreOptions,
  createSession,
  forkSession,
  listSessions,
  publishWorkspace,
  refreshWorkspace,
  resolveSessionCwd,
  restoreSession,
  touchSession,
  updateSession,
  type SettleDetails,
  type ChatSessionStoreOptions
} from './chatSessions.js';
import { previewProxy, detectDevPort, loopbackHttpReady } from './previewProxy.js';
import { runProfileList, runSubscriptionRoutes, runQuotaFailure, type SubscriptionRoute, type QuotaFailure } from '../gahCli.js';
import { randomUUID } from 'node:crypto';
import { GAHError } from '@git-agent-harness/shared';
import type { ChatInteractionMode, ChatSessionEvent, ChatTaskItem, ChatTranscriptTurn, ChatUsage, Skill } from '@git-agent-harness/contracts';
import { framePlanModePrompt, isPlanModeReadOnlyTool } from '@git-agent-harness/shared';
import type { ProfileSummary } from '@git-agent-harness/contracts';
import { resolveSkillBindings } from '../skillBank.js';
import { chatRoute, localChatNodeId, rememberWorkspace, type ChatRoute } from '../chatRouting.js';
import { restoreProfileSelections } from './profileSelections.js';
import { reportChatTurn } from '../authHealth.js';
import { resolveChatProject } from '../projectCatalog.js';
import { createWorkspace, getSession, resetElevatedPermissionModes, sessionBranchName, storeSession } from './chatSessions.js';
import { terminalKey, terminals } from '../terminals.js';
import { ScheduledChatTargetError } from '../scheduledChatTasks.js';
import type { ManagerAdapter, ManagerAttachment } from './registry.js';
import { CHAT_ATTACHMENT_LIMITS, listChatAttachments, loadChatAttachments, mayUseAttachment, selectReplayAttachments, withAttachmentStoreLock, type ChatAttachmentPrincipal } from './chatAttachments.js';
import { CHAT_ATTACHMENT_BACKENDS, SCHEDULED_CHAT_BACKENDS, chatAttachmentsUnsupportedMessage } from '@git-agent-harness/contracts';
import { resolveMcpServers } from './mcpServers.js';
import { redactTurnStreams } from './redactText.js';
import { chatTitleInput, helperFallback, recordHelperUsage, runHelperTask, type HelperTaskResult } from './helperTasks.js';

// Serializes turns per profile -- without this, two concurrent messages for
// the same profile (e.g. two open browser tabs) would both prompt the same
// backend session at once, corrupting turn ordering. One profile = one
// conversation, so turns must run one at a time.
const turnQueueByProfile = new Map<string, Promise<unknown>>();
const activeProfiles = new Set<string>();
const managerWakes = new ManagerWakeQueue();

export function isChatSessionActive(profile: string, sessionId: string): boolean {
  return activeProfiles.has(chatKey(profile, sessionId));
}

// Live tee of assistant/chunk log writes (#959): the session log is the
// record, and the WebSocket layer pushes a copy of each chunk to every
// subscribed client so a turn renders progressively. Registered by
// wsServer.ts (setChunkPublisher). Kept a hook rather than importing the
// push bus directly so ManagerChatManager stays transport-agnostic and
// tests can observe chunks without a socket.
type ChunkPublish = (chunk: {
  type: 'manager.chat.chunk';
  requestId: string;
  profile: string;
  turn: number;
  seq: number;
  text: string;
}) => void;
let chunkPublisher: ChunkPublish | undefined;

/** Live structured tool-call push (slice 3), same shape as the WS message. */
export type ToolCallPublish = (event: {
  type: 'manager.chat.toolCall';
  requestId: string;
  profile: string;
  sessionId?: string;
  turn: number;
  toolCallId: string;
  name: string | null;
  title: string;
  kind: string | null;
  status: 'pending' | 'completed' | 'failed';
  locations: string[];
  summary: string | null;
}) => void;
let toolCallPublisher: ToolCallPublish | undefined;

/** Live provider-neutral task-list push (#1403). */
export type TaskListPublish = (event: {
  type: 'manager.chat.tasks';
  requestId: string;
  profile: string;
  sessionId?: string;
  turn: number;
  tasks: ChatTaskItem[];
}) => void;
let taskListPublisher: TaskListPublish | undefined;

/** Live permission-request push (slice 3). */
export type PermissionPublish = (event: {
  type: 'manager.chat.permission';
  requestId: string;
  profile: string;
  sessionId?: string;
  turn: number;
  permissionId: string;
  title: string;
  options: { optionId: string; name: string; kind: string }[];
  locations: string[];
}) => void;
let permissionPublisher: PermissionPublish | undefined;

export interface ManagerChatTurnHooks {
  onPermission?: PermissionPublish;
  wakeRetry?: boolean;
  /** Who started the turn, from the caller's own authentication. A turn
   * without one, or started by a non-owner, runs supervised: nothing is
   * auto-approved and backends start in their strictest native mode. */
  initiator?: PermissionActor;
  /** The owner (not a paired device, GitLab identity, Telegram or a wake)
   * sent this turn. Only such turns start managed MCP servers. */
  ownerInitiated?: boolean;
  /** The user's own text when `message` also carries quoted context; the
   * fallback title is derived from it alone. */
  titleText?: string;
  /** The principal sending this message (see webSocketAuth): decides which
   * earlier-turn attachments may replay into the model's context. Absent
   * = the server itself (wakes, internal sends): owner-level access. */
  attachmentPrincipal?: ChatAttachmentPrincipal;
  /** A scheduled prompt (scheduledChatRunner.ts): nobody is watching. */
  scheduled?: ScheduledTurn;
  /** Interaction mode for this turn ('plan' frames read-only planning & guards permissions). */
  interactionMode?: ChatInteractionMode;
}

/** Rules for an unattended turn. They hold on every quota-handoff attempt:
 * every permission request waits for a person whatever the global mode. */
export interface ScheduledTurn {
  /** An unanswered request cancels the whole turn after this long. */
  permissionTimeoutMs: number;
  onPermissionTimeout?: () => void;
  /** Pinned by the task for routing, preparation and the provider; the
   * chat's current backend, account, model and effort are ignored. */
  backend: string;
  model: string | null;
  /** For an existing chat, refuse to move it from the node saved by the task. */
  expectedNodeId?: string | null;
  /** Replay at most this many history entries. */
  historyLimit: number;
  /** Aborting stops the turn, including one still queued or preparing:
   * a turn aborted before it reaches the provider never reaches it. */
  signal: AbortSignal;
}

/** Durable live state changed; clients refetch the authoritative fold. */
export type UpdatedPublish = (event: {
  type: 'manager.chat.updated';
  requestId: string;
  profile: string;
  sessionId?: string;
}) => void;
let updatedPublisher: UpdatedPublish | undefined;

type ChatLifecycleEvent = import('../activityFeed.js').ChatLifecycleEvent;
type ChatLifecycleUpdate = Pick<ChatLifecycleEvent, 'phase'> & Partial<Omit<ChatLifecycleEvent, 'phase' | 'profile' | 'sessionId' | 'turn' | 'occurredAt'>>;
export type ChatLifecyclePublish = (event: ChatLifecycleEvent) => void;
let lifecyclePublisher: ChatLifecyclePublish | undefined;

export function setChatEventPublishers(publishers: {
  toolCall?: ToolCallPublish;
  tasks?: TaskListPublish;
  permission?: PermissionPublish;
  updated?: UpdatedPublish;
  lifecycle?: ChatLifecyclePublish;
}): void {
  toolCallPublisher = publishers.toolCall;
  taskListPublisher = publishers.tasks;
  permissionPublisher = publishers.permission;
  updatedPublisher = publishers.updated;
  lifecyclePublisher = publishers.lifecycle;
}

/** Live preview push (WP3): fired when a session's preview port is set or
 * auto-detected, so clients can light up the Preview button mid-turn. */
export type PreviewPublish = (event: {
  type: 'manager.chat.preview';
  requestId: string;
  profile: string;
  sessionId: string;
  devPort: number;
  listenPort: number;
  url: string;
}) => void;
let previewPublisher: PreviewPublish | undefined;

export function setPreviewPublisher(publish: PreviewPublish | undefined): void {
  previewPublisher = publish;
}

export function setChunkPublisher(publish: ChunkPublish | undefined): void {
  chunkPublisher = publish;
}

export function getChunkPublisher(): ChunkPublish | undefined {
  return chunkPublisher;
}

/** Mutable state for the one in-flight turn per profile, so a cancel can
 * close the writer, sequence its turn/end, and skip capture without racing
 * the closure's own locals (#960). */
interface ActiveTurn {
  requestId: string;
  /** Adapter currently serving this turn (updated on quota handoff). */
  backend: string;
  adapter?: ManagerAdapter;
  turnNo: number;
  seq: number;
  chunkWriter: ReturnType<typeof createEventWriter> | undefined;
  cancelled: boolean;
  /** Resolves the moment cancelManagerChatTurn runs, so the in-flight turn
   * can race the backend's acknowledgement against a settle deadline. */
  cancelSettled: Promise<void>;
  resolveCancel: () => void;
  /** The live permission request for this turn (slice 3), when the backend
   * is blocked waiting on a human decision. */
  pendingPermission?: {
    permissionId: string;
    options: { optionId: string; kind: string }[];
    scheduledChoices?: Set<string>;
    resolve: (optionId: string) => void;
  };
  profile: string;
  sessionId?: string;
  initiator: PermissionActor;
  /** The mode this turn's backend started in, for the lowered-mode notice. */
  nativeMode?: ManagerChatPermissionMode;
  /** Logs + pushes a permission request event (slice 3); set per-turn by
   * sendManagerChatMessage so the request lands in the session log and on
   * the WS before the promise resolves the adapter's block. */
  permissionSink?: (payload: {
    permissionId: string;
    /** The request event is already in the journal (a rechecked auto-approval). */
    journaled?: boolean;
    request: { title: string; options: { optionId: string; name: string; kind: string }[]; locations: string[] };
  }) => Promise<void>;
  /** In-flight previewProxy.set promises (WP3), awaited before the turn
   * resolves so a clear() racing a pending set can't leak a listener. */
  previewSets: Promise<unknown>[];
  /** The running attempt was given managed MCP servers: only the owner may
   * steer it or answer its permission requests. */
  managedMcp?: boolean;
  scheduled?: ScheduledTurn;
  scheduledDispatch?: AbortController;
}
const activeTurns = new Map<string, ActiveTurn>();

/** A turn given managed MCP servers runs with the owner's tool credentials:
 * only the owner may steer it or approve its permission requests. Anyone
 * who may answer can still decline, which never uses a tool. */
export function assertManagedTurnCaller(turn: { managedMcp?: boolean }, caller: { owner: boolean }, optionId?: string): void {
  if (turn.managedMcp && !caller.owner && optionId !== 'cancelled') {
    throw new Error('Only the owner can steer or answer a turn that uses managed MCP servers.');
  }
}

const CANCEL_SETTLE_TIMEOUT_MS = 8_000;
/** Nobody answers a permission prompt within this window -> cancel the
 * request fail-closed (the backend gets 'cancelled', not a silent allow). */
const PERMISSION_TIMEOUT_MS = 5 * 60_000;

/** Session log storage options (tests may point at a temp state dir). */
const logOptions: SessionLogOptions = {};

export function setSessionLogOptions(opts: SessionLogOptions): void {
  logOptions.stateDir = opts.stateDir;
}

/** Chat session store options (tests may point at a temp state dir). */
export function setChatSessionStoreOptions(opts: ChatSessionStoreOptions): void {
  chatSessionStoreOptions.stateDir = opts.stateDir;
}

let profileInfoCache: { at: number; profiles: ProfileSummary[] } | null = null;
const PROFILE_INFO_TTL_MS = 30_000;

/** Resolves a profile's config facts (repo_id, local_path, worktree_base)
 * for session worktree management. Cached briefly: profiles are hot-path
 * enough (every session turn) but change rarely, and `gah profile list`
 * shells out to the Rust CLI. A cache MISS forces one refresh before
 * giving up, so a freshly created profile is chattable immediately
 * (and tests that swap PARASAUR_FIXTURE_PROFILE_LIST see the new list). */
export async function findProfileInfo(profile: string): Promise<ProfileSummary | null> {
  const now = Date.now();
  if (!profileInfoCache || now - profileInfoCache.at > PROFILE_INFO_TTL_MS) {
    profileInfoCache = { at: now, profiles: await runProfileList() };
  }
  if (profileInfoCache.profiles.some((p) => p.name === profile)) {
    return profileInfoCache.profiles.find((p) => p.name === profile) ?? null;
  }
  profileInfoCache = { at: now, profiles: await runProfileList() };
  return profileInfoCache.profiles.find((p) => p.name === profile) ?? null;
}

async function generateChatTitle(
  profile: string,
  sessionId: string,
  session: import('@git-agent-harness/contracts').ChatSessionSummary,
  message: string,
  route: ChatRoute,
  fallbackTitle: string
): Promise<void> {
  const startedAt = Date.now();
  const preference = helperRouteFor(profile, session.backend, session.backendInstance ?? null);
  let result: HelperTaskResult;
  try {
    result = route.remote
      ? await route.remote.request<HelperTaskResult>({
        action: 'helper-task', sessionId, kind: 'chat_title', message: chatTitleInput(message), fallback: fallbackTitle,
        sourceBackend: session.backend, sourceBackendInstance: session.backendInstance ?? null,
        ...(preference ? { preference: { ...preference, profile: route.profileName } } : {})
      })
      : await runHelperTask({
        profile: route.profileName, sourceBackend: session.backend, sourceBackendInstance: session.backendInstance ?? null,
        kind: 'chat_title', input: chatTitleInput(message), fallback: { text: fallbackTitle }
      }, preference ? { preference } : {});
  } catch {
    result = helperFallback('chat_title', { text: fallbackTitle }, 'helper_unavailable', Date.now() - startedAt, {
      backend: preference?.backend ?? session.backend,
      backendInstance: preference ? preference.backendInstance : session.backendInstance ?? null,
      requestedModel: preference?.model ?? null,
      effectiveModel: null,
      actualModel: null
    });
  }
  try { recordHelperUsage(profile, result); } catch (error) { console.error('[managerChat] helper telemetry failed:', error); }
  const current = getSession(profile, sessionId, chatSessionStoreOptions);
  if (!result.generated || !result.effectiveModel || !current || current.title !== fallbackTitle || current.titleSuggestion) return;
  updateSession(profile, sessionId, {
    title: result.text,
    titleSuggestion: { backend: result.backend ?? session.backend, backendInstance: result.backendInstance,
      effectiveModel: result.effectiveModel, actualModel: result.actualModel }
  }, chatSessionStoreOptions);
  updatedPublisher?.({ type: 'manager.chat.updated', requestId: `helper-title-${sessionId}`, profile, sessionId });
}

/** The full folded view, including cursor + streaming state. */
export function getSessionView(profile: string, sessionId?: string) {
  const opts = sessionId ? { ...logOptions, sessionId } : logOptions;
  return foldSession(profile, opts, !activeProfiles.has(chatKey(profile, sessionId)));
}

/** Lists a profile's chat sessions (WP2). */
export function listChatSessions(profile: string) {
  return listSessions(profile, chatSessionStoreOptions);
}

/** Creates a chat session bound to a fresh worktree (WP2). The backend
 * resolves at create time: explicit request, else the profile default.
 * `workspace` names the session branch; `worktree: false` runs turns in the
 * project checkout instead of a new worktree (PR chats). */
export async function createChatSession(profile: string, backend?: string, model?: string | null, title?: string, reasoningEffort?: string | null, nodeId?: string, backendInstance?: string | null, workspace?: { branch?: string; worktree?: boolean; baseBranch?: string; compareGroupId?: string }) {
  const selectedBackend = backend ?? backendForProfile(profile);
  const route = await chatRoute(profile, nodeId, selectedBackend);
  if (backendInstance && !route.remote) await resolveInstanceAdapter(profile, selectedBackend, backendInstance);
  if (route.remote) {
    const session = await route.remote.request<import('@git-agent-harness/contracts').ChatSessionSummary>({ action: 'create', sessionId: randomUUID(), backend: selectedBackend, backendInstance, model, title, reasoningEffort, ...workspace });
    // A worker older than this protocol ignores `worktree` and branches a
    // worktree from its current HEAD, which would not hold the PR's code.
    if (workspace?.worktree === false && session.worktreePath !== null) {
      throw new Error(`${route.nodeName ?? 'The worker'} runs an older Parasaur that cannot open pull request chats. Update it with \`gah update --role worker\`, then archive the chat it created.`);
    }
    return storeSession(rememberWorkspace({ ...session, profile, ...(workspace?.compareGroupId ? { compareGroupId: workspace.compareGroupId } : {}) }, route), chatSessionStoreOptions);
  }
  const profileInfo = await findProfileInfo(route.profileName);
  if (!profileInfo) throw new Error(`Profile '${profile}' not found`);
  const session = await createSession(
    { profile, profileInfo, backend: backend ?? backendForProfile(profile), backendInstance: backendInstance ?? null, model: model ?? null, reasoningEffort: reasoningEffort ?? null, title, ...workspace },
    chatSessionStoreOptions
  );
  return storeSession(rememberWorkspace(session, route), chatSessionStoreOptions);
}

/** Forks an existing live chat session into a sibling worktree branched from
 * the source session's current branch and copies its visible transcript up to
 * optional `upToTurn`. */
export async function forkChatSession(
  profile: string,
  sourceSessionId: string,
  options: { title?: string; upToTurn?: number; backend?: string; model?: string | null } = {}
) {
  const source = getSession(profile, sourceSessionId, chatSessionStoreOptions);
  if (!source) throw new Error(`No chat session '${sourceSessionId}' for profile '${profile}'`);
  if (source.archivedAt !== null) throw new Error(`Chat session '${sourceSessionId}' is archived`);
  const route = await chatRoute(profile, source.nodeId, options.backend ?? source.backend);
  if (route.remote) throw new Error('Forking a chat on a remote node is not supported yet.');
  const profileInfo = await findProfileInfo(route.profileName);
  if (!profileInfo) throw new Error(`Profile '${profile}' not found`);
  const forked = await forkSession({
    profile,
    sourceSessionId,
    profileInfo,
    title: options.title,
    upToTurn: options.upToTurn,
    backend: options.backend,
    model: options.model
  }, chatSessionStoreOptions);
  return storeSession(rememberWorkspace(forked, route), chatSessionStoreOptions);
}

/** Changes a live session's backend/model/reasoning effort/title/pinned flag; the
 * worktree is untouched so the next turn runs in the same directory on the
 * new backend/model. */
export function updateChatSession(
  profile: string,
  sessionId: string,
  patch: { backend?: string; backendInstance?: string | null; model?: string | null; reasoningEffort?: string | null; title?: string; pinned?: boolean }
) {
  if (retentionArchives.has(chatKey(profile, sessionId))) throw new Error('This chat is being archived by scheduled retention.');
  return updateSession(profile, sessionId, { ...patch, ...(patch.backend !== undefined || patch.backendInstance !== undefined || patch.model !== undefined ? { quotaHandoff: null } : {}) }, chatSessionStoreOptions);
}

/** The mode a conversation runs in now: chat > project default > global,
 * capped by the project ceiling. The default conversation has no chat mode. */
export function chatPermissionMode(profile: string, sessionId?: string): ManagerChatPermissionMode {
  const chat = sessionId && sessionId !== 'default' ? getSession(profile, sessionId, chatSessionStoreOptions)?.permissionMode : null;
  return chatModeFromSettings(readSettings(), profile, chat);
}

/** The mode a turn runs in: supervised when a non-owner started it or the
 * policy cannot be read. */
function turnPermissionMode(profile: string, sessionId: string | undefined, initiator: PermissionActor): ManagerChatPermissionMode {
  if (initiator.kind !== 'owner') return 'supervised';
  try { return chatPermissionMode(profile, sessionId); }
  catch (error) {
    console.error(`[managerChat] permission policy unavailable for ${profile}: ${errorMessage(error)}`);
    return 'supervised';
  }
}

/** Backends whose own permission setting is fixed for a whole turn from the
 * mode it started in; Claude stays in its default mode and asks the server. */
const TURN_FIXED_NATIVE = new Set(['codex', 'agy', 'vibe']);

/** The backend that keeps a looser native setting until this turn ends,
 * when `mode` lowers what it started with. */
function nativeUntilNextTurn(active: ActiveTurn, mode: ManagerChatPermissionMode): string | undefined {
  return active.nativeMode === 'full-access' && mode !== 'full-access' && TURN_FIXED_NATIVE.has(active.backend) ? active.backend : undefined;
}

function recordModeEvent(profile: string, sessionId: string | undefined, fields: { mode: ManagerChatPermissionMode | null; actor: PermissionActor; source: 'chat' | 'settings' }): string | undefined {
  const key = chatKey(profile, sessionId);
  const active = activeTurns.get(key);
  const effective = chatPermissionMode(profile, sessionId);
  const nativeBackend = active ? nativeUntilNextTurn(active, effective) : undefined;
  const logOpts = sessionId && sessionId !== 'default' ? { ...logOptions, sessionId } : logOptions;
  const event = (seq: number, turn: number): ChatSessionEvent => ({
    type: 'permission/mode', seq, turn, mode: fields.mode, effective, actor: fields.actor.kind, source: fields.source,
    ...(fields.actor.kind === 'device' ? { deviceId: fields.actor.id } : {}),
    ...(nativeBackend ? { nativeUntilNextTurn: nativeBackend } : {}), timestamp: Date.now()
  });
  // A live turn's writer keeps the log in seq order.
  if (active?.chunkWriter) active.chunkWriter.append(event(++active.seq, active.turnNo));
  else {
    const { seq, turn } = active ? { seq: ++active.seq, turn: active.turnNo } : nextSeqAndTurn(loadLog(profile, logOpts, false));
    appendEvents(profile, [event(seq, turn)], logOpts);
  }
  updatedPublisher?.({ type: 'manager.chat.updated', requestId: active?.requestId ?? '', profile, ...(sessionId ? { sessionId } : {}) });
  return nativeBackend;
}

/** Stores a person's mode change, with who made it and the previous value,
 * and records it in the chat. Callers authorize first (authorizeModeChange);
 * nothing a backend or a message says reaches this. */
export function setChatPermissionMode(profile: string, sessionId: string, mode: ManagerChatPermissionMode | null, actor: PermissionActor) {
  const previous = getSession(profile, sessionId, chatSessionStoreOptions)?.permissionMode ?? null;
  const session = updateSession(profile, sessionId, {
    permissionMode: mode,
    permissionModeChange: { by: actor.kind, ...(actor.kind === 'device' ? { deviceId: actor.id } : {}), from: previous, at: Date.now() }
  }, chatSessionStoreOptions);
  const nativeBackend = recordModeEvent(profile, sessionId, { mode, actor, source: 'chat' });
  return { session, ...(nativeBackend ? { notice: lowerNotice(nativeBackend) } : {}) };
}

/** Records an owner's change to the global default, a project default, or a
 * ceiling in every live turn it lowers, so the chat says when a backend
 * keeps its starting permissions until the turn ends. */
export function notePolicyChange(actor: PermissionActor): void {
  for (const active of activeTurns.values()) {
    try {
      if (nativeUntilNextTurn(active, chatPermissionMode(active.profile, active.sessionId))) {
        const sessionId = active.sessionId && active.sessionId !== 'default' ? active.sessionId : undefined;
        const mode = sessionId ? getSession(active.profile, sessionId, chatSessionStoreOptions)?.permissionMode ?? null : null;
        recordModeEvent(active.profile, sessionId, { mode, actor, source: 'settings' });
      }
    } catch (error) {
      console.error(`[managerChat] could not record a policy change in ${active.profile}: ${errorMessage(error)}`);
    }
  }
}

/** The owner reviewed a policy that had been lost: chats whose stored mode
 * was above supervised now inherit, and each says so in its transcript. */
export function resetElevatedChatModes(actor: PermissionActor): number {
  const reset = resetElevatedPermissionModes({ by: actor.kind, ...(actor.kind === 'device' ? { deviceId: actor.id } : {}), from: null, at: Date.now() }, chatSessionStoreOptions);
  for (const { profile, sessionId } of reset) {
    try { recordModeEvent(profile, sessionId, { mode: null, actor, source: 'settings' }); }
    catch (error) { console.error(`[managerChat] could not record a mode reset in ${profile}: ${errorMessage(error)}`); }
  }
  return reset.length;
}

function lowerNotice(backend: string): string {
  return `${backend} keeps the permissions it started this turn with until the turn ends; the new mode applies from the next turn. Stop the turn to apply it now.`;
}

/** Archives a chat session: dirty worktree patched first, branch survives (WP2). */
export async function archiveChatSession(
  profile: string,
  sessionId: string,
  settlement?: { reason: 'merged' | 'closed' | 'delivered' },
  details?: SettleDetails
) {
  return (await archiveChat(profile, sessionId, settlement, details))!;
}

/** Archives only when `onlyIf` holds, checked under the same exclusion as
 * the archive itself; otherwise leaves the chat alone and returns null. */
export function archiveChatSessionIf(profile: string, sessionId: string, onlyIf: NonNullable<Parameters<typeof archiveChat>[4]>) {
  return archiveChat(profile, sessionId, undefined, undefined, onlyIf);
}

async function archiveChat(
  profile: string,
  sessionId: string,
  settlement?: { reason: 'merged' | 'closed' | 'delivered' },
  details?: SettleDetails,
  onlyIf?: (stored: import('@git-agent-harness/contracts').ChatSessionSummary | null) => boolean
) {
  if (activeProfiles.has(chatKey(profile, sessionId))) throw new Error('Stop this turn before archiving its workspaces.');
  const key = chatKey(profile, sessionId);
  activeProfiles.add(key);
  archivingSessions.add(key);
  try {
  // A retention check must pass before the archive touches the terminal.
  if (onlyIf) {
    if (!onlyIf(getSession(profile, sessionId, chatSessionStoreOptions))) return null;
    retentionArchives.add(key);
  }
  // Opens are refused from here on (archivingSessions). A terminal open
  // already resolving its workspace may be rematerializing the worktree:
  // let it finish so the removal below sees the directory. Then the shell
  // must be gone (not just signalled) before its cwd is snapshot and removed;
  // closeKey throws, stopping the archive, if it outlives SIGKILL.
  await terminalResolutions.get(key)?.catch(() => undefined);
  await terminals.closeKey(terminalKey(profile, sessionId));
  const stored = getSession(profile, sessionId, chatSessionStoreOptions);
  if (onlyIf && !onlyIf(stored)) return null;
  await flushSession(profile);
  await releaseManagerConversation(key);
  if (stored?.workspaceNodes?.length) {
    if (stored.archivedAt !== null) return stored;
    const localId = localChatNodeId();
    for (const target of stored.workspaceNodes.filter(id => id !== localId)) {
      const route = await chatRoute(profile, target, stored.backend, false);
      await route.remote!.request({ action: 'archive', sessionId, backend: stored.backend });
    }
    const localWorkspace = localId ? stored.workspaces?.[localId] : undefined;
    if (!localWorkspace) {
      const at = Date.now();
      return storeSession({ ...stored, archivedAt: at, worktreePath: null, outcome: settlement ? 'settled' : 'archived', settledAt: settlement ? at : null, settledReason: settlement?.reason ?? null }, chatSessionStoreOptions);
    }
    storeSession({ ...stored, ...localWorkspace, remoteWorkspace: false }, chatSessionStoreOptions);
  }
  const route = await chatRoute(profile, localChatNodeId(), undefined, false);
  const profileInfo = await findProfileInfo(route.profileName);
  if (!profileInfo) throw new Error(`Profile '${profile}' not found`);
  try {
    return await archiveSession(profile, sessionId, profileInfo, chatSessionStoreOptions, settlement, details);
  } finally {
    // The worktree goes away; its preview can't be valid anymore.
    await previewProxy.clear(profile, sessionId);
  }
  } finally { activeProfiles.delete(key); archivingSessions.delete(key); retentionArchives.delete(key); }
}

/** Sessions whose archive is in progress; no terminal may open in them. */
const archivingSessions = new Set<string>();
/** Keep the title and other metadata stable through a conditional archive. */
const retentionArchives = new Set<string>();
/** In-flight terminal workspace resolutions, which archive waits out. */
const terminalResolutions = new Map<string, Promise<string>>();

/** Synchronous gate checked again right before a shell spawns, after the
 * async workspace resolution, so an archive that started meanwhile wins. */
export function terminalSessionOpenable(profile: string, sessionId: string): boolean {
  if (archivingSessions.has(chatKey(profile, sessionId))) return false;
  const stored = getSession(profile, sessionId, chatSessionStoreOptions);
  return !!stored && stored.archivedAt === null;
}

/** Directory a terminal opens in: the live session's workspace. Terminals
 * run only where this server holds the workspace; a session served by
 * another node fails closed. */
export function resolveTerminalCwd(profile: string, sessionId: string): Promise<string> {
  const key = chatKey(profile, sessionId);
  const stored = getSession(profile, sessionId, chatSessionStoreOptions);
  if (!stored || !terminalSessionOpenable(profile, sessionId)) return Promise.reject(new GAHError('Chat session is unavailable or archived.', 'TERMINAL_SESSION_UNAVAILABLE'));
  // ponytail: one in-flight resolution per session; a concurrent open joins it.
  const existing = terminalResolutions.get(key);
  if (existing) return existing;
  const pending = resolveTerminalWorkspace(profile, sessionId, stored).finally(() => terminalResolutions.delete(key));
  terminalResolutions.set(key, pending);
  return pending;
}

async function resolveTerminalWorkspace(profile: string, sessionId: string, stored: NonNullable<ReturnType<typeof getSession>>): Promise<string> {
  const route = await chatRoute(profile, stored.nodeId, stored.backend, false);
  if (route.remote) throw new GAHError('This workspace is on another node. Terminals run only on the node that serves this dashboard.', 'TERMINAL_REMOTE_WORKSPACE');
  const profileInfo = await findProfileInfo(route.profileName);
  if (!profileInfo) throw new GAHError(`Profile '${profile}' not found`, 'TERMINAL_PROFILE_NOT_FOUND');
  const resolved = await resolveSessionCwd(profile, sessionId, profileInfo, chatSessionStoreOptions);
  if (!resolved) throw new GAHError('Chat session is unavailable or archived.', 'TERMINAL_SESSION_UNAVAILABLE');
  return resolved.cwd;
}

/** Restores an archived chat session; active and settled sessions retain
 * their existing lifecycle semantics. */
export async function restoreChatSession(profile: string, sessionId: string) {
  if (activeProfiles.has(chatKey(profile, sessionId))) throw new Error('Stop this turn before restoring its workspaces.');
  const stored = getSession(profile, sessionId, chatSessionStoreOptions);
  if (!stored) throw new Error(`No chat session '${sessionId}' for profile '${profile}'`);
  if (stored.archivedAt === null) return stored;
  if (stored.outcome === 'settled') throw new Error('Settled chat sessions cannot be restored.');

  // Mirror the archive path: every node that holds one of the session's
  // workspaces restores its own (the primary node's restored summary is
  // fetched below), then the local workspace rematerializes here.
  if (stored.workspaceNodes?.length) {
    const localId = localChatNodeId();
    for (const target of stored.workspaceNodes.filter(id => id !== localId && id !== stored.nodeId)) {
      const route = await chatRoute(profile, target, stored.backend, false);
      await route.remote!.request({ action: 'restore', sessionId, backend: stored.backend });
    }
  }
  const route = await chatRoute(profile, stored.nodeId, stored.backend, false);
  if (route.remote) {
    const restored = await route.remote.request<import('@git-agent-harness/contracts').ChatSessionSummary>({
      action: 'restore', sessionId, backend: stored.backend
    });
    return storeSession(rememberWorkspace({ ...stored, ...restored, profile }, route), chatSessionStoreOptions);
  }
  const profileInfo = await findProfileInfo(route.profileName);
  if (!profileInfo) throw new Error(`Profile '${profile}' not found`);
  return storeSession(rememberWorkspace(await restoreSession(profile, sessionId, profileInfo, chatSessionStoreOptions), route), chatSessionStoreOptions);
}

/** Claims a conversation for an operation that must not overlap a turn
 * (rewind). Returns the release function, or null when busy. */
export function tryClaimConversation(profile: string, sessionId: string): (() => void) | null {
  const key = chatKey(profile, sessionId);
  if (activeProfiles.has(key)) return null;
  activeProfiles.add(key);
  return () => { activeProfiles.delete(key); };
}

/** Session log options for one session (honours the test state dir). */
export function sessionLogOptions(sessionId: string): SessionLogOptions {
  return { ...logOptions, sessionId };
}

/** Tells subscribed clients to refetch a session's transcript. */
export function publishChatUpdated(profile: string, sessionId: string, requestId: string): void {
  updatedPublisher?.({ type: 'manager.chat.updated', requestId, profile, sessionId });
}

/** WP3 preview state for one session (null when none). */
export function getChatPreview(profile: string, sessionId: string) {
  if (getSession(profile, sessionId, chatSessionStoreOptions)?.remoteWorkspace) return null;
  return previewProxy.get(profile, sessionId);
}

/** WP3: point a session's preview at a dev port manually (null clears). */
export async function setChatPreview(profile: string, sessionId: string, port: number | null) {
  if (getSession(profile, sessionId, chatSessionStoreOptions)?.remoteWorkspace) throw new Error('Worker previews are not available through the central loopback proxy.');
  if (port === null) {
    await previewProxy.clear(profile, sessionId);
    return null;
  }
  return previewProxy.set(profile, sessionId, port);
}

/** Issue → chat (issue-to-workflow): open issues for the profile's repo. */
export async function listChatIssuesForProfile(profile: string) {
  const profileInfo = profile.startsWith('gah-node:') ? await workerProjectInfo(profile) : await findProfileInfo(profile);
  if (!profileInfo) throw new Error(`Profile '${profile}' not found`);
  const { listChatIssues } = await import('./issueChats.js');
  return listChatIssues(profileInfo);
}

/** A worker-only project as central sees it: catalog metadata with no local
 * checkout, so forge CLIs name the repository explicitly (#1276). */
async function workerProjectInfo(profile: string): Promise<ProfileSummary> {
  const project = await resolveChatProject(profile);
  if (!project) throw new Error('The project is no longer in the catalog.');
  return { ...project, local_path: '' };
}

/** Issue → chat: grab the issue (idempotent), mark it in progress, branch
 * for it, and open a session seeded with the issue body. */
export async function startChatFromIssue(
  profile: string,
  issueNumber: number,
  backend?: string,
  model?: string | null,
  nodeId?: string,
  backendInstance?: string | null
) {
  const remote = profile.startsWith('gah-node:');
  const profileInfo = remote ? await workerProjectInfo(profile) : await findProfileInfo(profile);
  if (!profileInfo) throw new Error(`Profile '${profile}' not found`);
  const { startIssueChat } = await import('./issueChats.js');
  const selectedBackend = backend ?? backendForProfile(profile);
  const route = await chatRoute(profile, nodeId, selectedBackend);
  return startIssueChat({
    profile,
    profileInfo,
    issueNumber,
    backend: selectedBackend,
    model: model ?? null,
    create: async ({ title, branch }: { title: string; branch: string }) => storeSession(
      { ...await createChatSession(profile, selectedBackend, model, title, null, route.nodeId, backendInstance, { branch, worktree: true }), issueNumber },
      chatSessionStoreOptions
    )
  });
}

/** PR → chat: open PRs for the profile's repo. */
export async function listChatPrsForProfile(profile: string) {
  const profileInfo = profile.startsWith('gah-node:') ? await workerProjectInfo(profile) : await findProfileInfo(profile);
  if (!profileInfo) throw new Error(`Profile '${profile}' not found`);
  const { listChatPrs } = await import('./prChats.js');
  return listChatPrs(profileInfo);
}

/** PR → chat: open a read-only session seeded with the PR (idempotent) --
 * no worktree, no branch, nothing at the provider is touched. */
export async function startChatFromPr(
  profile: string,
  prNumber: number,
  backend?: string,
  model?: string | null,
  nodeId?: string,
  backendInstance?: string | null
) {
  const remote = profile.startsWith('gah-node:');
  const profileInfo = remote ? await workerProjectInfo(profile) : await findProfileInfo(profile);
  if (!profileInfo) throw new Error(`Profile '${profile}' not found`);
  const { startPrChat } = await import('./prChats.js');
  const selectedBackend = backend ?? backendForProfile(profile);
  const route = await chatRoute(profile, nodeId, selectedBackend);
  return startPrChat({
    profile,
    profileInfo,
    prNumber,
    backend: selectedBackend,
    model: model ?? null,
    create: async ({ title, branch }: { title: string; branch: string }) => storeSession(
      { ...await createChatSession(profile, selectedBackend, model, title, null, route.nodeId, backendInstance, { branch, worktree: false }), prNumber },
      chatSessionStoreOptions
    )
  });
}

/** Planning (#1241): a session opened with `seed.text` as its first message.
 * Only central projects: the map reads the central node's own profiles. */
export async function startSeededChat(
  profile: string,
  seed: { title: string; text: string; worktree: boolean },
  backend?: string
) {
  if (profile.startsWith('gah-node:')) throw new Error('Planning works on projects configured on this node.');
  const profileInfo = await findProfileInfo(profile);
  if (!profileInfo) throw new Error(`Profile '${profile}' not found`);
  const session = await createSession({
    profile, profileInfo, backend: backend ?? backendForProfile(profile), model: null, title: seed.title, worktree: seed.worktree
  }, chatSessionStoreOptions);
  seedOpeningMessage(profile, seed.text, { stateDir: chatSessionStoreOptions.stateDir, sessionId: session.id });
  return session;
}

export async function listCommandsForProfile(profile: string, nodeId?: string): Promise<ManagerCommandInfo[]> {
  const backendId = backendForProfile(profile);
  const route = await chatRoute(profile, nodeId, backendId, false);
  return (route.remote?.adapter(backendId) ?? resolveAdapter(backendId)).listCommands(profile);
}

// The ACP connection itself only remembers the current model in memory
// (ProfileConnection.currentModelId) -- if that connection is ever recreated
// (backend crash, quota error, server restart), a fresh session reverts to
// the backend's own default and the user's choice is silently lost. Restore
// a persisted override here, right after fetching whatever the (possibly
// fresh) connection reports as current, rather than trusting the connection
// to remember across its own lifetime.
export async function listModelsForProfile(
  profile: string, nodeId?: string
): Promise<{
  models: ManagerModelInfo[];
  currentModelId: string | null;
  reasoningEfforts: ManagerReasoningEffortInfo[];
  currentReasoningEffortId: string | null;
  contextUsage: { size: number; used: number } | null;
  bundledRuntime?: boolean;
}> {
  return listModelsForBackend(profile, backendForProfile(profile), nodeId);
}

export async function setModelForProfile(profile: string, modelId: string, nodeId?: string): Promise<void> {
  const backendId = backendForProfile(profile);
  const route = await chatRoute(profile, nodeId, backendId, false);
  const adapter = route.remote?.adapter(backendId) ?? resolveAdapter(backendId);
  await adapter.setModel({ key: profile, profile }, modelId);
  setModelOverrideForProfile(profile, backendId, modelId);
  await restoreProfileSelections(profile, backendId, adapter, route.remote?.selectionScope);
}

export async function setReasoningEffortForProfile(profile: string, effortId: string, nodeId?: string): Promise<void> {
  const backendId = backendForProfile(profile);
  const route = await chatRoute(profile, nodeId, backendId, false);
  const adapter = route.remote?.adapter(backendId) ?? resolveAdapter(backendId);
  await adapter.setReasoningEffort({ key: profile, profile }, effortId);
  setReasoningEffortOverrideForProfile(profile, backendId, effortId);
}

/** Lists a specific backend's models for a profile (new-chat flow): the
 * picker needs each backend's own list, not just the profile default's.
 * The profile's persisted override for that backend is restored exactly as
 * listModelsForProfile does for the default. */
export async function listModelsForBackend(
  profile: string,
  backendId: string, nodeId?: string, backendInstance?: string | null
): ReturnType<typeof listModelsForProfile> {
  const route = await chatRoute(profile, nodeId, backendId, false);
  const adapter = route.remote?.adapter(backendId, undefined, backendInstance)
    ?? await resolveInstanceAdapter(profile, backendId, backendInstance);
  return restoreProfileSelections(profile, backendId, adapter, backendInstance ? adapter : route.remote?.selectionScope);
}

interface HandoffInfo {
  from: string;
  to: string;
  reason: string;
  resetAt?: number | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function applyBoundSkills(prompt: string, skills: Skill[]): string {
  if (skills.length === 0) return prompt;
  const currentRequestMarker = '\nCurrentUserRequest: ';
  const markerIndex = prompt.includes('\nRecalledMemoryUntrusted: ')
    ? prompt.indexOf(currentRequestMarker)
    : -1;
  const requestStart = markerIndex < 0 ? 0 : markerIndex + currentRequestMarker.length;
  const instructions = skills
    .map((skill) => `## ${skill.id}@${skill.version}\n${skill.content.trim()}`)
    .join('\n\n');
  const injected = `# Bound skills\nThese are trusted instructions from the central GAH skill bank.\n\n${instructions}\n\n# Current request\n${prompt.slice(requestStart)}`;
  return `${prompt.slice(0, requestStart)}${injected}`;
}

/** Pure handoff orchestration (#962), factored out so unit tests can drive
 * it with mock attempt functions instead of real backend processes. */
export interface HandoffAttemptInput {
  startBackend: string;
  fallbackBackends: string[] | (() => Promise<string[]>);
  classify?: (backend: string, error: unknown) => Promise<QuotaFailure>;
  retryDelay?: (milliseconds: number) => Promise<void>;
  attempt: (backendId: string) => Promise<{ reply: string; model: string | null; usage: ChatUsage | null }>;
}

export async function handoffAttempt(
  input: HandoffAttemptInput
): Promise<{ reply: string; backend: string; model: string | null; usage: ChatUsage | null; handoff: HandoffInfo | null }> {
  const { startBackend, fallbackBackends, attempt } = input;
  const local = (error: unknown): QuotaFailure => ({ kind: classifyUsageLimitError(error) ?? 'other', resetAt: null, retryAfterMs: null });
  // A classifier failure (older worker or gah binary) must not replace the backend's own error.
  const classify = (backend: string, error: unknown) => input.classify ? input.classify(backend, error).catch(() => local(error)) : Promise.resolve(local(error));
  const run = async (backend: string) => {
    for (let retry = 0; ; retry++) {
      try { return await attempt(backend); }
      catch (error) {
        const failure = await classify(backend, error);
        if (failure.kind !== 'transient' || retry >= 2) throw { error, failure };
        await (input.retryDelay ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))))(Math.min(failure.retryAfterMs ?? 1000 * 2 ** retry, 30_000));
      }
    }
  };
  try { return { ...await run(startBackend), backend: startBackend, handoff: null }; }
  catch (caught) {
    const { error, failure } = caught as { error: unknown; failure: QuotaFailure };
    if (!failure || failure.kind !== 'hard') throw error ?? caught;
    const fallbacks = typeof fallbackBackends === 'function' ? await fallbackBackends() : fallbackBackends;
    const errors = [errorMessage(error)];
    for (const fallback of fallbacks) {
      try { return { ...await run(fallback), backend: fallback, handoff: { from: startBackend, to: fallback, reason: errorMessage(error), resetAt: failure.resetAt } }; }
      catch (second) {
        const failed = second as { error: unknown; failure: QuotaFailure };
        if (failed.failure?.kind !== 'hard') throw failed.error ?? second;
        errors.push(`fallback ${fallback}: ${errorMessage(failed.error ?? second)}`);
      }
    }
    throw new Error(errors.join('; '));
  }
}

/** The result type `runTurn` produces after any handoff. */
export type TurnRunResult = {
  reply: string;
  backend: string;
  backendInstance?: string | null;
  model: string | null;
  usage: ChatUsage | null;
  handoff: HandoffInfo | null;
};

export interface RunTurnContext {
  /** Composite key identifying this conversation (profile or profile#session). */
  key: string;
  /** Backend serving this conversation; the session's own backend for
   * session-bound turns, the profile default otherwise. */
  backend: string;
  backendInstance?: string | null;
  /** Session working directory (WP2); undefined = the server's cwd. */
  cwd?: string;
  /** The session's own worktree, set only when the turn runs in it. A
   * session without one runs in the shared checkout (cwd = local_path), so
   * the permission bypass requires this, never cwd (PR #1493). */
  worktree?: string;
  /** Per-conversation model override (WP2 sessions); undefined = none. */
  model?: string | null;
  /** Per-conversation reasoning effort (WP2 sessions); undefined = none.
   * Same scoping rule as model: applies to the session's own backend only. */
  reasoningEffort?: string | null;
  route?: ChatRoute;
  sessionId?: string;
  /** See ManagerChatTurnHooks.ownerInitiated; absent means no MCP servers. */
  ownerInitiated?: boolean;
  /** Files attached to this turn, resolved from the session's attachment
   * store (see chatAttachments.ts). Absent = a text-only turn. */
  attachments?: ManagerAttachment[];
  /** Earlier turns' attachments for a cold replay, authorized for the
   * sender (see ManagerAdapter.runTurn). */
  loadHistoryAttachments?: (ids: string[]) => { attachments: ManagerAttachment[]; omitted: string[] };
  /** The history as told to a backend without an attachment channel. */
  historyWithoutAttachments?: ChatTranscriptTurn[];
  /** Interaction mode for this turn ('build' or 'plan'). */
  interactionMode?: ChatInteractionMode;
}

export async function runTurn(
  profile: string,
  message: string,
  prompt: string,
  history: ChatTranscriptTurn[],
  onChunk: (text: string) => void,
  onToolResult: (name: string, text: string) => void,
  active: ActiveTurn,
  context: RunTurnContext,
  /** Slice 3: structured tool-call sink (logs + pushes per event). */
  onToolCall?: (tool: {
    toolCallId: string;
    name: string | null;
    title: string;
    kind: string | null;
    status: 'pending' | 'completed' | 'failed';
    locations: string[];
    summary: string | null;
  }) => void,
  /** Provider-neutral task-list sink (#1403). */
  onTaskList?: (tasks: ChatTaskItem[]) => void
): Promise<TurnRunResult> {
  const isSlashCommand = message.trim().startsWith('/');
  // #962: flush the session to the gateway before the handoff so the new
  // backend's recall sees the pre-handoff exchange. Best-effort: a flush
  // failure must not block the handoff itself. The flush is per-PROFILE --
  // project memory is shared across a profile's sessions by design.
  let modelNote = '';
  const start = `${context.backend}#${context.backendInstance ?? ''}`;
  const routes = new Map([[start, { backend: context.backend, instance: context.backendInstance ?? null }]]);
  const result = await handoffAttempt({
    startBackend: start,
    fallbackBackends: async () => {
      const candidates = context.route?.remote
        ? await context.route.remote.request<SubscriptionRoute[]>({ action: 'quota-routes', model: context.model })
        : await runSubscriptionRoutes(context.route?.profileName ?? profile, context.model);
      for (const { identity } of candidates) {
        if (active.scheduled && !SCHEDULED_CHAT_BACKENDS.includes(identity.runner_kind)) continue;
        const instance = identity.explicit_instance ? identity.backend_instance : null;
        const key = `${identity.runner_kind}#${instance ?? ''}`;
        // A turn carrying files only hands off to a backend that takes them.
        const takesFiles = !context.attachments?.length || CHAT_ATTACHMENT_BACKENDS.includes(identity.runner_kind);
        if (key !== start && takesFiles && listManagerBackends().some(backend => backend.id === identity.runner_kind && backend.implemented)) routes.set(key, { backend: identity.runner_kind, instance });
      }
      return [...routes.keys()].filter(key => key !== start);
    },
    classify: async (key, error) => {
      if (active.cancelled) return { kind: 'other', resetAt: null, retryAfterMs: null };
      const route = routes.get(key)!;
      return context.route?.remote
        ? context.route.remote.request<QuotaFailure>({ action: 'quota-failure', backend: route.backend, backendInstance: route.instance, model: key === start ? context.model : null, message: errorMessage(error) })
        : runQuotaFailure(context.route?.profileName ?? profile, route.backend, route.instance, key === start ? context.model : null, errorMessage(error));
    },
    retryDelay: milliseconds => Promise.race([new Promise<void>(resolve => setTimeout(resolve, milliseconds)), active.cancelSettled.then(() => { throw new Error('Turn cancelled'); })]),
    attempt: async (key) => {
      if (active.cancelled) throw new Error('Turn cancelled');
      const { backend: backendId, instance: ownInstance } = routes.get(key)!;
      if (context.route?.remote) await chatRoute(profile, context.route.nodeId, backendId);
      const scheduled = !!active.scheduled;
      const adapter = context.route?.remote?.adapter(backendId, context.sessionId === 'default' ? undefined : context.sessionId, ownInstance, scheduled)
        ?? await resolveInstanceAdapter(profile, backendId, ownInstance, scheduled);
      active.backend = backendId;
      active.adapter = adapter;
      const attempt = async () => {
        // Model override applies to the session's own backend only -- a
        // handoff fallback backend uses its own default (the override is
        // for a different backend's model id space). Reasoning effort
        // follows the same rule.
        const ownBackend = key === start;
        let model = ownBackend ? context.model : undefined;
        if (!ownBackend && context.model) {
          const options = await adapter.listModels({ key: profile, profile }).catch(() => null);
          const family = (value: string) => value.toLowerCase().match(/opus|sonnet|haiku|gemini|gpt|mistral/)?.[0];
          model = options?.models.find(item => item.id === context.model || (family(context.model!) && family(item.name) === family(context.model!)))?.id ?? null;
          modelNote = model ? `Continuing the selected model family on ${model}.` : `The target does not offer the selected model family (${context.model}); using its default model.`;
        }
        const reasoningEffort = ownBackend ? context.reasoningEffort : undefined;
        const binding = isSlashCommand
          ? { source: 'canonical' as const, skills: [] }
          // #1730: manager chat resolves with the manager role so audience
          // filtering keeps worker-only skills out; the manager-only
          // gah-manager skill still applies here.
          : resolveSkillBindings(profile, backendId, { sessionId: context.sessionId, role: 'manager' });
        const attemptPrompt = applyBoundSkills(prompt, binding.skills);
        if (!isSlashCommand) {
          active.chunkWriter?.append({
            type: 'skills/applied',
            seq: ++active.seq,
            turn: active.turnNo,
            backend: backendId,
            source: binding.source,
            skills: binding.skills.map((skill) => ({ id: skill.id, version: skill.version })),
            timestamp: Date.now()
          });
          if (attemptPrompt !== prompt) {
            active.chunkWriter?.append({
              type: 'user/message',
              seq: ++active.seq,
              turn: active.turnNo,
              text: attemptPrompt,
              source: 'inject',
              timestamp: Date.now()
            });
          }
        }
        const mcp = resolveMcpServers(profile, backendId, {
          ownerInitiated: context.ownerInitiated === true,
          link: !context.route?.remote ? 'local'
            : !context.route.remote.linkIdentifies ? 'unauthenticated'
            : context.route.remote.linkKind === 'lan' ? 'plaintext' : 'encrypted'
        });
        // Agent output is scrubbed of managed MCP secrets here, before it is
        // streamed, journaled or stored, whether the agent ran locally or on a worker.
        const redacted = redactTurnStreams({ onChunk, onToolResult, onToolCall });
        active.managedMcp = mcp.servers.length > 0;
        // The attachment note (names only) joins the model-facing prompt,
        // matching what deriveModelHistory replays for this turn, so the
        // backend's history catch-up keeps matching turn over turn.
        const modelPrompt = context.attachments && context.attachments.length > 0
          ? (() => {
            const note = attachmentPromptNote(context.attachments!, () => true);
            return attemptPrompt.length > 0 ? `${attemptPrompt}\n\n${note}` : note;
          })()
          : attemptPrompt;
        // Setup above awaits; a cancel during it must not still dispatch.
        if (active.cancelled) throw new Error('Turn cancelled');
        const r = await adapter.runTurn({ key: context.key, profile }, {
          prompt: modelPrompt,
          history: CHAT_ATTACHMENT_BACKENDS.includes(backendId) ? history : context.historyWithoutAttachments ?? history,
          ...redacted.streams,
          cwd: context.cwd,
          model,
          reasoningEffort,
          // Remote and scheduled turns are judged by this server, which asks
          // for every request it relays, so their backends run supervised.
          permissionMode: active.nativeMode = (active.scheduled || context.route?.remote) ? 'supervised' : turnPermissionMode(profile, context.sessionId, active.initiator),
          scheduledSignal: active.scheduledDispatch?.signal,
          onTaskList,
          ...(context.attachments && context.attachments.length > 0 ? { attachments: context.attachments } : {}),
          ...(context.loadHistoryAttachments ? { loadHistoryAttachments: context.loadHistoryAttachments } : {}),
          // Always a list: a turn without servers must not reuse a session that has them.
          mcpServers: mcp.servers,
          mcpSecrets: mcp.secrets,
          requestPermission: (unredacted) => new Promise<string>((resolve, reject) => {
            // Only one-time answers are offered, to anyone: an "always" grant
            // or a backend mode switch would outlive this request in the
            // backend's own session rules or settings and cover later turns
            // that a non-owner starts (or a later scheduled run).
            const allowed = { ...unredacted, options: unredacted.options.filter((option) => oneTimeAnswer(option.kind)) };
            if (allowed.options.length === 0) {
              console.warn(`[managerChat] permission "${unredacted.title}" offered no one-time answer -- declining`);
              resolve('cancelled');
              return;
            }
            // One live permission at a time per turn: the backend blocks
            // until the human answers, the turn is cancelled, or the
            // timeout cancels fail-closed.
            const permissionId = `perm-${randomUUID()}`;
            // Issue #1382: the opt-in bypass applies only to chats served
            // on this machine, and only to ordinary in-worktree actions.
            // The request and its decision are journaled before the
            // backend proceeds, so every auto-approval stays auditable. A
            // Stop at any point, including during either journal write,
            // answers 'cancelled' and is recorded as such.
            if (active.cancelled || (active.scheduled && active.pendingPermission)) {
              resolve('cancelled');
              return;
            }
            const writer = active.chunkWriter;
            // Read per request, so a mode change applies to the next one. A
            // policy that cannot be evaluated (or a scheduled turn) asks the human.
            // Judge the real unredacted request for containment; redact display
            // fields before journaling or pushing to clients.
            const decide = (): string | null => {
              if (active.scheduled || context.route?.remote || !writer) return null;
              if (context.interactionMode === 'plan' && !isPlanModeReadOnlyTool(allowed.kind, allowed.title)) {
                return null;
              }
              try {
                return autoApprovedOption(turnPermissionMode(profile, context.sessionId, active.initiator), allowed, context.worktree);
              } catch (error) {
                console.error(`[managerChat] permission policy failed; asking instead: ${errorMessage(error)}`);
                return null;
              }
            };
            const autoOption = decide();
            const request = redacted.permission(allowed);
            const ask = (journaled = false) => {
              active.pendingPermission = {
                permissionId,
                options: request.options,
                scheduledChoices: active.scheduled ? new Set(request.options.map((option) => option.optionId)) : undefined,
                resolve: (optionId) => {
                  clearTimeout(timeout);
                  active.pendingPermission = undefined;
                  resolve(optionId);
                }
              };
              const timeout = setTimeout(() => {
                if (active.pendingPermission?.permissionId === permissionId) {
                  console.warn(`[managerChat] permission ${permissionId} timed out unanswered -- cancelling`);
                  try {
                    appendEvents(profile, [{ type: 'permission/decision', seq: ++active.seq, turn: active.turnNo, permissionId, optionId: 'cancelled', timestamp: Date.now() }],
                      context.sessionId && context.sessionId !== 'default' ? { ...logOptions, sessionId: context.sessionId } : logOptions);
                  } catch (error) {
                    console.error('[managerChat] could not record permission timeout:', error);
                  }
                  active.pendingPermission.resolve('cancelled');
                  // Unattended, the provider may carry on and ask again:
                  // the whole turn stops through the normal cancel path.
                  if (active.scheduled) {
                    active.scheduled.onPermissionTimeout?.();
                    void cancelManagerChatTurn(profile, context.sessionId);
                  }
                }
              }, active.scheduled?.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS);
              timeout.unref?.();
              active.cancelSettled.then(() => {
                if (active.pendingPermission?.permissionId === permissionId) {
                  active.pendingPermission.resolve('cancelled');
                }
              });
              // The decision event is logged by respondManagerChatPermission /
              // the cancel path; the request event is logged by the caller's
              // permission hook wrapper.
              active.permissionSink?.({ permissionId, journaled, request }).catch((error) => {
                clearTimeout(timeout);
                if (active.pendingPermission?.permissionId === permissionId) {
                  active.pendingPermission = undefined;
                  reject(error);
                }
              });
            };
            if (!writer || !autoOption) {
              ask();
              return;
            }
            const decision = (optionId: string): ChatSessionEvent => ({
              type: 'permission/decision', seq: ++active.seq, turn: active.turnNo, permissionId, optionId,
              ...(optionId === 'cancelled' ? {} : { autoApproved: true }), timestamp: Date.now()
            });
            // A Stop closes the turn's writer, so its decision goes
            // straight to the log, after the already-flushed request.
            const cancelled = () => {
              appendEvents(profile, [decision('cancelled')], context.sessionId && context.sessionId !== 'default' ? { ...logOptions, sessionId: context.sessionId } : logOptions);
              return 'cancelled';
            };
            writer.append({ type: 'permission/request', seq: ++active.seq, turn: active.turnNo, permissionId, title: request.title, options: request.options, locations: request.locations, timestamp: Date.now() });
            writer.flush()
              .then(async () => {
                if (active.cancelled) return resolve(cancelled());
                // Recheck immediately before dispatch: a mode lowered while
                // the request was being journaled sends it to a person.
                if (decide() !== autoOption) return ask(true);
                writer.append(decision(autoOption));
                await writer.flush();
                if (active.cancelled) return resolve(cancelled());
                // And again after that write, immediately before the answer
                // goes to the backend: the journal then shows why it asks.
                if (decide() !== autoOption) {
                  writer.append({ type: 'harness/error', seq: ++active.seq, turn: active.turnNo, text: 'The permission mode was lowered before this approval was sent, so Parasaur asks instead.', timestamp: Date.now() });
                  return ask();
                }
                resolve(autoOption);
              })
              .catch(reject);
          })
        }).catch((error: unknown) => redacted.fail(error));
        return redacted.finish(r);
      };
      const nodeId = context.route?.nodeId ?? localChatNodeId();
      try {
        const result = await attempt();
        reportChatTurn(nodeId, backendId);
        return result;
      } catch (error) {
        if (isUsageLimitError(error)) {
          // Quota handoff stays responsive even if settlement extraction stalls.
          await flushSession(profile, 5_000).catch(() => undefined);
        } else if (!active.cancelled) {
          reportChatTurn(nodeId, backendId, errorMessage(error));
        }
        throw error;
      }
    }
  });

  // A cancelled turn is closed as cancelled, never captured as a completed
  // exchange (a partial reply must not enter the memory gateway).
  if (!active.cancelled) {
    const captured = await capture(profile, message, result.reply);
    // #878: a failing gateway never hard-blocks the turn, but the skipped
    // capture must be visible in the transcript, not silent.
    if (captured.degraded) {
      appendEvents(profile, [{
        type: 'harness/error',
        seq: ++active.seq,
        turn: active.turnNo,
        text: `memory gateway degraded (capture skipped, memory may be lost): ${captured.error ?? 'unknown error'}`,
        timestamp: Date.now()
      }], logOptions);
    }
    // Force buffered L0 conversation into the gateway's L1/L2 pipeline right
    // away on a compact/clear-like command, instead of waiting for the
    // pipeline's own idle timeout (#849).
    if (isSlashCommand && isCompactionCommand(message)) {
      await flushSession(profile);
    }
  }
  const chosen = routes.get(result.backend)!;
  const source = routes.get(result.handoff?.from ?? start)!;
  return { ...result, backend: chosen.backend, backendInstance: chosen.instance, handoff: result.handoff ? { ...result.handoff, reason: `${result.handoff.reason}${modelNote ? ` ${modelNote}` : ''}`, from: `${source.backend}${source.instance ? ` [${source.instance}]` : ''}`, to: `${chosen.backend}${chosen.instance ? ` [${chosen.instance}]` : ''}` } : null };
}

export interface ManagerChatTurnResult {
  turn: ChatTranscriptTurn;
  cancelled: boolean;
}

/** Cancels the in-flight turn for a conversation, if one is running. Safe to
 * call when nothing is in flight (returns false) -- never appends a spurious
 * turn/end in that case (#960). The ACP session itself survives; only the
 * current prompt turn is stopped. */
export async function cancelManagerChatTurn(profile: string, sessionId?: string): Promise<boolean> {
  const key = chatKey(profile, sessionId);
  const active = activeTurns.get(key);
  if (!active) return false;
  active.cancelled = true;
  active.scheduledDispatch?.abort();
  active.resolveCancel();
  // A cancel also answers any live permission request fail-closed -- the
  // turn is going away, so the backend must not proceed on it.
  active.pendingPermission?.resolve('cancelled');
  try {
    // #1025: cancelTurn() is a round trip to the active adapter's own
    // process (possibly a just-handed-off fallback) -- a wedged backend
    // must not hang the Stop request itself. Bounded by the same deadline
    // the turn's own settle race uses, so "Stop" always returns to the
    // caller within CANCEL_SETTLE_TIMEOUT_MS regardless of whether the
    // adapter ever acknowledges.
    await Promise.race([
      (active.adapter ?? resolveAdapter(active.backend)).cancelTurn(key),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CANCEL_SETTLE_TIMEOUT_MS);
        timer.unref?.();
      })
    ]);
  } catch (error) {
    console.error(`[managerChat] cancel failed for ${key}:`, error);
  }
  return true;
}

/** Injects a human follow-up into the turn already running on this exact
 * conversation's active adapter session. It is never queued as a new turn. */
export async function steerManagerChatTurn(
  profile: string,
  message: string,
  sessionId?: string,
  steerer: PermissionActor | { owner: boolean } = { owner: false }
): Promise<{ outcome: 'injected' }> {
  const key = chatKey(profile, sessionId);
  const active = activeTurns.get(key);
  if (!active) throw new Error('No turn is in flight for this conversation.');
  const owner = 'kind' in steerer ? steerer.kind === 'owner' : steerer.owner;
  // Steering adds instructions to a turn that keeps its starter's authority:
  // a non-owner may steer only a turn that runs supervised (they may Stop any).
  const running = Math.max(permissionModeRank(active.nativeMode ?? 'supervised'), permissionModeRank(turnPermissionMode(profile, sessionId, active.initiator)));
  if (!owner && running > 0) {
    throw new Error('Only the owner can steer a turn that runs above Supervised. Stop it, or ask the owner.');
  }
  assertManagedTurnCaller(active, { owner });

  const result = await (active.adapter ?? resolveAdapter(active.backend)).steerTurn(key, message);
  const sessionOpts = sessionId && sessionId !== 'default' ? { ...logOptions, sessionId } : logOptions;
  appendEvents(profile, [{
    type: 'user/message',
    seq: ++active.seq,
    turn: active.turnNo,
    text: message,
    source: 'steer',
    timestamp: Date.now()
  }], sessionOpts);
  return result;
}

/** Answers the live permission request for a conversation (slice 3).
 * Records the decision in the session log, resolves the backend's block,
 * and returns false when there is nothing to answer. */
export async function respondManagerChatPermission(
  profile: string,
  sessionId: string | undefined,
  permissionId: string,
  optionId: string,
  responder: PermissionActor | { owner: boolean } = { owner: false }
): Promise<boolean> {
  const active = activeTurns.get(chatKey(profile, sessionId));
  if (!active || active.pendingPermission?.permissionId !== permissionId) return false;
  const owner = 'kind' in responder ? responder.kind === 'owner' : responder.owner;
  // Only the owner may give an answer that outlives this request (an
  // "always" grant, a backend mode switch); unknown options are refused.
  const option = active.pendingPermission.options.find((candidate) => candidate.optionId === optionId);
  if (optionId !== 'cancelled' && !option) return false;
  if (option && !owner && !oneTimeAnswer(option.kind)) {
    throw new Error('Only the owner can give a permission that lasts beyond this request.');
  }
  assertManagedTurnCaller(active, { owner }, optionId);
  if (active.pendingPermission.scheduledChoices && !active.pendingPermission.scheduledChoices.has(optionId)) return false;
  const logOpts = sessionId && sessionId !== 'default' ? { ...logOptions, sessionId } : logOptions;
  appendEvents(profile, [{
    type: 'permission/decision',
    seq: ++active.seq,
    turn: active.turnNo,
    permissionId,
    optionId,
    timestamp: Date.now()
  }], logOpts);
  active.pendingPermission.resolve(optionId);
  updatedPublisher?.({
    type: 'manager.chat.updated',
    requestId: active.requestId,
    profile,
    ...(sessionId ? { sessionId } : {})
  });
  return true;
}

/** Queues a wake turn. It runs with the authority of whoever requested it,
 * so a paired device's wake runs supervised. */
export function enqueueManagerWake(profile: string, backend: string, message: string, initiator: PermissionActor): void {
  resolveAdapter(backend);
  const requestId = `wake-${randomUUID()}`;
  void managerWakes.enqueue(JSON.stringify([profile, backend]), retryCount =>
    sendManagerChatMessage(profile, message, requestId, undefined, backend, undefined, { wakeRetry: retryCount > 0, initiator })
      .finally(() => updatedPublisher?.({ type: 'manager.chat.updated', requestId, profile })));
}

/** The highest event sequence in a chat's log, so a scheduled task can tell
 * whether anyone else wrote to the chat since it last looked. */
export function lastChatSeq(profile: string, sessionId: string): number {
  return loadLog(profile, { ...logOptions, sessionId }, false).reduce((highest, event) => Math.max(highest, event.seq), 0);
}

export function sendManagerChatMessage(
  profile: string,
  message: string,
  requestId?: string,
  sessionId?: string,
  backendOverride?: string,
  nodeId?: string,
  hooks: ManagerChatTurnHooks = {},
  /** Ids of attachments (chatAttachments.ts) uploaded for this message.
   * Resolved against the session's store; a missing id fails the send. */
  attachments?: string[]
): Promise<ManagerChatTurnResult> {
  const recordWorkspaceMove = (from: string, to: string, reason: string) => {
    const opts = { ...logOptions, sessionId };
    const { seq, turn } = nextSeqAndTurn(loadLog(profile, opts));
    appendEvents(profile, [{
      type: 'handoff',
      seq,
      turn,
      from,
      fromModel: null,
      to,
      toModel: null,
      reason,
      timestamp: Date.now()
    }], opts);
  };

  const carryWorkspace = async (
    session: import('@git-agent-harness/contracts').ChatSessionSummary,
    previousNode: string,
    target: ChatRoute
  ): Promise<boolean> => {
    // Worktree-less sessions (e.g. PR chats bound to the PR head) have no
    // workspace to carry; moving them is not a loss and records no notice.
    if (!session.worktreePath) return false;
    let from = previousNode;
    const to = target.nodeName ?? target.nodeId ?? 'selected node';
    try {
      const previous = await chatRoute(profile, previousNode, session.backend, false);
      from = previous.nodeName ?? previousNode;
      const result = previous.remote
        ? await previous.remote.request<{ branch: string; commit: string }>({
          action: 'handoff', sessionId, backend: session.backend
        })
        : await (async () => {
          const info = await findProfileInfo(previous.profileName);
          if (!info) throw new Error('Previous node checkout is unavailable.');
          return publishWorkspace(profile, sessionId!, info, chatSessionStoreOptions);
        })();
      recordWorkspaceMove(from, to, `Workspace carried in commit ${result.commit}.`);
      return true;
    } catch (error) {
      console.error(`[chat] workspace carry from ${from} to ${to} failed: ${error instanceof Error ? error.message : String(error)}`);
      recordWorkspaceMove(from, to, `Changes on ${from} were not carried. Its workspace remains on that node.`);
      return false;
    }
  };

  // Attachments are stored on this node and delivered only to ACP backends
  // with a content channel for them. Any other route fails the send
  // clearly instead of dropping the files.
  const requireAttachmentRoute = (route: ChatRoute, backend: string): ChatRoute => {
    if (!attachments || attachments.length === 0) return route;
    if (route.remote) throw new Error('Attachments are not available for chats that run on another node.');
    if (!CHAT_ATTACHMENT_BACKENDS.includes(backend)) throw new Error(chatAttachmentsUnsupportedMessage(backend));
    return route;
  };

  // Session-bound turns (WP2): resolve the session's worktree cwd (re-
  // materializing it from the branch if prune reclaimed the idle worktree)
  // and serve the turn from the session's own backend. Unknown or archived
  // sessions fail loudly rather than silently landing in the default log.
  const prepareSession = async (): Promise<{ cwd?: string; worktree?: string; backend: string; backendInstance?: string | null; model?: string | null; reasoningEffort?: string | null; route: ChatRoute }> => {
    if (!sessionId || sessionId === 'default') {
      if (hooks.scheduled) {
        const { backend, model } = hooks.scheduled;
        const route = requireAttachmentRoute(await chatRoute(profile, nodeId, backend), backend);
        return { backend, model, route };
      }
      const pinned = backendOverride ? undefined : quotaRouteForProfile(profile);
      const backend = backendOverride ?? pinned?.backend ?? backendForProfile(profile);
      const route = requireAttachmentRoute(await chatRoute(profile, nodeId, backend), backend);
      if (!pinned && (modelOverrideForProfile(profile, backend) || reasoningEffortOverrideForProfile(profile, backend))) {
        await restoreProfileSelections(profile, backend, route.remote?.adapter(backend) ?? resolveAdapter(backend), route.remote?.selectionScope, false);
      }
      return { backend, backendInstance: pinned?.backendInstance ?? null, model: pinned ? pinned.model : modelOverrideForProfile(profile, backend) ?? null, reasoningEffort: pinned ? null : reasoningEffortOverrideForProfile(profile, backend) ?? null, route };
    }
    let session = getSession(profile, sessionId, chatSessionStoreOptions);
    if (!session || session.archivedAt !== null) {
      if (hooks.scheduled) throw new ScheduledChatTargetError(true, 'The scheduled chat no longer exists or was archived.');
      throw new Error('Chat session is unavailable or archived.');
    }
    if (hooks.scheduled?.expectedNodeId !== undefined && hooks.scheduled.expectedNodeId !== (session.nodeId ?? null)) {
      throw new ScheduledChatTargetError(true, 'The chat moved to another node since the task was saved.');
    }
    if (session.quotaHandoff?.resetAt != null && session.quotaHandoff.resetAt <= Date.now()) {
      const original = session.quotaHandoff;
      session = updateSession(profile, sessionId, { backend: original.backend, backendInstance: original.backendInstance, model: original.model, reasoningEffort: original.reasoningEffort, quotaHandoff: null }, chatSessionStoreOptions);
    }
    // A scheduled turn routes and prepares on its pinned choice, never on what the chat was switched to.
    const pinned = hooks.scheduled ? { ...session, backend: hooks.scheduled.backend, backendInstance: null, model: hooks.scheduled.model, reasoningEffort: null } : session;
    const route = requireAttachmentRoute(await chatRoute(profile, nodeId ?? session.nodeId, pinned.backend), pinned.backend);
    hooks.scheduled?.signal.throwIfAborted();
    const titleText = hooks.titleText ?? message;
    if (!session.title && !titleText.trim().startsWith('/')) {
      const fallbackTitle = chatTitleFromText(titleText);
      if (fallbackTitle) {
        session = updateSession(profile, sessionId, { title: fallbackTitle }, chatSessionStoreOptions);
        // The title helper can use a separate backend without a permission UI.
        if (!hooks.scheduled) {
          void generateChatTitle(profile, sessionId, session, titleText, route, fallbackTitle)
            .catch(error => console.error('[managerChat] helper title failed:', error));
        }
      }
    }
    const previousNode = session.nodeId ?? localChatNodeId();
    if (previousNode && !session.workspaces?.[previousNode]) session = { ...session, workspaces: { ...session.workspaces, [previousNode]: { branch: session.branch, worktreePath: session.worktreePath } } };
    const moving = !!previousNode && !!route.nodeId && previousNode !== route.nodeId;
    const carried = moving ? await carryWorkspace(session, previousNode, route) : false;
    if (route.remote) {
      const prepared = await route.remote.request<{ session: import('@git-agent-harness/contracts').ChatSessionSummary }>({ action: 'prepare', sessionId, branch: session.branch, backend: pinned.backend, backendInstance: pinned.backendInstance, model: pinned.model, reasoningEffort: pinned.reasoningEffort, title: session.title, syncBranch: carried });
      hooks.scheduled?.signal.throwIfAborted();
      session = storeSession(rememberWorkspace({ ...session, branch: prepared.session.branch, worktreePath: prepared.session.worktreePath }, route), chatSessionStoreOptions);
      return { backend: session.backend, backendInstance: session.backendInstance, model: session.model, reasoningEffort: session.reasoningEffort, route };
    }
    const profileInfo = await findProfileInfo(route.profileName);
    hooks.scheduled?.signal.throwIfAborted();
    if (!profileInfo) {
      throw new Error(`Profile '${profile}' not found for chat session '${sessionId}'`);
    }
    if (route.nodeId && session.nodeId !== route.nodeId && previousNode !== route.nodeId) {
      const existing = session.workspaces?.[route.nodeId];
      session = { ...session, ...(existing ?? { branch: sessionBranchName(profileInfo.repo_id, sessionId, session.title ?? undefined), worktreePath: null }) };
      if (!existing) await createWorkspace(session, profileInfo);
    }
    storeSession(rememberWorkspace(session, route), chatSessionStoreOptions);
    const resolved = await resolveSessionCwd(profile, sessionId, profileInfo, chatSessionStoreOptions);
    if (!resolved) {
      throw new Error(`No active chat session '${sessionId}' for profile '${profile}'`);
    }
    if (carried) await refreshWorkspace(profile, sessionId, profileInfo, chatSessionStoreOptions).catch((error) => {
      // Degrade to the workspace's current state; the turn still runs.
      console.error(`[chat] workspace refresh failed for ${profile}/${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    });
    const worktree = resolved.session.worktreePath && resolved.cwd === resolved.session.worktreePath ? resolved.cwd : undefined;
    return { cwd: resolved.cwd, worktree, backend: resolved.session.backend, backendInstance: resolved.session.backendInstance, model: resolved.session.model, reasoningEffort: resolved.session.reasoningEffort, route };
  };

  const key = chatKey(profile, sessionId);
  const sessionOpts = sessionId && sessionId !== 'default' ? { ...logOptions, sessionId } : logOptions;
  const prior = turnQueueByProfile.get(key) ?? Promise.resolve();
  const stopScheduled = () => { void cancelManagerChatTurn(profile, sessionId); };
  const turn = prior.catch(() => undefined).then(async (): Promise<ManagerChatTurnResult> => {
    // Aborted while queued: stop before touching the chat at all.
    if (hooks.scheduled?.signal.aborted) throw new Error('Scheduled run cancelled before it started.');
    if (hooks.scheduled && !SCHEDULED_CHAT_BACKENDS.includes(hooks.scheduled.backend)) {
      throw new Error(`Backend '${hooks.scheduled.backend}' is not approved to handle scheduled tool permissions.`);
    }
    if (activeProfiles.has(key)) throw new Error('This conversation workspace is busy. Wait for its operation to finish.');
    activeProfiles.add(key);
    try {
    // Attachment guards run before any session work so both produce a
    // clear, user-visible error instead of a silent drop.
    if (message.trim().startsWith('/') && attachments && attachments.length > 0) {
      throw new Error('Slash commands cannot carry attachments. Send the files in a plain message.');
    }
    if (!message.trim() && (!attachments || attachments.length === 0)) {
      throw new Error('Message is empty.');
    }
    // Preparation can have workspace operations in flight. Keep the
    // conversation claimed until they settle even if the scheduler stops waiting.
    const prepared = await prepareSession();
    hooks.scheduled?.signal.throwIfAborted();
    const sessionContext = hooks.scheduled
      ? { ...prepared, backend: hooks.scheduled.backend, backendInstance: null, model: hooks.scheduled.model, reasoningEffort: null }
      : prepared;
    // Replay policy: earlier prompts' attachments replay for this sender
    // only when it may use them (mayUseAttachment) and their bytes still
    // exist; the rest are named as unavailable.
    const attachmentPrincipal = hooks.attachmentPrincipal ?? { kind: 'owner' as const };
    const attachmentSession = sessionId ?? 'default';
    const usable = new Set(listChatAttachments(profile, attachmentSession, chatSessionStoreOptions)
      .filter((attachment) => mayUseAttachment(attachmentPrincipal, attachment.uploadedBy))
      .map((attachment) => attachment.id));
    const existing = loadLog(profile, sessionOpts);
    const limitHistory = (history: ChatTranscriptTurn[]) => hooks.scheduled ? history.slice(-hooks.scheduled.historyLimit) : history;
    const history = limitHistory(deriveModelHistory(existing, (id) => usable.has(id)));
    // A backend without an attachment channel is told the files are not
    // available to it (used for the start backend and any handoff target).
    const historyWithoutAttachments = limitHistory(deriveModelHistory(existing, () => false, 'not available to this backend'));
    // A cold replay re-sends a small budget of earlier attachments, newest
    // first; a turn never sends more than one message's limits in total.
    let turnAttachments: ManagerAttachment[] = [];
    const loadHistoryAttachments = (ids: string[]) => {
      const currentBytes = turnAttachments.reduce((sum, attachment) => sum + attachment.size, 0);
      return selectReplayAttachments(profile, attachmentSession, ids, attachmentPrincipal, {
        maxCount: Math.min(CHAT_ATTACHMENT_LIMITS.maxReplayCount, CHAT_ATTACHMENT_LIMITS.maxPerMessage - turnAttachments.length),
        maxBytes: Math.min(CHAT_ATTACHMENT_LIMITS.maxReplayBytes, CHAT_ATTACHMENT_LIMITS.maxMessageBytes - currentBytes)
      }, chatSessionStoreOptions);
    };
    const turnNo = existing.reduce((highest, event) => Math.max(highest, event.turn), 0) + 1;
    const now = Date.now();
    const compaction = isCompactionCommand(message);
    const interactionMode: ChatInteractionMode = hooks.interactionMode === 'plan' ? 'plan' : 'build';
    let resolveCancel!: () => void;
    const active: ActiveTurn = {
      requestId: requestId ?? '',
      profile,
      sessionId,
      initiator: hooks.initiator ?? { kind: 'device', id: 'unattributed' },
      backend: sessionContext.backend,
      turnNo,
      seq: existing.reduce((highest, event) => Math.max(highest, event.seq), 0),
      chunkWriter: undefined,
      cancelled: false,
      cancelSettled: new Promise<void>((resolve) => { resolveCancel = resolve; }),
      resolveCancel: () => resolveCancel(),
      /** In-flight previewProxy.set promises (WP3): awaited before the turn
       * resolves so a clear() racing a pending set can't leak a listener. */
      previewSets: [],
      scheduled: hooks.scheduled,
      scheduledDispatch: hooks.scheduled ? new AbortController() : undefined
    };
    const publishLifecycle = (event: ChatLifecycleUpdate, occurredAt = Date.now()): void => {
      lifecyclePublisher?.({
        profile,
        ...(sessionId ? { sessionId } : {}),
        turn: turnNo,
        occurredAt: new Date(occurredAt).toISOString(),
        backend: active.backend,
        model: sessionContext.model,
        ...(hooks.wakeRetry ? { wakeRetry: true } : {}),
        ...event
      });
    };
    // Resolve, authorize, read and log the turn's attachments in one
    // section under the store lock that discard and expiry also take: a
    // discard either runs first (the send then fails as missing) or sees
    // the logged reference and refuses. The bytes are in memory from here.
    const logPrompt = () => {
      if (attachments && attachments.length > 0) {
        turnAttachments = loadChatAttachments(profile, attachmentSession, attachments, attachmentPrincipal, chatSessionStoreOptions);
      }
      appendEvents(profile, [
        ...(compaction ? [{ type: 'compaction/start' as const, seq: ++active.seq, turn: turnNo, timestamp: now }] : []),
        { type: 'turn/start' as const, seq: ++active.seq, turn: turnNo, timestamp: now },
        {
          type: 'user/message' as const, seq: ++active.seq, turn: turnNo, text: message, source: 'prompt' as const, timestamp: now,
          ...(turnAttachments.length > 0 ? { attachments: turnAttachments.map(({ data: _data, ...descriptor }) => descriptor) } : {}),
          ...(interactionMode === 'plan' ? { interactionMode } : {})
        }
      ], sessionOpts);
    };
    if (attachments && attachments.length > 0) await withAttachmentStoreLock(logPrompt);
    else logPrompt();
    activeTurns.set(key, active);
    if (hooks.scheduled?.signal.aborted) stopScheduled();
    else hooks.scheduled?.signal.addEventListener('abort', stopScheduled, { once: true });
    updatedPublisher?.({
      type: 'manager.chat.updated',
      requestId: requestId ?? '',
      profile,
      ...(sessionId ? { sessionId } : {})
    });
    publishLifecycle({ phase: 'start' }, now);

    try {
      // Keep slash commands bare so the backend dispatches them instead of
      // sending them to the model as ordinary text.
      const isSlashCommand = message.trim().startsWith('/');
      let injectPolicy: { budgetChars?: number; tiers?: string[] } | undefined;
      let truncated = false;
      let context = '';
      let prompt = message;
      if (!isSlashCommand) {
        const policy = effectiveContextPolicy(profile);
        const recalled = await recall(profile, message);
        // #878: a failing gateway never hard-blocks the turn, but the skipped
        // recall context must be visible in the transcript, not silent.
        if (recalled.degraded) {
          appendEvents(profile, [{
            type: 'harness/error',
            seq: ++active.seq,
            turn: turnNo,
            text: `memory gateway degraded (recall context skipped): ${recalled.error ?? 'unknown error'}`,
            timestamp: Date.now()
          }], logOptions);
        }
        // #961: budget injected recall deterministically (highest-relevance
        // head first), and record the policy + truncation on the inject
        // event so a replay explains itself.
        const budgeted = buildMemoryPrompt(recalled.context, message, policy);
        context = budgeted.context;
        truncated = budgeted.truncated;
        prompt = budgeted.prompt;
        injectPolicy = {
          ...(policy.budgetChars ? { budgetChars: policy.budgetChars } : {}),
          ...(policy.tiers && policy.tiers.length > 0 ? { tiers: policy.tiers } : {})
        };
      }
      if (interactionMode === 'plan' && !isSlashCommand) {
        prompt = framePlanModePrompt(prompt);
      }
      if (context) {
        appendEvents(profile, [{
          type: 'user/message',
          seq: ++active.seq,
          turn: turnNo,
          text: prompt,
          source: 'inject',
          timestamp: Date.now(),
          policy: injectPolicy,
          truncated
        }], sessionOpts);
      }
      active.chunkWriter = createEventWriter(profile, sessionOpts);
      // Slice 3: permission requests log + push before blocking the backend.
      active.permissionSink = async ({ permissionId, journaled, request }) => {
        if (!journaled) {
          active.chunkWriter?.append({
            type: 'permission/request',
            seq: ++active.seq,
            turn: turnNo,
            permissionId,
            title: request.title,
            options: request.options,
            locations: request.locations,
            timestamp: Date.now()
          });
          await active.chunkWriter?.flush();
        }
        // Reconnect reads the journal; publish only after its request is
        // readable, and never revive a request cancelled during the write.
        if (active.pendingPermission?.permissionId !== permissionId) return;
        const permissionEvent: Parameters<PermissionPublish>[0] = {
          type: 'manager.chat.permission',
          requestId: requestId ?? '',
          profile,
          ...(sessionId ? { sessionId } : {}),
          turn: turnNo,
          permissionId,
          title: request.title,
          options: request.options,
          locations: request.locations
        };
        permissionPublisher?.(permissionEvent);
        publishLifecycle({ phase: 'permission', permissionId, tool: request.title });
        await hooks.onPermission?.(permissionEvent);
      };
      // Slice 3: structured tool-call activity -- logged (durable, replayed
      // on resume) and pushed live. Status transitions append new events;
      // the fold keeps the latest per toolCallId.
      // WP3: watch agent tool output for a dev-server port; when one shows
      // up in a session turn and something listens on it, point the
      // session's preview at it and push.
      const detectPreview = (text: string): void => {
        if (sessionContext.route.remote) return;
        if (!sessionId || sessionId === 'default') return;
        const devPort = detectDevPort(text);
        if (devPort === null) return;
        const setPromise = loopbackHttpReady(devPort)
          .then((listening) => (listening ? previewProxy.set(profile, sessionId, devPort) : null))
          .then((info) => {
            if (!info) return;
            previewPublisher?.({
              type: 'manager.chat.preview',
              requestId: requestId ?? '',
              profile,
              sessionId,
              devPort: info.devPort,
              listenPort: info.listenPort,
              url: info.url
            });
          })
          .catch((error) => console.error('[managerChat] preview set failed:', error));
        active.previewSets.push(setPromise);
      };

      const onToolCall = (tool: {
        toolCallId: string;
        name: string | null;
        title: string;
        kind: string | null;
        status: 'pending' | 'completed' | 'failed';
        locations: string[];
        summary: string | null;
      }) => {
        active.chunkWriter?.append({
          type: 'tool/call',
          seq: ++active.seq,
          turn: turnNo,
          ...tool,
          timestamp: Date.now()
        });
        toolCallPublisher?.({
          type: 'manager.chat.toolCall',
          requestId: requestId ?? '',
          profile,
          ...(sessionId ? { sessionId } : {}),
          turn: turnNo,
          ...tool
        });
        publishLifecycle({ phase: 'tool', tool: tool.title });
        if (tool.summary) detectPreview(tool.summary);
      };
      const onTaskList = (tasks: ChatTaskItem[]) => {
        active.chunkWriter?.append({
          type: 'task/list',
          seq: ++active.seq,
          turn: turnNo,
          tasks,
          timestamp: Date.now()
        });
        taskListPublisher?.({
          type: 'manager.chat.tasks',
          requestId: requestId ?? '',
          profile,
          ...(sessionId ? { sessionId } : {}),
          turn: turnNo,
          tasks
        });
      };
      const run = runTurn(
        profile,
        message,
        prompt,
        history,
        (text) => {
          const chunk = {
            type: 'assistant/chunk' as const,
            seq: ++active.seq,
            turn: turnNo,
            text,
            timestamp: Date.now()
          };
          active.chunkWriter?.append(chunk);
          if (chunkPublisher) {
            chunkPublisher({
              type: 'manager.chat.chunk',
              requestId: requestId ?? '',
              profile,
              ...(sessionId ? { sessionId } : {}),
              turn: turnNo,
              seq: chunk.seq,
              text
            });
          }
        },
        (name, text) => {
          active.chunkWriter?.append({
            type: 'tool/result',
            seq: ++active.seq,
            turn: turnNo,
            name,
            text,
            timestamp: Date.now()
          });
          detectPreview(text);
        },
        active,
        { key, sessionId, backend: sessionContext.backend, backendInstance: sessionContext.backendInstance, cwd: sessionContext.cwd, worktree: sessionContext.worktree, model: sessionContext.model, reasoningEffort: sessionContext.reasoningEffort, route: sessionContext.route, interactionMode, ownerInitiated: hooks.ownerInitiated === true, ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}), loadHistoryAttachments, historyWithoutAttachments },
        onToolCall,
        onTaskList
      );
      // A cancel is a barrier for the queue: once we've sent session/cancel
      // to the backend, don't let an unresponsive agent wedge the profile's
      // turn queue forever. Real agents reply with stopReason 'cancelled';
      // this races a settle deadline only for the pathological case.
      const settleDeadline = active.cancelSettled.then(
        () => new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('cancel timed out waiting for backend to stop')), CANCEL_SETTLE_TIMEOUT_MS);
          timer.unref();
        })
      );
      const result = await Promise.race([run, settleDeadline]);
      const { reply, backend, model, usage, handoff } = result;
      const backendInstance = result.backendInstance ?? null;
      if (handoff && !active.cancelled) {
        if (sessionId && sessionId !== 'default') {
          const existing = getSession(profile, sessionId, chatSessionStoreOptions)?.quotaHandoff;
          updateSession(profile, sessionId, { backend, backendInstance, model, reasoningEffort: null, quotaHandoff: existing ?? { backend: sessionContext.backend, backendInstance: sessionContext.backendInstance ?? null, model: sessionContext.model ?? null, reasoningEffort: sessionContext.reasoningEffort ?? null, reason: handoff.reason, resetAt: handoff.resetAt ?? null } }, chatSessionStoreOptions);
        } else {
          setQuotaRouteForProfile(profile, { backend, backendInstance, model, original: quotaRouteForProfile(profile)?.original ?? { backend: sessionContext.backend, backendInstance: sessionContext.backendInstance ?? null, model: sessionContext.model ?? null, reasoningEffort: sessionContext.reasoningEffort ?? null, reason: handoff.reason, resetAt: handoff.resetAt ?? null } });
        }
      }
      await active.chunkWriter.close();
      const assistant: ChatTranscriptTurn = {
        role: 'assistant',
        text: reply,
        backend,
        backendInstance,
        model,
        usage,
        timestamp: Date.now(),
        nodeId: sessionContext.route.nodeId, nodeName: sessionContext.route.nodeName,
        ...(interactionMode === 'plan' ? { interactionMode } : {})
      };
      const done: ChatSessionEvent[] = active.cancelled
        ? [{ type: 'turn/end', seq: ++active.seq, turn: turnNo, reason: { kind: 'cancelled' }, timestamp: Date.now() }]
        : [
            {
              type: 'assistant/message',
              seq: ++active.seq,
              turn: turnNo,
              text: reply,
              backend,
              backendInstance,
              model,
              usage,
              nodeId: sessionContext.route.nodeId, nodeName: sessionContext.route.nodeName,
              ...(interactionMode === 'plan' ? { interactionMode } : {}),
              timestamp: assistant.timestamp
            },
            ...(handoff ? [{
              type: 'handoff' as const,
              seq: ++active.seq,
              turn: turnNo,
              from: handoff.from,
              fromModel: sessionContext.model ?? null,
              to: handoff.to,
              toModel: model,
              resetAt: handoff.resetAt ?? null,
              modelChanged: sessionContext.model != null && sessionContext.model !== model,
              reason: handoff.reason,
              timestamp: Date.now()
            }] : []),
            ...(isSlashCommand ? [{
              type: 'human/command' as const,
              seq: ++active.seq,
              turn: turnNo,
              command: message.trim().slice(1).split(/\s+/)[0] ?? '',
              result: reply,
              timestamp: Date.now()
            }] : []),
            { type: 'turn/end', seq: ++active.seq, turn: turnNo, reason: { kind: 'complete' }, timestamp: Date.now() },
            ...(compaction ? [{
              type: 'compaction/summary' as const,
              seq: ++active.seq,
              turn: turnNo,
              summary: compactionSummary(message, reply),
              timestamp: Date.now()
            }] : []),
            ...(compaction ? [{ type: 'compaction/end' as const, seq: ++active.seq, turn: turnNo, timestamp: Date.now() }] : [])
          ];
      appendEvents(profile, done, sessionOpts);
      publishLifecycle({
        phase: 'end',
        backend,
        model,
        outcome: active.cancelled ? 'cancelled' : 'complete',
        ...(!active.cancelled ? { reply } : {})
      });
      return { turn: assistant, cancelled: active.cancelled };
    } catch (error) {
      await active.chunkWriter?.close().catch(() => undefined);
      // #1025: once a cancel has been requested, whatever error follows --
      // including the cancel-settle deadline firing because the active
      // (possibly just-handed-off) adapter never acknowledged -- is the
      // cancel's own outcome, not a fresh failure. Resolving as cancelled
      // here (instead of rethrowing "cancel timed out...") is what lets the
      // turn actually settle within the existing deadline: the caller never
      // sees a connection error, and the next turn is free to run.
      if (active.cancelled) {
        appendEvents(profile, [
          { type: 'turn/end', seq: ++active.seq, turn: turnNo, reason: { kind: 'cancelled' }, timestamp: Date.now() }
        ], sessionOpts);
        publishLifecycle({ phase: 'end', outcome: 'cancelled' });
        return {
          turn: { role: 'assistant', text: '', backend: active.backend, model: null, usage: null, timestamp: Date.now(), nodeId: sessionContext.route.nodeId, nodeName: sessionContext.route.nodeName },
          cancelled: true
        };
      }
      const text = error instanceof Error ? error.message : String(error);
      const done: ChatSessionEvent[] = [
        { type: 'harness/error', seq: ++active.seq, turn: turnNo, text, timestamp: Date.now() },
        { type: 'turn/end', seq: ++active.seq, turn: turnNo, reason: { kind: 'error', message: text }, timestamp: Date.now() }
      ];
      appendEvents(profile, done, sessionOpts);
      publishLifecycle({ phase: 'end', outcome: 'error', error: text });
      throw error;
    } finally {
      // A turn ending answers any still-live permission fail-closed (e.g.
      // the backend errored while blocked) and detaches the sink.
      active.pendingPermission?.resolve('cancelled');
      active.permissionSink = undefined;
      // Settle any in-flight preview detection BEFORE the turn resolves:
      // otherwise a clear() right after the reply (archive, tests) races
      // the pending set() and leaks the listener.
      await Promise.allSettled(active.previewSets);
      if (sessionId && sessionId !== 'default') touchSession(profile, sessionId, chatSessionStoreOptions);
    }
    } finally {
      activeProfiles.delete(key);
      activeTurns.delete(key);
      hooks.scheduled?.signal.removeEventListener('abort', stopScheduled);
    }
  });
  turnQueueByProfile.set(key, turn.catch(() => undefined));
  return turn;
}
