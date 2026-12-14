/**
 * Chat sessions bound to worktrees (WP2 session service).
 *
 * A session is the durable, portable object: its event log (sessionLog.ts,
 * same directory) and its git branch survive backend swaps, server restarts,
 * and worktree reclamation. The worktree is a disposable materialization of
 * the branch -- created on demand, reclaimed by `gah prune` when idle and
 * clean (the `gah-chat-<repo_id>-` prefix makes Rust prune see it), and
 * rematerialized from the branch on resume. Archiving saves uncommitted work
 * as a patch before removing the worktree; the branch always survives.
 *
 * Naming follows the dispatch conventions exactly (see src/prune.rs and
 * src/dispatch/workflows): branch `gah/chat/<repo_id>-<title>-<session>`, worktree
 * dir `gah-chat-<repo_id>-<session>` under defaults.worktree_base. repo_id
 * comes from ProfileSummary (config truth), never derived from `repo`, or
 * prune's prefix match would silently miss these worktrees.
 */

import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ChatProfileStorage, ChatSessionSummary, ProfileSummary } from '@git-agent-harness/contracts';
import { appendEvents, readLog, visibleEvents } from './sessionLog.js';
import { parsePermissionMode } from './permissionPolicy.js';
import { removeChatAttachments } from './chatAttachments.js';
import { linkSharedPaths, loadRepoWorkspaceConfig } from '../workspaceConfig.js';

const execFileAsync = promisify(execFile);

export interface ChatSessionStoreOptions {
  /** Override the state directory (tests). Same base as sessionLog. */
  stateDir?: string;
}

const chatSessionStoreOptions: ChatSessionStoreOptions = {};

export function setChatSessionStoreOptions(opts: ChatSessionStoreOptions): void {
  chatSessionStoreOptions.stateDir = opts.stateDir;
}

/** Shared mutable store options (read per call, so runtime/test changes apply). */
export { chatSessionStoreOptions };

/** Shared state base with sessionLog.ts's chatLogPath resolution. */
export function stateBase(opts?: ChatSessionStoreOptions): string {
  const base =
    (opts ?? chatSessionStoreOptions).stateDir
    ?? process.env.PARASAUR_CHAT_STATE_DIR
    ?? (process.env.XDG_STATE_HOME
      ? resolve(process.env.XDG_STATE_HOME, 'gah', 'chat')
      : (process.env.HOME
        ? resolve(process.env.HOME, '.local', 'state', 'gah', 'chat')
        : resolve(process.cwd(), 'config', 'chat')));
  return base;
}

function profileDir(profile: string, opts?: ChatSessionStoreOptions): string {
  return join(stateBase(opts), `project-${encodeURIComponent(profile)}`);
}

function indexPath(profile: string, opts?: ChatSessionStoreOptions): string {
  return join(profileDir(profile, opts), 'sessions.json');
}

interface SessionIndexFile {
  sessions: ChatSessionSummary[];
}

function readIndex(profile: string, opts?: ChatSessionStoreOptions): ChatSessionSummary[] {
  const path = indexPath(profile, opts);
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(
      `Invalid chat session index at ${path}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { sessions?: unknown }).sessions)) {
    throw new Error(`Invalid chat session index at ${path}: expected an object with a "sessions" array`);
  }
  return (parsed as SessionIndexFile).sessions
    .filter((s) => typeof s?.id === 'string' && typeof s?.branch === 'string')
    .map((session) => ({
      ...session,
      // Backward-compatible read migration for indexes written before #990.
      outcome: session.outcome ?? (session.archivedAt === null ? 'live' : 'archived'),
      settledAt: session.settledAt ?? null,
      settledReason: session.settledReason ?? null,
      backendInstance: session.backendInstance ?? null,
      // An unrecognized stored mode fails closed instead of inheriting.
      ...(session.permissionMode == null ? {} : { permissionMode: parsePermissionMode(session.permissionMode) ?? 'supervised' })
    }));
}

/** Writes the index. A chat's permissionMode always comes from the index on
 * disk, read here with no await before the write, except for the one session
 * sessions whose mode `modeFor` names: callers often write snapshots taken before
 * awaited work, and a worker's summary must never set a mode. */
function writeIndex(profile: string, sessions: ChatSessionSummary[], opts?: ChatSessionStoreOptions, modeFor?: ReadonlySet<string>): void {
  const path = indexPath(profile, opts);
  const stored = new Map(readIndex(profile, opts).map((session) => [session.id, session]));
  const merged = sessions.map((session) => {
    if (modeFor?.has(session.id)) return session;
    const { permissionMode: _mode, permissionModeChange: _change, ...rest } = session;
    const { permissionMode, permissionModeChange } = stored.get(session.id) ?? {};
    return { ...rest, ...(permissionMode == null ? {} : { permissionMode }), ...(permissionModeChange ? { permissionModeChange } : {}) };
  });
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify({ sessions: merged }, null, 2)}\n`);
  renameSync(temporaryPath, path);
  // Callers keep using their objects: give them the stored mode too.
  merged.forEach((session, index) => {
    if (session === sessions[index]) return;
    const { permissionMode, permissionModeChange } = session;
    delete sessions[index].permissionMode;
    delete sessions[index].permissionModeChange;
    Object.assign(sessions[index], permissionMode == null ? {} : { permissionMode }, permissionModeChange ? { permissionModeChange } : {});
  });
}

/** Persist coordinator metadata without touching a worker's checkout paths. */
export function storeSession(session: ChatSessionSummary, opts?: ChatSessionStoreOptions): ChatSessionSummary {
  const sessions = readIndex(session.profile, opts);
  const index = sessions.findIndex(candidate => candidate.id === session.id);
  if (index < 0) sessions.push(session);
  else sessions[index] = session;
  writeIndex(session.profile, sessions, opts);
  return session;
}

function newSessionId(): string {
  return randomBytes(4).toString('hex');
}

/** Composite key for the per-conversation maps in ManagerChatManager and the
 * ACP adapters: distinct sessions of one profile get distinct queues and
 * backend connections. The bare profile key stays exactly 'default'. */
export function chatKey(profile: string, sessionId?: string): string {
  return sessionId && sessionId !== 'default' ? `${profile}#${sessionId}` : profile;
}

export function worktreeDirName(repoId: string, sessionId: string): string {
  return `gah-chat-${repoId}-${sessionId}`;
}

/** The session id shape shared by every surface that names a chat session. */
export const CHAT_SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/;

/** A session's worktree directory, resolved and checked to sit inside
 * worktree_base, so a session identity can never name a path elsewhere. */
export function sessionWorktreePath(worktreeBase: string, repoId: string, sessionId: string): string {
  if (!CHAT_SESSION_ID.test(sessionId)) throw new Error('Invalid chat session identity');
  const prefix = join(resolve(worktreeBase), sep);
  const path = resolve(prefix, worktreeDirName(repoId, sessionId));
  if (!path.startsWith(prefix)) throw new Error('Chat session worktree must be inside worktree_base');
  return path;
}

export function chatTitleFromText(text: string): string | null {
  const title = text.trim().replace(/\s+/g, ' ');
  if (!title) return null;
  return title.length <= 64 ? title : `${title.slice(0, 63).trimEnd()}…`;
}

export function sessionBranchName(repoId: string, sessionId: string, title?: string): string {
  const slug = title
    ?.trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
    .replace(/-$/g, '');
  return `gah/chat/${repoId}-${slug ? `${slug}-` : ''}${sessionId}`;
}

function git(repoPath: string, ...args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, { cwd: repoPath, maxBuffer: 32 * 1024 * 1024 });
}

/** Stable code for an archive refused because its dirty work could not be
 * saved as a patch that restores to the same tree. */
export const CHAT_ARCHIVE_UNVERIFIED = 'chat_archive_unverified';

export class ChatArchiveError extends Error {
  readonly code = CHAT_ARCHIVE_UNVERIFIED;
}

async function isDirty(worktreePath: string): Promise<boolean> {
  const { stdout } = await git(worktreePath, 'status', '--porcelain');
  return stdout.trim().length > 0;
}

export interface CreateSessionInput {
  profile: string;
  /** Coordinator-issued identity when materializing this conversation on another worker. */
  sessionId?: string;
  /** The profile's config facts (repo_id, local_path, worktree_base). */
  profileInfo: Pick<ProfileSummary, 'repo_id' | 'local_path' | 'worktree_base'>;
  /** Pull request identity for PR chats; omitted for issue and general sessions. */
  prNumber?: number;
  /** Issue identity for issue chats; omitted for other sessions. */
  issueNumber?: number;
  backend: string;
  backendInstance?: string | null;
  /** Model override for the backend; null = backend default. */
  model?: string | null;
  /** Per-session reasoning effort; null/omitted = backend default. */
  reasoningEffort?: string | null;
  title?: string;
  /** Branch override (issue chats): e.g. `gah/issue/<repo>-42`. The
   * worktree keeps the gah-chat-<repo_id>-<session> dir name so prune
   * still sees it; only the branch differs. */
  branch?: string;
  /** Worktree-less session (PR chats): no branch is created and no
   * worktree materialized; turns run in the profile checkout. */
  worktree?: boolean;
  /** Optional git ref/branch to start the new worktree branch from (default: HEAD). */
  baseBranch?: string;
  /** Optional compare-group id linking parallel multi-model comparison chats. */
  compareGroupId?: string;
  /** Optional source session id when forked from an existing session. */
  forkedFromSessionId?: string;
  /** Optional pinned flag. */
  pinned?: boolean;
}

/**
 * Creates a session with a fresh worktree. When worktree_base is unset the
 * session still works -- turns run in the profile checkout (cwd =
 * local_path) -- it just isn't isolated; worktreePath stays null.
 */
export async function createSession(input: CreateSessionInput, opts?: ChatSessionStoreOptions): Promise<ChatSessionSummary> {
  const { profile, profileInfo, backend } = input;
  if (!existsSync(profileInfo.local_path)) {
    throw new Error(`Profile checkout not found at ${profileInfo.local_path}; cannot start a chat session`);
  }
  const sessionId = input.sessionId ?? newSessionId();
  if (!CHAT_SESSION_ID.test(sessionId)) throw new Error('Invalid chat session identity');
  if (getSession(profile, sessionId, opts)) throw new Error('Chat session already exists');
  const now = Date.now();
  const record: ChatSessionSummary = {
    id: sessionId,
    profile,
    ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
    ...(input.issueNumber === undefined ? {} : { issueNumber: input.issueNumber }),
    worktreePath: null,
    branch: input.branch ?? sessionBranchName(profileInfo.repo_id, sessionId, input.title),
    backend,
    backendInstance: input.backendInstance ?? null,
    model: input.model ?? null,
    reasoningEffort: input.reasoningEffort ?? null,
    title: input.title ?? null,
    createdAt: now,
    lastActiveAt: now,
    archivedAt: null,
    outcome: 'live',
    settledAt: null,
    settledReason: null,
    ...(input.pinned ? { pinned: true } : {}),
    ...(input.forkedFromSessionId ? { forkedFromSessionId: input.forkedFromSessionId } : {}),
    ...(input.compareGroupId ? { compareGroupId: input.compareGroupId } : {})
  };

  if (input.worktree !== false) await createWorkspace(record, profileInfo, input.baseBranch);

  const sessions = readIndex(profile, opts);
  sessions.push(record);
  writeIndex(profile, sessions, opts);
  return record;
}

/** Materialize a new node-local branch without replacing conversation metadata. */
export async function createWorkspace(
  record: ChatSessionSummary,
  profileInfo: Pick<ProfileSummary, 'local_path' | 'worktree_base' | 'repo_id'>,
  baseBranch?: string
): Promise<void> {
  if (!existsSync(profileInfo.local_path)) throw new Error('Profile checkout is not available on this node.');
  if (profileInfo.worktree_base.trim().length > 0) {
    const dir = sessionWorktreePath(profileInfo.worktree_base, profileInfo.repo_id, record.id);
    mkdirSync(profileInfo.worktree_base, { recursive: true });
    const startPoint = baseBranch?.trim();
    if (startPoint) {
      if (startPoint.startsWith('-')) throw new Error('Invalid base branch');
      await git(profileInfo.local_path, 'check-ref-format', '--branch', startPoint.replace(/^origin\//, '')).catch(() => {
        throw new Error(`Invalid base branch '${startPoint}'`);
      });
      await git(profileInfo.local_path, 'worktree', 'add', '-b', record.branch, dir, startPoint);
    } else {
      await git(profileInfo.local_path, 'worktree', 'add', '-b', record.branch, dir);
    }
    // Orca parity: symlink validated shared dependency paths (e.g. node_modules, .venv)
    // declared in `.parasaur/workspace.yaml` or `orca.yaml`.
    const wsConfig = loadRepoWorkspaceConfig(profileInfo.local_path);
    if (wsConfig.shared.length > 0) {
      linkSharedPaths(profileInfo.local_path, dir, wsConfig.shared);
    }
    record.worktreePath = dir;
  }
}

export interface ForkSessionInput {
  profile: string;
  sourceSessionId: string;
  profileInfo: Pick<ProfileSummary, 'repo_id' | 'local_path' | 'worktree_base'>;
  title?: string;
  /** Copy events only up to this turn number (inclusive). Absent = copy full visible transcript. */
  upToTurn?: number;
  backend?: string;
  model?: string | null;
}

/** Forks an existing live chat session into a sibling worktree branched from
 * the source session's current branch, copying visible transcript events up to
 * `upToTurn` (or the full visible history). */
export async function forkSession(input: ForkSessionInput, opts?: ChatSessionStoreOptions): Promise<ChatSessionSummary> {
  const source = getSession(input.profile, input.sourceSessionId, opts);
  if (!source) throw new Error(`No chat session '${input.sourceSessionId}' for profile '${input.profile}'`);
  if (source.archivedAt !== null) throw new Error(`Chat session '${input.sourceSessionId}' is archived`);

  let baseRef: string | undefined;
  if (source.branch) {
    try {
      await git(input.profileInfo.local_path, 'rev-parse', '--verify', '--quiet', `refs/heads/${source.branch}`);
      baseRef = source.branch;
    } catch {
      baseRef = undefined;
    }
  }

  const baseTitle = source.title?.trim() || 'Chat';
  const title = input.title?.trim() || `${baseTitle} (fork)`;
  const forked = await createSession({
    profile: input.profile,
    profileInfo: input.profileInfo,
    backend: input.backend ?? source.backend,
    backendInstance: source.backendInstance ?? null,
    model: input.model !== undefined ? input.model : source.model,
    reasoningEffort: source.reasoningEffort,
    title,
    worktree: source.worktreePath !== null,
    baseBranch: baseRef,
    forkedFromSessionId: source.id
  }, opts);

  const logBase = { stateDir: stateBase(opts) };
  const sourceEvents = visibleEvents(readLog(input.profile, { ...logBase, sessionId: source.id }));
  const filtered = sourceEvents.filter((event) => {
    if (event.type === 'session/settled') return false;
    if (input.upToTurn !== undefined && event.turn > 0 && event.turn > input.upToTurn) return false;
    return true;
  });
  if (filtered.length > 0) {
    const copied = filtered.map((event, index) => ({ ...event, seq: index + 1 }));
    appendEvents(input.profile, copied, { ...logBase, sessionId: forked.id });
  }
  return forked;
}

/** Commit dirty chat work with an explicit audit commit and publish the
 * session branch so another node can continue from the same tree. */
export async function publishWorkspace(
  profile: string,
  sessionId: string,
  profileInfo: Pick<ProfileSummary, 'repo_id' | 'local_path' | 'worktree_base'>,
  opts?: ChatSessionStoreOptions
): Promise<{ branch: string; commit: string }> {
  const resolved = await resolveSessionCwd(profile, sessionId, profileInfo, opts);
  if (!resolved?.session.worktreePath) throw new Error('Session has no writable workspace to carry.');
  const { stdout: status } = await git(resolved.cwd, 'status', '--porcelain');
  if (status.trim()) {
    await git(resolved.cwd, 'add', '-A');
    await git(resolved.cwd, 'commit', '-m', `gah: save chat handoff ${sessionId}`);
  }
  const { stdout } = await git(resolved.cwd, 'rev-parse', 'HEAD');
  const commit = stdout.trim();
  await git(resolved.cwd, 'push', 'origin', `HEAD:refs/heads/${resolved.session.branch}`);
  return { branch: resolved.session.branch, commit };
}

/** Fast-forward an existing or newly materialized workspace to the branch
 * published by the previous node. */
export async function refreshWorkspace(
  profile: string,
  sessionId: string,
  profileInfo: Pick<ProfileSummary, 'repo_id' | 'local_path' | 'worktree_base'>,
  opts?: ChatSessionStoreOptions
): Promise<string> {
  const resolved = await resolveSessionCwd(profile, sessionId, profileInfo, opts);
  if (!resolved?.session.worktreePath) throw new Error('Session has no writable workspace to refresh.');
  await git(resolved.cwd, 'fetch', 'origin', `refs/heads/${resolved.session.branch}:refs/remotes/origin/${resolved.session.branch}`);
  await git(resolved.cwd, 'merge', '--ff-only', `origin/${resolved.session.branch}`);
  return (await git(resolved.cwd, 'rev-parse', 'HEAD')).stdout.trim();
}

export function listSessions(profile: string, opts?: ChatSessionStoreOptions): ChatSessionSummary[] {
  return readIndex(profile, opts)
    .slice()
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
}

/** Cross-project listing for the chat picker: every project's sessions,
 * scanned from the state dir's project-* directories (the same layout the
 * seed watchdog scans). Sessions come back sorted by last activity within
 * each project; projects with no readable index are skipped rather than
 * failing the whole listing. */
export function listAllChatSessions(opts?: ChatSessionStoreOptions): { profile: string; sessions: ChatSessionSummary[] }[] {
  let dirs: string[] = [];
  try {
    dirs = readdirSync(stateBase(opts)).filter((entry) => entry.startsWith('project-'));
  } catch {
    return [];
  }
  const projects: { profile: string; sessions: ChatSessionSummary[] }[] = [];
  for (const dir of dirs) {
    const profile = decodeURIComponent(dir.slice('project-'.length));
    try {
      const sessions = listSessions(profile, opts);
      if (sessions.length > 0) projects.push({ profile, sessions });
    } catch {
      continue;
    }
  }
  return projects.sort((a, b) => a.profile.localeCompare(b.profile));
}

/** Returns every chat, live or archived, whose stored mode is above
 * supervised to inheriting, recording who did it. Used when the owner
 * restores a policy that was lost: a stored mode set under a ceiling that no
 * longer exists must not come back above it. */
export function resetElevatedPermissionModes(change: NonNullable<ChatSessionSummary['permissionModeChange']>, opts?: ChatSessionStoreOptions): { profile: string; sessionId: string }[] {
  let dirs: string[] = [];
  try {
    dirs = readdirSync(stateBase(opts)).filter((entry) => entry.startsWith('project-'));
  } catch {
    return [];
  }
  const reset: { profile: string; sessionId: string }[] = [];
  for (const dir of dirs) {
    const profile = decodeURIComponent(dir.slice('project-'.length));
    const elevated = new Set<string>();
    const sessions = readIndex(profile, opts).map((session) => {
      if (!session.permissionMode || session.permissionMode === 'supervised') return session;
      elevated.add(session.id);
      reset.push({ profile, sessionId: session.id });
      const { permissionMode: from, ...rest } = session;
      return { ...rest, permissionModeChange: { ...change, from } };
    });
    if (elevated.size > 0) writeIndex(profile, sessions, opts, elevated);
  }
  return reset;
}

export function getSession(profile: string, sessionId: string, opts?: ChatSessionStoreOptions): ChatSessionSummary | null {
  return readIndex(profile, opts).find((s) => s.id === sessionId) ?? null;
}

/** Changes a live session's backend and/or model and/or reasoning effort
 * and/or title. The worktree is untouched: the next turn runs on the new
 * backend/model in the same directory -- the manual form of backend
 * interchange. */
export function updateSession(
  profile: string,
  sessionId: string,
  patch: { backend?: string; backendInstance?: string | null; model?: string | null; reasoningEffort?: string | null; title?: string; pinned?: boolean; titleSuggestion?: ChatSessionSummary['titleSuggestion']; quotaHandoff?: ChatSessionSummary['quotaHandoff']; permissionMode?: ChatSessionSummary['permissionMode']; permissionModeChange?: ChatSessionSummary['permissionModeChange'] },
  opts?: ChatSessionStoreOptions
): ChatSessionSummary {
  const sessions = readIndex(profile, opts);
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) throw new Error(`No chat session '${sessionId}' for profile '${profile}'`);
  if (session.archivedAt !== null) throw new Error(`Chat session '${sessionId}' is archived`);
  if (patch.quotaHandoff !== undefined) session.quotaHandoff = patch.quotaHandoff;
  if (patch.backend !== undefined) session.backend = patch.backend;
  if (patch.backendInstance !== undefined) session.backendInstance = patch.backendInstance;
  if (patch.model !== undefined) session.model = patch.model;
  if (patch.reasoningEffort !== undefined) session.reasoningEffort = patch.reasoningEffort;
  if (patch.permissionMode !== undefined) {
    if (patch.permissionMode === null) delete session.permissionMode;
    else session.permissionMode = patch.permissionMode;
    session.permissionModeChange = patch.permissionModeChange;
  }
  if (patch.pinned !== undefined) session.pinned = patch.pinned;
  if (patch.title !== undefined) {
    session.title = patch.title;
    session.titleSuggestion = patch.titleSuggestion;
  }
  writeIndex(profile, sessions, opts, patch.permissionMode !== undefined ? new Set([sessionId]) : undefined);
  return session;
}

/** Effective turn cwd for a session: its worktree when it exists (re-
 * materialized from the branch if prune reclaimed it), else the profile
 * checkout. Returns null for unknown sessions. */
export async function resolveSessionCwd(
  profile: string,
  sessionId: string,
  profileInfo: Pick<ProfileSummary, 'repo_id' | 'local_path' | 'worktree_base'>,
  opts?: ChatSessionStoreOptions
): Promise<{ cwd: string; session: ChatSessionSummary } | null> {
  const session = getSession(profile, sessionId, opts);
  if (!session || session.archivedAt !== null) return null;
  if (!session.worktreePath) return { cwd: profileInfo.local_path, session };
  if (existsSync(session.worktreePath)) return { cwd: session.worktreePath, session };
  // Prune reclaimed the idle worktree; the branch survives -- rematerialize.
  await git(profileInfo.local_path, 'worktree', 'add', session.worktreePath, session.branch);
  return { cwd: session.worktreePath, session };
}

/** Read-only session lookup for inspection endpoints (diff, status): unlike
 * resolveSessionCwd it never runs `git worktree add` -- a pruned worktree
 * stays pruned and is reported as read-only with its recorded branch. */
export async function peekSessionCwd(
  profile: string,
  sessionId: string,
  profileInfo: Pick<ProfileSummary, 'repo_id' | 'local_path' | 'worktree_base'>,
  opts?: ChatSessionStoreOptions
): Promise<{ kind: 'worktree'; cwd: string; session: ChatSessionSummary } | { kind: 'read-only'; branch: string; session: ChatSessionSummary } | null> {
  const session = getSession(profile, sessionId, opts);
  if (!session || session.archivedAt !== null) return null;
  if (!session.worktreePath) return { kind: 'read-only', branch: session.branch, session };
  if (!existsSync(session.worktreePath)) return { kind: 'read-only', branch: session.branch, session };
  return { kind: 'worktree', cwd: session.worktreePath, session };
}

/** Records session activity (called after each turn). */
export function touchSession(profile: string, sessionId: string, opts?: ChatSessionStoreOptions): void {
  const sessions = readIndex(profile, opts);
  const session = sessions.find((s) => s.id === sessionId);
  if (!session || session.archivedAt !== null) return;
  session.lastActiveAt = Date.now();
  writeIndex(profile, sessions, opts);
}

/**
 * Archives a session. A dirty worktree is patched into the session's state
 * directory first (intent-to-add so untracked files are captured), then the
 * worktree is removed. The branch and event log always survive for resume.
 */
/** Provider context recorded on the session/settled log event (#1036):
 * which PR or issue proved the work terminal. */
export interface SettleDetails {
  pullRequest?: { id: string | null; url: string | null; sourceSha?: string | null } | null;
  issue?: { number: number } | null;
}

export async function archiveSession(
  profile: string,
  sessionId: string,
  profileInfo: Pick<ProfileSummary, 'local_path'>,
  opts?: ChatSessionStoreOptions,
  settlement?: { reason: 'merged' | 'closed' | 'delivered'; at?: number },
  details?: SettleDetails
): Promise<ChatSessionSummary> {
  const sessions = readIndex(profile, opts);
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) throw new Error(`No chat session '${sessionId}' for profile '${profile}'`);
  if (session.archivedAt !== null) return session;

  if (session.worktreePath && existsSync(session.worktreePath)) {
    if (await isDirty(session.worktreePath)) {
      const dir = join(profileDir(profile, opts), `session-${encodeURIComponent(sessionId)}`);
      await saveArchivePatch(session.worktreePath, session.branch, dir, sessionId);
    }
    await git(profileInfo.local_path, 'worktree', 'remove', '--force', session.worktreePath);
  }
  // Reclaim removes the session's stored attachments with its workspace:
  // the descriptors survive in the event log (the transcript still shows
  // the chips), but the uploaded bytes are prompt input, not archive.
  removeChatAttachments(profile, sessionId, opts);

  const completedAt = settlement?.at ?? Date.now();
  session.archivedAt = completedAt;
  session.worktreePath = null;
  session.outcome = settlement ? 'settled' : 'archived';
  session.settledAt = settlement ? completedAt : null;
  session.settledReason = settlement?.reason ?? null;
  writeIndex(profile, sessions, opts);
  if (settlement) {
    // #1036: the durable log records WHY the session settled, not just the
    // outcome bit -- an audit trail for "the work shipped" beyond the
    // picker state. The worktree was removed above, so this runs after the
    // patch save to keep the settled event off the discarded tree's hands.
    const logOpts = { stateDir: stateBase(opts), sessionId };
    const nextSeq = readLog(profile, logOpts).reduce((highest, event) => Math.max(highest, event.seq), 0) + 1;
    appendEvents(profile, [{
      type: 'session/settled',
      seq: nextSeq,
      turn: 0,
      reason: settlement.reason,
      pullRequest: details?.pullRequest ?? null,
      issue: details?.issue ?? null,
      timestamp: completedAt
    }], logOpts);
  }
  return session;
}

/**
 * Saves a dirty worktree's work as `archive-<ts>.patch` (mode 0600, in a 0700
 * directory) and proves it restores: applying it to the session branch tip,
 * as restoreSession does, must reproduce exactly the staged tree. Throws a
 * ChatArchiveError, leaving the worktree in place, when it does not.
 */
async function saveArchivePatch(worktreePath: string, branch: string, dir: string, sessionId: string): Promise<void> {
  // Stage everything so the patch includes untracked files. The worktree is
  // discarded right after; a refused archive keeps it with its work staged.
  await git(worktreePath, 'add', '-A');
  const stagedTree = (await git(worktreePath, 'write-tree')).stdout.trim();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const finalPath = join(dir, `archive-${Date.now()}.patch`);
  const nonce = `${process.pid}.${randomBytes(4).toString('hex')}`;
  const temporaryPath = join(dir, `.archive.${nonce}.tmp`);
  const indexPath = join(dir, `.archive.${nonce}.index`);
  try {
    // Created private first; git truncates and fills it without changing the
    // mode, and writes the bytes itself so no output decoding can alter them.
    writeFileSync(temporaryPath, '', { mode: 0o600, flag: 'wx' });
    await git(
      worktreePath, 'diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-textconv',
      '--no-color', '--src-prefix=a/', '--dst-prefix=b/', `--output=${temporaryPath}`
    );
    const hasPatch = statSync(temporaryPath).size > 0;
    // Replay the restore against a scratch index so the worktree's own index
    // and the branch are untouched.
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    const scratch = (...args: string[]) => execFileAsync('git', args, { cwd: worktreePath, env });
    const restoredTree = await scratch('read-tree', `refs/heads/${branch}`)
      .then(() => hasPatch ? scratch('apply', '--cached', temporaryPath) : undefined)
      .then(() => scratch('write-tree'))
      .then(({ stdout }) => stdout.trim(), () => null);
    if (restoredTree !== stagedTree) {
      throw new ChatArchiveError(
        `Chat session '${sessionId}' was not archived: its uncommitted work does not restore cleanly onto its branch, so the worktree was kept (${CHAT_ARCHIVE_UNVERIFIED})`
      );
    }
    if (hasPatch) renameSync(temporaryPath, finalPath);
  } finally {
    rmSync(temporaryPath, { force: true });
    rmSync(indexPath, { force: true });
  }
}

/** Restores an operator-archived session from its surviving branch and the
 * newest saved dirty-work patch. Settled sessions remain terminal. */
export async function restoreSession(
  profile: string,
  sessionId: string,
  profileInfo: Pick<ProfileSummary, 'repo_id' | 'local_path' | 'worktree_base'>,
  opts?: ChatSessionStoreOptions
): Promise<ChatSessionSummary> {
  const sessions = readIndex(profile, opts);
  const session = sessions.find((candidate) => candidate.id === sessionId);
  if (!session) throw new Error(`No chat session '${sessionId}' for profile '${profile}'`);
  if (session.archivedAt === null) return session;
  if (session.outcome === 'settled') throw new Error(`Chat session '${sessionId}' is settled and cannot be restored`);

  let restoredPath: string | null = null;
  if (!session.prNumber && profileInfo.worktree_base.trim()) {
    // A session whose branch never materialized (created before worktree
    // mode, or after its branch was pruned away) must restore to checkout
    // mode instead of failing on `git worktree add` for a branch that does
    // not exist.
    const branchExists = await git(profileInfo.local_path, 'rev-parse', '--verify', '--quiet', `refs/heads/${session.branch}`)
      .then(() => true)
      .catch(() => false);
    const dir = join(profileDir(profile, opts), `session-${encodeURIComponent(sessionId)}`);
    const patch = existsSync(dir)
      ? readdirSync(dir).filter((name) => /^archive-\d+\.patch$/.test(name)).sort().at(-1)
      : undefined;
    // Checkout mode cannot carry saved work; refuse rather than drop it silently.
    if (!branchExists && patch) {
      throw new Error(
        `Chat session '${sessionId}' branch ${session.branch} no longer exists; its saved work is in ${join(dir, patch)}`
      );
    }
    if (branchExists) {
      restoredPath = sessionWorktreePath(profileInfo.worktree_base, profileInfo.repo_id, sessionId);
      mkdirSync(profileInfo.worktree_base, { recursive: true });
      await git(profileInfo.local_path, 'worktree', 'add', restoredPath, session.branch);
      try {
        if (patch) await git(restoredPath, 'apply', join(dir, patch));
      } catch (error) {
        await git(profileInfo.local_path, 'worktree', 'remove', '--force', restoredPath).catch(() => undefined);
        throw error;
      }
    }
  }

  session.worktreePath = restoredPath;
  session.archivedAt = null;
  session.outcome = 'live';
  session.settledAt = null;
  session.settledReason = null;
  session.lastActiveAt = Date.now();
  writeIndex(profile, sessions, opts);
  return session;
}

/** Filesystem allocation used by a worktree. `du` does not follow symlinks by
 * default and keeps multi-GB trees off the server's event loop. */
async function allocatedBytes(path: string): Promise<number> {
  if (!existsSync(path)) return 0;
  try {
    const { stdout } = await execFileAsync('du', ['-sk', path], { encoding: 'utf8' });
    const kibibytes = Number.parseInt(stdout.trim().split(/\s+/, 1)[0] ?? '', 10);
    return Number.isFinite(kibibytes) ? kibibytes * 1024 : 0;
  } catch {
    // A concurrent archive may remove the worktree while du is running. The
    // next dry run refreshes it; visibility must not block safe maintenance.
    return 0;
  }
}

export async function profileStorage(
  profile: string,
  idleDays: number,
  reclaimSessionIds: ReadonlySet<string> = new Set(),
  opts?: ChatSessionStoreOptions,
  now = Date.now()
): Promise<ChatProfileStorage> {
  const idleCutoff = now - idleDays * 86_400_000;
  const sessions = [];
  for (const session of listSessions(profile, opts)) {
    const worktreeBytes = session.remoteWorkspace || (session.workspaceNodes?.length ?? 0) > 1
      ? null : session.worktreePath ? await allocatedBytes(session.worktreePath) : 0;
    sessions.push({
      sessionId: session.id,
      worktreeBytes,
      projectedReclaimBytes: reclaimSessionIds.has(session.id) ? worktreeBytes : 0,
      idle: session.outcome === 'live' && session.lastActiveAt <= idleCutoff
    });
  }
  return {
    profile,
    idleDays,
    worktreeBytes: sessions.some(session => session.worktreeBytes === null) ? null : sessions.reduce((sum, session) => sum + (session.worktreeBytes ?? 0), 0),
    projectedReclaimBytes: sessions.some(session => session.projectedReclaimBytes === null) ? null : sessions.reduce((sum, session) => sum + (session.projectedReclaimBytes ?? 0), 0),
    sessions
  };
}
