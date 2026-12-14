import type { Session } from '@git-agent-harness/contracts';
import { coordinatorToken } from './coordinatorToken.js';
import { withBasePath } from '../lib/basePath.js';
import type { ActivityEvent, ActivityNotificationPreferences, AuthHealthRow, LoginRepairView, PairedDevice, PairingOffer, PairingPreview, PairingAccessRequest } from '@git-agent-harness/contracts';
import type { PlanningChatRequest, PlanningEpicList, PlanningMap, PlanningSettings, PlanningTarget } from '@git-agent-harness/contracts';
import type { GitLabRunsFeedResponse } from '@git-agent-harness/contracts';
/**
 * Typed data-source client for GAH's pull-data REST endpoints.
 *
 * Deliberately plain fetch() over HTTP, not a Tauri `invoke()` call and not
 * threaded through the WebSocket. This is what keeps one shared frontend
 * working across web, Tauri desktop, and (eventually) Tauri mobile: the
 * server already listens on a normal HTTP port (same port as the
 * WebSocket, see apps/server/src/bin.ts) with CORS enabled, and a Tauri
 * webview can fetch() a local HTTP server exactly like a browser tab can --
 * no native bridge needed for this data. If a genuine Tauri-only data path
 * shows up later (e.g. reading a file the web build can't reach), give it
 * its own function here rather than routing everything through invoke().
 *
 * Live/push data (sessions starting/stopping, provider status changes)
 * stays on the WebSocket (see ws/WebSocketContext.tsx) -- this client only
 * covers on-demand pulls: status snapshot, backend/model report, one work
 * item's attempt history, the controller event stream.
 */
import type {
  FleetSnapshot,
  FleetQuotaSnapshot,
  NodeHealthCheckResult,
  NodeFactorySnapshot,
  StatusSnapshot,
  QuotaSnapshot,
  UsageRollupSummary,
  RecordedUsageReport,
  ReportData,
  ReportSeriesData,
  ReportGroupBy,
  LedgerEntry,
  ControllerEvent,
  ControllerActivity,
  LoopDecision,
  ProfileSummary,
  ProfileChecks,
  WakeAutonomyValue,
  ConfigSummary,
  SettingsConfigProfileSummary,
  DoctorSnapshot,
  ConfigSetData,
  ManagerChatSettingsSummary,
  ManagerChatPermissionMode,
  ManagerCommandInfo,
  ManagerModelsSummary,
  ManagerChatSettingsUpdate,
  GatewayBootstrapCommand,
  GatewaySettingsSummary,
  GatewaySettingsUpdate,
  Skill,
  SkillCreateData,
  SkillSummary,
  SkillBindingSummary,
  SkillBindingUpdate,
  ProjectSummary,
  ProjectImportData,
  ProjectImportResult,
  ChatSessionSummary,
  ChatSessionProjectGroup,
  ChatSearchResponse,
  ChatNodeInfo,
  ChatPreviewInfo,
  ChatIssueSummary,
  ChatIssueStartResult,
  ChatPrSummary,
  ChatPrStartResult,
  ChatReclaimResult,
  GitDiffResult,
  GitReviewState,
  HelperSuggestion,
  HelperUsageRecord,
  AdminUpdatePendingInfo,
  AdminUpdateState,
  FleetUpdateResult,
  NodeUpdateInfo,
  ReleaseChannelStatus,
  WorkerUpdateStatus
} from '@git-agent-harness/contracts';

const SERVER_URL =
  (import.meta as unknown as { env: { VITE_SERVER_URL?: string } }).env?.VITE_SERVER_URL ||
  (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000');

/** Every endpoint is app-absolute; the deployment's base path (nginx prefix)
 * joins here once so every call site stays prefix-agnostic. */
function apiUrl(path: string): URL {
  return new URL(withBasePath(path), SERVER_URL);
}

function authHeaders(): Record<string, string> {
  const token = coordinatorToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export class GahApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly endpoint: string
  ) {
    super(message);
    this.name = 'GahApiError';
  }
}

export const pairingApi = {
  createHandoff: () => postJson<{ code: string; verifier: string; expires_in: number }, object>('/api/pairing/handoff', {}),
  approveHandoff: (code: string) => postJson<{ approved: boolean }, { code: string }>('/api/pairing/handoff/approve', { code }),
  // Older 0.3 coordinators return a tab-only token; current servers issue a device cookie.
  claimHandoff: (code: string, verifier: string) => postJson<{ device?: PairedDevice; pending?: boolean; token?: string }, { code: string; verifier: string }>('/api/pairing/handoff/claim', { code, verifier }),
  session: () => getJson<{ principal: { kind: 'owner' | 'device'; id?: string }; can_approve_pairing: boolean }>('/api/pairing/session'),
  devices: () => getJson<{ devices: PairedDevice[] }>('/api/pairing/devices'),
  create: (origin: string) => postJson<PairingOffer, { origin: string }>('/api/pairing/offers', { origin }),
  inspect: (code: string, server_id: string) => postJson<PairingPreview, { code: string; server_id: string }>('/api/pairing/inspect', { code, server_id }),
  redeem: (code: string, server_id: string, name: string) => postJson<{ device: PairedDevice }, { code: string; server_id: string; name: string; confirm: true }>('/api/pairing/redeem', { code, server_id, name, confirm: true }),
  revoke: (id: string) => deleteJson(`/api/pairing/devices/${encodeURIComponent(id)}`),
  logout: () => postJson('/api/pairing/logout', {}),
  requestAccess: (name: string) => postJson<PairingAccessRequest, { name: string }>('/api/pairing/access/request', { name }),
  accessStatus: () => getJson<PairingAccessRequest>('/api/pairing/access/status'),
  claimAccess: () => postJson<{ device: PairedDevice }, { confirm: true }>('/api/pairing/access/claim', { confirm: true }),
  accessRequests: () => getJson<{ requests: PairingAccessRequest[] }>('/api/pairing/access/requests'),
  reviewAccess: (id: string, action: 'approve' | 'deny', matching_code: string) => postJson<PairingAccessRequest, { matching_code?: string; confirm?: true }>(`/api/pairing/access/requests/${encodeURIComponent(id)}/${action}`, action === 'approve' ? { matching_code, confirm: true } : {}),
  setApprover: (id: string, can_approve_pairing: boolean) => patchJson<{ device: PairedDevice }, { can_approve_pairing: boolean }>(`/api/pairing/devices/${encodeURIComponent(id)}`, { can_approve_pairing })
};

export const pushApi = {
  publicKey: () => getJson<{ publicKey?: string }>('/api/push/public-key'),
  count: () => getJson<{ count?: number }>('/api/push/subscriptions'),
  register: (subscription: PushSubscriptionJSON, label: string) => postJson<{ id?: string }, { subscription: PushSubscriptionJSON; label: string }>('/api/push/subscriptions', { subscription, label }),
  remove: (id: string) => deleteJson(`/api/push/subscriptions/${encodeURIComponent(id)}`)
};

export const authHealthApi = {
  rows: () => getJson<{ rows: AuthHealthRow[] }>('/api/auth-health')
};

/** A repair's key is returned once at start and authorizes every later call
 * for it; keep it in memory only. */
async function repairRequest<T>(method: 'GET' | 'POST' | 'DELETE', path: string, key: string, body?: unknown): Promise<T> {
  const res = await fetch(apiUrl(path).toString(), {
    method,
    headers: { ...authHeaders(), 'X-Login-Repair-Key': key, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const payload = await res.json().catch(() => null) as { message?: unknown } | null;
  if (!res.ok) throw new GahApiError(typeof payload?.message === 'string' ? payload.message : `${res.status} ${res.statusText}`, res.status, path);
  return payload as T;
}

export const loginRepairApi = {
  start: (login: { node_id: string; backend: string; provider: string | null }) =>
    postJson<{ key: string; repair: LoginRepairView }, typeof login>('/api/auth-health/repairs', login),
  view: (id: string, key: string) => repairRequest<LoginRepairView>('GET', `/api/auth-health/repairs/${encodeURIComponent(id)}`, key),
  submit: (id: string, key: string, text: string) => repairRequest<LoginRepairView>('POST', `/api/auth-health/repairs/${encodeURIComponent(id)}/input`, key, { text }),
  cancel: (id: string, key: string) => repairRequest<{ cancelled: boolean }>('DELETE', `/api/auth-health/repairs/${encodeURIComponent(id)}`, key)
};

export const diagnosticsApi = {
  /** Gzipped JSON bundle: this server's memory timeline and host details. */
  exportBundle: async (): Promise<{ blob: Blob; filename: string }> => {
    const path = '/api/diagnostics/export';
    const res = await fetch(apiUrl(path).toString(), { headers: authHeaders() });
    if (!res.ok) {
      const payload = await res.json().catch(() => null) as { message?: unknown } | null;
      throw new GahApiError(typeof payload?.message === 'string' ? payload.message : `${res.status} ${res.statusText}`, res.status, path);
    }
    const filename = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'parasaur-diagnostics.json.gz';
    return { blob: await res.blob(), filename };
  }
};

export const activityApi = {
  notificationPreferences: () => getJson<ActivityNotificationPreferences>('/api/activity/notification-preferences'),
  setNotificationPreferences: (preferences: ActivityNotificationPreferences) => postJson<ActivityNotificationPreferences, ActivityNotificationPreferences>('/api/activity/notification-preferences', preferences),
  notifications: () => getJson<{ events: ActivityEvent[]; unread: number }>('/api/activity/notifications'),
  markRead: (ids: string[] | 'all') => postJson<{ changed: number; unread: number }, { ids: string[] } | { all: true }>(
    '/api/activity/read', ids === 'all' ? { all: true } : { ids }
  )
};

async function getJson<T>(path: string, params?: Record<string, string | undefined>, signal?: AbortSignal): Promise<T> {
  const url = apiUrl(path);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
  }
  const res = await fetch(url.toString(), { headers: authHeaders(), ...(signal ? { signal } : {}) });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (typeof body?.message === 'string') message = body.message;
    } catch {
      // response body wasn't JSON -- fall back to the status text above
    }
    throw new GahApiError(message, res.status, path);
  }
  return (await res.json()) as T;
}

export interface ProfileAddData {
  name: string;
  display_name: string;
  repo_id: string;
  provider: string;
  repo: string;
  local_path: string;
  artifact_root: string;
  default_target_branch?: string;
  provider_api_base?: string;
  provider_project_id?: string;
  openhands_args?: string[];
  codex_args?: string[];
  codex_path?: string;
  claude_args?: string[];
  claude_path?: string;
  agy_path?: string;
  vibe_args?: string[];
  vibe_path?: string;
  opencode_args?: string[];
  opencode_path?: string;
  agy_second_home?: string;
  notify_command?: string;
  policy_path?: string;
  env_file?: string;
  env_file_prod?: string;
  validation_commands?: string[];
  validation_required?: boolean;
  auto_fix_commands?: string[];
  /** Max concurrent tickets `gah loop` may run for this profile. */
  max_parallel_workers?: number;
  /** Validation command timeout in seconds. */
  validation_timeout_seconds?: number;
  /** Manager-wake autonomy: 'off' | 'review_only' | 'full'. */
  manager_wake_autonomy?: WakeAutonomyValue;
}

export interface ProfileUpdateData {
  display_name?: string;
  repo_id?: string;
  provider?: string;
  repo?: string;
  local_path?: string;
  artifact_root?: string;
  default_target_branch?: string;
  provider_api_base?: string | null;
  provider_project_id?: string | null;
  openhands_args?: string[];
  codex_args?: string[];
  codex_path?: string | null;
  claude_args?: string[];
  claude_path?: string | null;
  agy_path?: string | null;
  vibe_args?: string[];
  vibe_path?: string | null;
  opencode_args?: string[];
  opencode_path?: string | null;
  agy_second_home?: string | null;
  notify_command?: string | null;
  policy_path?: string | null;
  env_file?: string | null;
  env_file_prod?: string | null;
  validation_commands?: string[];
  validation_required?: boolean;
  auto_fix_commands?: string[];
  /** Validation command timeout in seconds. */
  validation_timeout_seconds?: number | null;
  max_parallel_workers?: number;
  manager_wake_autonomy?: WakeAutonomyValue;
  /** Automatic worker scaling: 'on' | 'off'. */
  worker_scaling?: 'on' | 'off';
  worker_scaling_max_workers?: number;
  worker_scaling_extra_per_model?: number;
  worker_scaling_min_remaining_percent?: number;
  /** Replaces any earlier boost; `clear: ['worker_boost']` ends it. */
  boost_workers?: number;
  boost_model?: string;
  boost_hours?: number;
  /** Hold approved schema/API contract changes for human review (#1405). */
  hold_contract_changes?: boolean;
  /** Model switches for a backend's routing candidates, each `backend/old=new`. */
  agent_model?: string[];
  /** Native reasoning setting per backend, each backend=effort. */
  agent_effort?: string[];
  /** Per-model concurrency caps, each `backend/model=count`. */
  max_concurrent?: string[];
  clear?: string[];
}

export interface ProfileRemoveParams {
  force?: boolean;
}

function profileRemoveParamsToRecord(params?: ProfileRemoveParams): Record<string, string | undefined> {
  if (!params) return {};
  const result: Record<string, string | undefined> = {};
  if (params.force !== undefined) {
    result.force = params.force ? 'true' : 'false';
  }
  return result;
}

export interface LoopStatus {
  running: boolean;
  pid?: number;
  startedAt?: string;
}

export interface StartLoopResult {
  started: boolean;
  pid?: number;
  alreadyRunning?: boolean;
  error?: string;
}

export interface StopLoopResult {
  stopped: boolean;
  error?: string;
}

export interface GitWorktreeSummary {
  path: string;
  /** Null for a detached HEAD. */
  branch: string | null;
  head: string;
  /** The project's own checkout, as opposed to a job or chat worktree. */
  main: boolean;
  /** Null when the directory could not be read. */
  changedFiles: number | null;
}

export interface GahDataSource {
  getCoordinatorInfo(): Promise<CoordinatorInfo>;
  getFleetSnapshot(): Promise<FleetSnapshot>;
  getFleetQuota(params?: { profile?: string; since?: string }): Promise<FleetQuotaSnapshot>;
  checkNodeHealth(nodeId: string): Promise<NodeHealthCheckResult>;
  getNodeDoctor(nodeId: string, profile: string): Promise<DoctorSnapshot>;
  getNodeFactory(nodeId: string, profile: string): Promise<NodeFactorySnapshot>;
  getStatus(profile?: string): Promise<StatusSnapshot>;
  getQuota(params?: { profile?: string; since?: string }): Promise<QuotaSnapshot>;
  getUsageRollup(profile?: string, days?: number): Promise<UsageRollupSummary>;
  getRecordedUsage(profile?: string, days?: number): Promise<RecordedUsageReport>;
  getDoctor(profile?: string): Promise<DoctorSnapshot>;
  getReport(params?: { profile?: string; since?: string; groupBy?: ReportGroupBy }): Promise<ReportData>;
  getReportSeries(params?: { profile?: string; since?: string; bucket?: string }): Promise<ReportSeriesData>;
  getWorkTimeline(workId: string, profile?: string): Promise<LedgerEntry[]>;
  getEvents(params?: { profile?: string; since?: string }): Promise<ControllerEvent[]>;
  getGitLabRuns(params: { project: string; kind: 'issue' | 'merge_request'; iid: number; gitlab?: string; branch?: string; limit?: number }): Promise<GitLabRunsFeedResponse>;
  getControllerActivity(params?: { profile?: string; since?: string }): Promise<ControllerActivity[]>;
  getLoopDecision(profile: string): Promise<LoopDecision | null>;
  getProfiles(): Promise<ProfileSummary[]>;
  getProfileChecks(profile: string): Promise<ProfileChecks>;
  startWorker(params: { profile: string; providerKind: string; repo: string; backend: string; model: string; target: string; reasoningEffort?: string; requestId: string }): Promise<{ session: Session }>;
  getProjects(): Promise<ProjectSummary[]>;
  addProject(profile: string): Promise<ProjectSummary>;
  removeProject(profile: string, nodeId?: string): Promise<{ removed: boolean }>;
  importProject(data: ProjectImportData): Promise<ProjectImportResult>;
  addProfile(data: ProfileAddData): Promise<{ success: boolean; message: string }>;
  updateProfile(name: string, data: ProfileUpdateData): Promise<{ success: boolean; message: string }>;
  removeProfile(name: string, params?: ProfileRemoveParams): Promise<{ success: boolean; message: string }>;
  getLoopStatus(profile?: string): Promise<LoopStatus>;
  startLoop(profile: string): Promise<StartLoopResult>;
  stopLoop(profile: string): Promise<StopLoopResult>;
  cancelDispatch(target: {work_id:string; profile:string; run_id:string; node_id?:string}): Promise<{run_id:string}>;
  getConfig(): Promise<ConfigSummary>;
  getProfileConfig(profile: string): Promise<SettingsConfigProfileSummary>;
  setConfig(data: ConfigSetData): Promise<{ success: boolean; message: string }>;
  /** Issue #1454: the notification module (owner only). */
  saveNotificationSettings(data: import('@git-agent-harness/contracts').NotificationSettingsUpdate): Promise<{ saved: boolean }>;
  sendTestNotification(): Promise<import('@git-agent-harness/contracts').NotificationTestResult>;
  ledgerClearAttempts(params: { profile?: string; work_id: string; dry_run?: boolean }): Promise<unknown>;
  holdSet(params: { profile: string; work_id: string; reason?: string }): Promise<unknown>;
  holdClear(params: { profile: string; work_id: string }): Promise<unknown>;
  getManagerChatSettings(): Promise<ManagerChatSettingsSummary>;
  setManagerChatSettings(data: ManagerChatSettingsUpdate): Promise<{ success: boolean }>;
  setManagerChatBackend(profile: string, backendId: string): Promise<{ success: boolean }>;
  getGatewaySettings(): Promise<GatewaySettingsSummary>;
  revealGatewayBootstrapCommand(): Promise<GatewayBootstrapCommand>;
  getNodeSetupCommand(data: { os: 'windows' | 'linux' | 'macos'; centralUrl: string; role: 'desktop' | 'worker' | 'both' | 'central' | 'standalone'; gatewayUrl?: string; provider?: string; providerEndpoint?: string; llmModel?: string; embeddingModel?: string; memoryCorePath?: string; embeddingDimensions?: string }): Promise<{ command: string }>;
  updateGatewaySettings(data: GatewaySettingsUpdate): Promise<GatewaySettingsSummary>;
  getSkills(): Promise<{ skills: SkillSummary[] }>;
  getSkill(id: string, version: string): Promise<Skill>;
  createSkill(data: SkillCreateData): Promise<Skill>;
  deleteSkill(id: string): Promise<{ removed: number }>;
  getSkillBindings(profile: string, backend: string, sessionId?: string | null): Promise<SkillBindingSummary>;
  setSkillBindings(data: SkillBindingUpdate): Promise<SkillBindingSummary>;
  inheritSkillBindings(data: Omit<SkillBindingUpdate, 'skillIds'>): Promise<SkillBindingSummary>;
  recallContext(profile: string, query: string): Promise<{ context: string; memoryCount: number }>;
  getGitStatus(profile: string, sessionId?: string, nodeId?: string): Promise<{ branch: string; changes: { status: string; path: string }[]; cwd: string | null; readOnly?: boolean; ownerNodeId: string; ownerNodeName: string }>;
  getGitReview(profile: string, options?: { sessionId?: string; nodeId?: string; base?: string; whitespace?: boolean }): Promise<GitReviewState>;
  getGitDiff(profile: string, options?: { sessionId?: string; nodeId?: string; mode?: 'worktree' | 'base'; base?: string; whitespace?: boolean }): Promise<GitDiffResult>;
  getGitPrChecks(profile: string, sessionId?: string): Promise<import('@git-agent-harness/contracts').ChatPrChecksSummary>;
  suggestGitProse(profile: string, data: { kind: 'commit_message' | 'pr_summary'; sessionId?: string; nodeId?: string; files?: string[]; base?: string }): Promise<HelperSuggestion>;
  getHelperUsage(limit?: number): Promise<{ records: HelperUsageRecord[] }>;
  getGitBranches(profile: string): Promise<{ branches: string[]; current: string }>;
  getGitLog(profile: string, limit?: number): Promise<{ commits: { hash: string; short: string; subject: string; author: string; ago: string }[] }>;
  getGitWorktrees(profile: string): Promise<{ worktrees: GitWorktreeSummary[] }>;
  getWorkspaceConfig(profile: string): Promise<import('@git-agent-harness/contracts').WorkspaceConfigSummary>;
  setWorkspaceHookPolicy(profile: string, policy: import('@git-agent-harness/contracts').WorkspaceHookPolicy): Promise<{ profile: string; policy: import('@git-agent-harness/contracts').WorkspaceHookPolicy }>;
  runWorkspaceHook(profile: string, sessionId: string, kind: 'setup' | 'archive'): Promise<import('@git-agent-harness/contracts').WorkspaceHookRunResult>;
  getWorkspacesOverview(profile: string): Promise<import('@git-agent-harness/contracts').WorkspaceOverviewResponse>;
  getGitPrs(profile: string): Promise<{ prs: ChatPrSummary[]; warning?: string }>;
  createGitPr(profile: string, data: { title: string; body?: string; base?: string; draft?: boolean }): Promise<{ url: string }>;
  createGitCommit(profile: string, message: string, sessionId?: string, files?: string[], nodeId?: string): Promise<{ hash: string }>;
  publishGitPr(profile: string, data: { title: string; body: string; base: string; draft: boolean; sessionId?: string; nodeId?: string }): Promise<{ url: string; existing: boolean }>;
  updateGitPr(profile: string, data: { number: number; title: string; body: string; draft?: boolean; sessionId?: string; nodeId?: string }): Promise<{ url: string }>;
  getManagerChatCommands(profile: string, nodeId?: string): Promise<{ commands: ManagerCommandInfo[] }>;
  getManagerChatModels(profile: string, nodeId?: string): Promise<ManagerModelsSummary>;
  setManagerChatModel(profile: string, modelId: string, nodeId?: string): Promise<{ success: boolean }>;
  setManagerChatReasoningEffort(profile: string, effortId: string, nodeId?: string): Promise<{ success: boolean }>;
  getChatSessions(profile: string): Promise<{ sessions: ChatSessionSummary[] }>;
  getAllChatSessions(): Promise<{ projects: ChatSessionProjectGroup[] }>;
  /** Message-text search over the stored chat history (server-side caps apply). */
  searchChats(query: string, options?: { profile?: string; includeArchived?: boolean; signal?: AbortSignal }): Promise<ChatSearchResponse>;
  /** Agent CLIs running on this device outside the factory. */
  /** Per role and model, what the ledger says (delivered rate with confidence, validation, review acceptance, tokens). */
  getRoleMetrics(profile: string | undefined, since: string): Promise<import('@git-agent-harness/contracts').RoleMetricsReport>;
  /** Published API prices per model, with what changed and when each source was last checked. */
  getModelPrices(): Promise<import('@git-agent-harness/contracts').ModelPriceBook>;
  refreshModelPrices(): Promise<import('@git-agent-harness/contracts').ModelPriceBook>;
  getDeviceAgents(): Promise<import('@git-agent-harness/contracts').DeviceAgentsSnapshot>;
  /** A running factory job's agent output from byte offset `after`. Read-only. */
  getFactoryRunOutput(runId: string, after: number, full?: boolean, log?: string | null): Promise<import('@git-agent-harness/contracts').FactoryRunOutput>;
  createChatSession(profile: string, backend?: string, model?: string | null, title?: string, nodeId?: string, backendInstance?: string | null, options?: { baseBranch?: string; compareGroupId?: string }): Promise<ChatSessionSummary>;
  forkChatSession(profile: string, sourceSessionId: string, options?: { title?: string; upToTurn?: number; backend?: string; model?: string | null }): Promise<ChatSessionSummary>;
  updateChatSession(profile: string, sessionId: string, patch: { backend?: string; backendInstance?: string | null; model?: string | null; reasoningEffort?: string | null; title?: string; pinned?: boolean; permissionMode?: ManagerChatPermissionMode | null }): Promise<ChatSessionSummary & { permissionNotice?: string }>;
  archiveChatSession(profile: string, sessionId: string): Promise<ChatSessionSummary>;
  restoreChatSession(profile: string, sessionId: string): Promise<ChatSessionSummary>;
  /** Rewinds the conversation (never the files) to the start of user turn `turn`. */
  rewindChatSession(profile: string, sessionId: string, turn: number): Promise<import('@git-agent-harness/contracts').ChatRewindResult>;
  undoChatRewind(profile: string, sessionId: string): Promise<{ undone: true }>;
  /** Uploads one file as a chat attachment of the session and returns the
   * stored descriptor whose id the send message echoes back. */
  uploadChatAttachment(profile: string, sessionId: string, file: File): Promise<import('@git-agent-harness/contracts').ChatAttachment>;
  /** Discards an unsent attachment (chip removed, draft discarded). */
  deleteChatAttachment(profile: string, sessionId: string, id: string): Promise<{ deleted: boolean }>;
  bulkArchiveChatSessions(profile: string, sessionIds: string[]): Promise<{ sessions: ChatSessionSummary[] }>;
  getChatStorage(profile: string): Promise<ChatReclaimResult>;
  reclaimChatSessions(profile: string, dryRun: boolean): Promise<ChatReclaimResult>;
  getChatNodes(profile?: string, backend?: string): Promise<{ nodes: ChatNodeInfo[] }>;
  getChatAccounts(profile: string, backend: string, nodeId: string, signal?: AbortSignal): Promise<{ accounts: import('@git-agent-harness/contracts').ChatAccountInfo[] }>;
  getManagerChatModelsForBackend(profile: string, backend: string, nodeId?: string, backendInstance?: string | null, signal?: AbortSignal): Promise<ManagerModelsSummary>;
  getChatPreview(profile: string, sessionId: string): Promise<{ preview: ChatPreviewInfo | null }>;
  setChatPreview(profile: string, sessionId: string, port: number | null): Promise<{ preview: ChatPreviewInfo | null }>;
  getChatIssues(profile: string): Promise<{ issues: ChatIssueSummary[] }>;
  startChatFromIssue(profile: string, issueNumber: number, backend?: string, model?: string | null, nodeId?: string, backendInstance?: string | null): Promise<ChatIssueStartResult>;
  getChatPrs(profile: string): Promise<{ prs: ChatPrSummary[] }>;
  startChatFromPr(profile: string, prNumber: number, backend?: string, model?: string | null, nodeId?: string, backendInstance?: string | null): Promise<ChatPrStartResult>;
  getPlanningEpics(profile: string, refresh?: boolean): Promise<PlanningEpicList>;
  getPlanningMap(profile: string, target: PlanningTarget, refresh?: boolean): Promise<PlanningMap>;
  getPlanningSettings(profile: string): Promise<PlanningSettings>;
  setPlanningSettings(profile: string, settings: PlanningSettings): Promise<PlanningSettings>;
  startPlanningChat(request: PlanningChatRequest): Promise<ChatSessionSummary>;
  getAdminUpdatePending(): Promise<AdminUpdatePendingInfo>;
  getAdminUpdateStatus(): Promise<AdminUpdateState>;
  startAdminUpdate(mode?: 'release' | 'source', expectedCommit?: string | null): Promise<AdminUpdateState>;
  getReleaseStatus(): Promise<ReleaseChannelStatus>;
  getNodeUpdateStatus(nodeId: string): Promise<WorkerUpdateStatus>;
  startNodeUpdate(nodeId: string): Promise<WorkerUpdateStatus>;
  updateAllNodes(): Promise<{ results: FleetUpdateResult[] }>;
  setNodeAutoUpdate(nodeId: string, enabled: boolean): Promise<{ node_id: string; auto_update: boolean; update: NodeUpdateInfo | null }>;
}

export interface CoordinatorInfo {
  /** Only the fixture server declares mock mode. Absence does not prove a live connection. */
  environment?: 'mock';
  identity: {
    node_id: string;
    display_name: string;
    advertised_url: string;
    version: string;
    schema_digest: string;
  };
}

// getRandomValues also works on explicitly enabled HTTP LAN hosts, where
// randomUUID is unavailable.
export function randomRequestKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

// Each operator action gets one key; no blind retry.
function mutationHeaders(): Record<string, string> {
  const key = randomRequestKey();
  return { ...authHeaders(), 'Content-Type': 'application/json', 'Idempotency-Key': key };
}

async function postJson<T, U>(path: string, body: U): Promise<T> {
  const url = apiUrl(path);
  const res = await fetch(url.toString(), {
    method: 'POST',
    headers: mutationHeaders(),
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (typeof body?.message === 'string') message = body.message;
    } catch {
      // response body wasn't JSON -- fall back to the status text above
    }
    throw new GahApiError(message, res.status, path);
  }
  return (await res.json()) as T;
}

/** POSTs a raw (non-JSON) body -- chat attachment uploads. Same error
 * surface as postJson. */
async function postRaw<T>(path: string, body: BodyInit): Promise<T> {
  const url = apiUrl(path);
  const res = await fetch(url.toString(), {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/octet-stream' },
    body
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const payload = await res.json();
      if (typeof payload?.message === 'string') message = payload.message;
    } catch {
      // response body wasn't JSON -- fall back to the status text above
    }
    throw new GahApiError(message, res.status, path);
  }
  return (await res.json()) as T;
}

async function patchJson<T, U>(path: string, body: U): Promise<T> {
  const url = apiUrl(path);
  const res = await fetch(url.toString(), {
    method: 'PATCH',
    headers: mutationHeaders(),
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (typeof body?.message === 'string') message = body.message;
    } catch {
      // response body wasn't JSON -- fall back to the status text above
    }
    throw new GahApiError(message, res.status, path);
  }
  return (await res.json()) as T;
}

async function putJson<T, U>(path: string, body: U): Promise<T> {
  const url = apiUrl(path);
  const res = await fetch(url.toString(), {
    method: 'PUT',
    headers: mutationHeaders(),
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const b = await res.json();
      if (typeof b?.message === 'string') message = b.message;
    } catch { /* fall back to status text */ }
    throw new GahApiError(message, res.status, path);
  }
  return (await res.json()) as T;
}

async function deleteJson<T>(path: string, params?: Record<string, string | undefined>): Promise<T> {
  const url = apiUrl(path);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
  }
  const res = await fetch(url.toString(), { method: 'DELETE', headers: mutationHeaders() });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (typeof body?.message === 'string') message = body.message;
    } catch {
      // response body wasn't JSON -- fall back to the status text above
    }
    throw new GahApiError(message, res.status, path);
  }
  return (await res.json()) as T;
}

export const gahApi: GahDataSource = {
  startWorker(params) {
    return postJson<{ session: Session }, Record<string, unknown>>('/api/dispatch', { ...params, instanceId: params.providerKind + '-0', mode: 'improve', manualWorker: true });
  },
  getCoordinatorInfo() {
    return getJson<CoordinatorInfo>('/api/info');
  },
  getNodeDoctor(nodeId, profile) {
    return getJson<DoctorSnapshot>(`/api/registry/nodes/${encodeURIComponent(nodeId)}/doctor`, { profile });
  },
  getNodeFactory(nodeId, profile) {
    return getJson<NodeFactorySnapshot>(`/api/registry/nodes/${encodeURIComponent(nodeId)}/factory`, { profile });
  },
  getFleetSnapshot() {
    return getJson<FleetSnapshot>('/api/registry/fleet/snapshot');
  },
  getFleetQuota(params = {}) {
    return getJson<FleetQuotaSnapshot>('/api/registry/quota', params);
  },
  checkNodeHealth(nodeId) {
    return getJson<NodeHealthCheckResult>(`/api/registry/nodes/${encodeURIComponent(nodeId)}/health`);
  },
  getStatus(profile) {
    return getJson<StatusSnapshot>('/api/status', { profile });
  },
  getQuota(params = {}) {
    return getJson<QuotaSnapshot>('/api/quota', {
      profile: params.profile,
      since: params.since
    });
  },
  getUsageRollup(profile?: string, days = 7) {
    return getJson<UsageRollupSummary>('/api/usage/rollup', { profile, days: String(days) });
  },
  getRecordedUsage(profile, days = 7) {
    return getJson<RecordedUsageReport>('/api/usage/report', { profile, days: String(days) });
  },
  getDoctor(profile) {
    return getJson<DoctorSnapshot>('/api/doctor', { profile });
  },
  getReport(params = {}) {
    return getJson<ReportData>('/api/report', {
      profile: params.profile,
      since: params.since,
      groupBy: params.groupBy
    });
  },
  getReportSeries(params = {}) {
    return getJson<ReportSeriesData>('/api/report/series', {
      profile: params.profile,
      since: params.since,
      bucket: params.bucket
    });
  },
  async getWorkTimeline(workId, profile) {
    const entries = await getJson<LedgerEntry[]>(`/api/work/${encodeURIComponent(workId)}`, { profile });
    // Older central nodes ignore the query; retain project isolation on upgrade.
    return profile ? entries.filter(entry => entry.profile === profile) : entries;
  },
  getEvents(params = {}) {
    return getJson<ControllerEvent[]>('/api/events', {
      profile: params.profile,
      since: params.since
    });
  },
  getGitLabRuns(params) {
    return getJson<GitLabRunsFeedResponse>('/api/integrations/gitlab/runs', {
      project: params.project,
      kind: params.kind,
      iid: String(params.iid),
      gitlab: params.gitlab,
      branch: params.branch,
      limit: params.limit === undefined ? undefined : String(params.limit)
    });
  },
  async getLoopDecision(profile) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try { return await getJson<LoopDecision | null>('/api/loop/last-decision', { profile }, controller.signal); }
    finally { clearTimeout(timer); }
  },
  getControllerActivity(params = {}) {
    return getJson<ControllerActivity[]>('/api/controller-activity', {
      profile: params.profile,
      since: params.since
    });
  },
  getProfiles() {
    return getJson<ProfileSummary[]>('/api/profiles');
  },
  getProjects() {
    return getJson<ProjectSummary[]>('/api/projects');
  },
  addProject(profile) {
    return postJson<ProjectSummary, { profile: string }>('/api/projects', { profile });
  },
  removeProject(profile, nodeId) {
    return deleteJson<{ removed: boolean }>(`/api/projects/${encodeURIComponent(profile)}${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ''}`);
  },
  importProject(data) {
    return postJson<ProjectImportResult, ProjectImportData>('/api/projects/import', data);
  },
  addProfile(data) {
    return postJson<{ success: boolean; message: string }, ProfileAddData>('/api/profiles', data);
  },
  updateProfile(name, data) {
    return patchJson<{ success: boolean; message: string }, ProfileUpdateData>(`/api/profiles/${encodeURIComponent(name)}`, data);
  },
  removeProfile(name, params = {}) {
    return deleteJson<{ success: boolean; message: string }>(`/api/profiles/${encodeURIComponent(name)}`, profileRemoveParamsToRecord(params));
  },
  async getLoopStatus(profile) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try { return await getJson<LoopStatus>('/api/loop/status', { profile }, controller.signal); }
    finally { clearTimeout(timer); }
  },
  async startLoop(profile) {
    // Unlike the other POSTs above, a non-2xx here (409) still carries a
    // meaningful body -- "already running", with the existing pid -- not
    // just an error to throw, so this reads the JSON directly instead of
    // going through postJson's throw-on-!ok.
    const url = apiUrl('/api/loop/start');
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: mutationHeaders(),
      body: JSON.stringify({ profile })
    });
    const result = await res.json();
    if (!res.ok && !(res.status === 409 && typeof result.started === 'boolean')) throw new GahApiError(result.message ?? 'Failed to start loop', res.status, '/api/loop/start');
    return result as StartLoopResult;
  },
  cancelDispatch(target) {
    return postJson<{run_id:string}, typeof target>('/api/dispatch/cancel', target);
  },
  async stopLoop(profile) {
    const url = apiUrl('/api/loop/stop');
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: mutationHeaders(),
      body: JSON.stringify({ profile })
    });
    const result = await res.json();
    if (!res.ok && !(res.status === 409 && typeof result.stopped === 'boolean')) throw new GahApiError(result.message ?? 'Failed to stop loop', res.status, '/api/loop/stop');
    return result as StopLoopResult;
  },
  async getConfig() {
    return getJson<ConfigSummary>('/api/config');
  },
  getProfileConfig(profile) {
    return getJson<SettingsConfigProfileSummary>('/api/config/effective', { profile });
  },
  getProfileChecks(profile) {
    return getJson<ProfileChecks>(`/api/profiles/${encodeURIComponent(profile)}/checks`);
  },
  async ledgerClearAttempts(params) {
    return postJson('/api/ledger/clear-attempts', {
      profile: params.profile,
      workId: params.work_id,
      ...(params.dry_run === undefined ? {} : { dryRun: params.dry_run }),
    });
  },

  async holdSet(params) {
    return postJson('/api/hold/set', {
      profile: params.profile,
      workId: params.work_id,
      ...(params.reason === undefined ? {} : { reason: params.reason }),
    });
  },

  async holdClear(params) {
    return postJson('/api/hold/clear', {
      profile: params.profile,
      workId: params.work_id,
    });
  },

  async setConfig(data) {
    return postJson<{ success: boolean; message: string }, ConfigSetData>('/api/config', data);
  },
  saveNotificationSettings(data) {
    return putJson('/api/settings/notifications', data);
  },
  sendTestNotification() {
    return postJson('/api/settings/notifications/test', {});
  },
  getManagerChatSettings() {
    return getJson<ManagerChatSettingsSummary>('/api/manager-chat/settings');
  },
  setManagerChatSettings(data) {
    return postJson<{ success: boolean }, ManagerChatSettingsUpdate>('/api/manager-chat/settings', data);
  },
  setManagerChatBackend(profile, backendId) {
    return postJson<{ success: boolean }, { profile: string; backendId: string }>('/api/manager-chat/backend', { profile, backendId });
  },
  getGatewaySettings() {
    return getJson<GatewaySettingsSummary>('/api/settings/gateway');
  },
  getNodeSetupCommand(data) {
    return postJson<{ command: string }, typeof data>('/api/settings/nodes/command', data);
  },
  revealGatewayBootstrapCommand() {
    return postJson<GatewayBootstrapCommand, Record<string, never>>('/api/settings/gateway/bootstrap-command', {});
  },
  updateGatewaySettings(data) {
    return putJson<GatewaySettingsSummary, GatewaySettingsUpdate>('/api/settings/gateway', data);
  },
  getSkills() {
    return getJson<{ skills: SkillSummary[] }>('/api/skills');
  },
  getSkill(id, version) {
    return getJson<Skill>(`/api/skills/${encodeURIComponent(id)}`, { version });
  },
  createSkill(data) {
    return postJson<Skill, SkillCreateData>('/api/skills', data);
  },
  deleteSkill(id) {
    return deleteJson<{ removed: number }>(`/api/skills/${encodeURIComponent(id)}`);
  },
  getSkillBindings(profile, backend, sessionId) {
    return getJson<SkillBindingSummary>('/api/skills/bindings', {
      profile,
      backend,
      ...(sessionId ? { sessionId } : {})
    });
  },
  setSkillBindings(data) {
    return putJson<SkillBindingSummary, SkillBindingUpdate>('/api/skills/bindings', data);
  },
  inheritSkillBindings({ profile, backend, instance, sessionId }) {
    const query = new URLSearchParams({ profile, backend });
    if (instance) query.set('instance', instance);
    if (sessionId) query.set('sessionId', sessionId);
    return deleteJson<SkillBindingSummary>(`/api/skills/bindings?${query.toString()}`);
  },
  recallContext(profile, query) {
    return postJson<{ context: string; memoryCount: number }, { profile: string; query: string }>(
      '/api/context/recall',
      { profile, query }
    );
  },
  getGitStatus(profile, sessionId, nodeId) {
    return getJson('/api/git/status', { profile, sessionId, nodeId });
  },
  getGitReview(profile, options = {}) {
    return getJson<GitReviewState>('/api/git/review', {
      profile,
      sessionId: options.sessionId,
      nodeId: options.nodeId,
      base: options.base,
      w: options.whitespace ? '1' : undefined
    });
  },
  getGitDiff(profile, options = {}) {
    return getJson<GitDiffResult>('/api/git/diff', {
      profile,
      sessionId: options.sessionId,
      nodeId: options.nodeId,
      mode: options.mode,
      base: options.base,
      w: options.whitespace ? '1' : undefined
    });
  },
  getGitPrChecks(profile, sessionId) {
    return getJson<import('@git-agent-harness/contracts').ChatPrChecksSummary>('/api/git/pr-checks', {
      profile,
      sessionId
    });
  },
  suggestGitProse(profile, data) {
    return postJson<HelperSuggestion, typeof data>(`/api/git/suggest?profile=${encodeURIComponent(profile)}`, data);
  },
  getHelperUsage(limit) {
    return getJson<{ records: HelperUsageRecord[] }>('/api/manager-chat/helper-usage', { limit: limit?.toString() });
  },
  getGitBranches(profile) {
    return getJson('/api/git/branches', { profile });
  },
  getGitLog(profile, limit) {
    return getJson('/api/git/log', { profile, limit: limit?.toString() });
  },
  getGitWorktrees(profile) {
    return getJson('/api/git/worktrees', { profile });
  },
  getWorkspaceConfig(profile) {
    return getJson('/api/workspaces/config', { profile });
  },
  setWorkspaceHookPolicy(profile, policy) {
    return postJson('/api/workspaces/hook-policy', { profile, policy });
  },
  runWorkspaceHook(profile, sessionId, kind) {
    return postJson('/api/workspaces/hooks/run', { profile, sessionId, kind });
  },
  getWorkspacesOverview(profile) {
    return getJson('/api/workspaces/overview', { profile });
  },
  getGitPrs(profile) {
    return getJson('/api/git/prs', { profile });
  },
  createGitPr(profile, data) {
    return postJson(`/api/git/pr?profile=${encodeURIComponent(profile)}`, data);
  },
  createGitCommit(profile, message, sessionId, files, nodeId) {
    const query = new URLSearchParams({ profile });
    if (sessionId) query.set('sessionId', sessionId);
    return postJson(`/api/git/commit?${query.toString()}`, { message, ...(files ? { files } : {}), ...(nodeId ? { nodeId } : {}) });
  },
  publishGitPr(profile, { sessionId, ...data }) {
    const query = new URLSearchParams({ profile });
    if (sessionId) query.set('sessionId', sessionId);
    return postJson(`/api/git/publish?${query.toString()}`, data);
  },
  updateGitPr(profile, { sessionId, ...data }) {
    const query = new URLSearchParams({ profile });
    if (sessionId) query.set('sessionId', sessionId);
    return postJson(`/api/git/pull-request/update?${query.toString()}`, data);
  },
  getManagerChatCommands(profile, nodeId) {
    return getJson<{ commands: ManagerCommandInfo[] }>('/api/manager-chat/commands', { profile, nodeId });
  },
  getManagerChatModels(profile, nodeId) {
    return getJson<ManagerModelsSummary>('/api/manager-chat/models', { profile, nodeId });
  },
  setManagerChatModel(profile, modelId, nodeId) {
    return postJson<{ success: boolean }, { profile: string; modelId: string; nodeId?: string }>('/api/manager-chat/model', { profile, modelId, nodeId });
  },
  setManagerChatReasoningEffort(profile, effortId, nodeId) {
    return postJson<{ success: boolean }, { profile: string; effortId: string; nodeId?: string }>(
      '/api/manager-chat/reasoning-effort',
      { profile, effortId, nodeId }
    );
  },
  getChatSessions(profile) {
    return getJson<{ sessions: ChatSessionSummary[] }>('/api/manager-chat/sessions', { profile });
  },
  getAllChatSessions() {
    return getJson<{ projects: ChatSessionProjectGroup[] }>('/api/manager-chat/sessions/all');
  },
  searchChats(query, options) {
    return getJson<ChatSearchResponse>('/api/manager-chat/search', {
      q: query,
      ...(options?.profile ? { profile: options.profile } : {}),
      ...(options?.includeArchived ? { includeArchived: 'true' } : {})
    }, options?.signal);
  },
  getFactoryRunOutput(runId, after, full = false, log = null) {
    return getJson<import('@git-agent-harness/contracts').FactoryRunOutput>(`/api/factory-runs/${encodeURIComponent(runId)}/output`, { after: String(after), ...(full ? { full: '1' } : {}), ...(log ? { log } : {}) });
  },
  getRoleMetrics(profile, since) {
    return getJson<import('@git-agent-harness/contracts').RoleMetricsReport>('/api/report/roles', { ...(profile ? { profile } : {}), since });
  },
  getModelPrices() {
    return getJson<import('@git-agent-harness/contracts').ModelPriceBook>('/api/model-prices');
  },
  refreshModelPrices() {
    return postJson<import('@git-agent-harness/contracts').ModelPriceBook, Record<string, never>>('/api/model-prices/refresh', {});
  },
  getDeviceAgents() {
    return getJson<import('@git-agent-harness/contracts').DeviceAgentsSnapshot>('/api/device-agents');
  },
  createChatSession(profile, backend, model, title, nodeId, backendInstance, options) {
    return postJson<ChatSessionSummary, { profile: string; backend?: string; backendInstance?: string; model?: string | null; title?: string; nodeId?: string; baseBranch?: string; compareGroupId?: string }>('/api/manager-chat/sessions', {
      profile,
      backend,
      model,
      title,
      nodeId,
      ...(backendInstance == null ? {} : { backendInstance }),
      ...(options?.baseBranch ? { baseBranch: options.baseBranch } : {}),
      ...(options?.compareGroupId ? { compareGroupId: options.compareGroupId } : {})
    });
  },
  forkChatSession(profile, sourceSessionId, options = {}) {
    return postJson<ChatSessionSummary, { profile: string; sourceSessionId: string; title?: string; upToTurn?: number; backend?: string; model?: string | null }>('/api/manager-chat/sessions/fork', {
      profile,
      sourceSessionId,
      ...options
    });
  },
  updateChatSession(profile, sessionId, patch) {
    return postJson<ChatSessionSummary & { permissionNotice?: string }, { profile: string; sessionId: string } & { backend?: string; backendInstance?: string | null; model?: string | null; reasoningEffort?: string | null; title?: string; pinned?: boolean; permissionMode?: ManagerChatPermissionMode | null }>('/api/manager-chat/sessions/update', { profile, sessionId, ...patch });
  },
  archiveChatSession(profile, sessionId) {
    return postJson<ChatSessionSummary, { profile: string; sessionId: string }>('/api/manager-chat/sessions/archive', { profile, sessionId });
  },
  restoreChatSession(profile, sessionId) {
    return postJson<ChatSessionSummary, { profile: string; sessionId: string }>('/api/manager-chat/sessions/restore', { profile, sessionId });
  },
  rewindChatSession(profile, sessionId, turn) {
    return postJson('/api/manager-chat/sessions/rewind', { profile, sessionId, turn });
  },
  undoChatRewind(profile, sessionId) {
    return postJson('/api/manager-chat/sessions/rewind/undo', { profile, sessionId });
  },
  uploadChatAttachment(profile, sessionId, file) {
    // Raw octet-stream body (one file per request): the name travels as a
    // query parameter and the type alongside it, matching the server route.
    const path = `/api/manager-chat/attachments?${new URLSearchParams({
      profile, sessionId, name: file.name, ...(file.type ? { mime: file.type } : {})
    })}`;
    return postRaw<import('@git-agent-harness/contracts').ChatAttachment>(path, file);
  },
  deleteChatAttachment(profile, sessionId, id) {
    return deleteJson<{ deleted: boolean }>(`/api/manager-chat/attachments/${encodeURIComponent(id)}`, { profile, sessionId });
  },
  bulkArchiveChatSessions(profile, sessionIds) {
    return postJson<{ sessions: ChatSessionSummary[] }, { profile: string; sessionIds: string[] }>('/api/manager-chat/sessions/archive', { profile, sessionIds });
  },
  getChatStorage(profile) {
    return getJson<ChatReclaimResult>('/api/manager-chat/storage', { profile });
  },
  reclaimChatSessions(profile, dryRun) {
    return postJson<ChatReclaimResult, { profile: string; dryRun: boolean }>('/api/manager-chat/reclaim', { profile, dryRun });
  },
  getChatNodes(profile, backend) {
    return getJson<{ nodes: ChatNodeInfo[] }>('/api/manager-chat/nodes', { profile, backend });
  },
  getChatAccounts(profile, backend, nodeId, signal) {
    return getJson<{ accounts: import('@git-agent-harness/contracts').ChatAccountInfo[] }>('/api/manager-chat/accounts', { profile, backend, nodeId }, signal);
  },
  getManagerChatModelsForBackend(profile, backend, nodeId, backendInstance, signal) {
    return getJson<ManagerModelsSummary>('/api/manager-chat/models', { profile, backend, nodeId, backendInstance: backendInstance ?? undefined }, signal);
  },
  getChatPreview(profile, sessionId) {
    return getJson<{ preview: ChatPreviewInfo | null }>('/api/manager-chat/preview', { profile, sessionId });
  },
  setChatPreview(profile, sessionId, port) {
    return postJson<{ preview: ChatPreviewInfo | null }, { profile: string; sessionId: string; port: number | null }>('/api/manager-chat/preview/set', { profile, sessionId, port });
  },
  getChatIssues(profile) {
    return getJson<{ issues: ChatIssueSummary[] }>('/api/manager-chat/issues', { profile });
  },
  startChatFromIssue(profile, issueNumber, backend, model, nodeId, backendInstance) {
    return postJson<ChatIssueStartResult, { profile: string; issueNumber: number; backend?: string; model?: string | null; nodeId?: string; backendInstance?: string | null }>('/api/manager-chat/issues/start', { profile, issueNumber, backend, model, nodeId, backendInstance });
  },
  getChatPrs(profile) {
    return getJson<{ prs: ChatPrSummary[] }>('/api/manager-chat/prs', { profile });
  },
  startChatFromPr(profile, prNumber, backend, model, nodeId, backendInstance) {
    return postJson<ChatPrStartResult, { profile: string; prNumber: number; backend?: string; model?: string | null; nodeId?: string; backendInstance?: string | null }>('/api/manager-chat/prs/start', { profile, prNumber, backend, model, nodeId, backendInstance });
  },
  getPlanningEpics(profile, refresh) {
    return getJson<PlanningEpicList>('/api/planning/epics', { profile, refresh: refresh ? '1' : undefined });
  },
  getPlanningMap(profile, target, refresh) {
    const which = 'epic' in target ? { epic: String(target.epic) } : { file: target.file };
    return getJson<PlanningMap>('/api/planning/map', { profile, ...which, refresh: refresh ? '1' : undefined });
  },
  getPlanningSettings(profile) {
    return getJson<PlanningSettings>('/api/planning/settings', { profile });
  },
  setPlanningSettings(profile, settings) {
    return putJson<PlanningSettings, PlanningSettings & { profile: string }>('/api/planning/settings', { profile, ...settings });
  },
  startPlanningChat(request) {
    return postJson<ChatSessionSummary, PlanningChatRequest>('/api/planning/chats', request);
  },
  getAdminUpdatePending() {
    return getJson<AdminUpdatePendingInfo>('/api/admin/update');
  },
  getAdminUpdateStatus() {
    return getJson<AdminUpdateState>('/api/admin/update/status');
  },
  getReleaseStatus() {
    return getJson<ReleaseChannelStatus>('/api/admin/release/status');
  },
  getNodeUpdateStatus(nodeId: string) {
    return getJson<WorkerUpdateStatus>(`/api/registry/nodes/${encodeURIComponent(nodeId)}/update`);
  },
  async startNodeUpdate(nodeId: string) {
    // 202 (started) and 409 (already updating) both carry the worker's
    // status as their body, mirroring startAdminUpdate's contract.
    const url = apiUrl(`/api/registry/nodes/${encodeURIComponent(nodeId)}/update`);
    const res = await fetch(url.toString(), { method: 'POST', headers: mutationHeaders() });
    if (res.status === 202 || res.status === 409) {
      return (await res.json()) as WorkerUpdateStatus;
    }
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (typeof body?.message === 'string') message = body.message;
    } catch {
      // response body wasn't JSON -- fall back to the status text above
    }
    throw new GahApiError(message, res.status, url.pathname);
  },
  updateAllNodes() {
    return postJson<{ results: FleetUpdateResult[] }, Record<string, never>>('/api/registry/fleet/update-all', {});
  },
  setNodeAutoUpdate(nodeId: string, enabled: boolean) {
    return postJson<{ node_id: string; auto_update: boolean; update: NodeUpdateInfo | null }, { enabled: boolean }>(
      `/api/registry/nodes/${encodeURIComponent(nodeId)}/auto-update`,
      { enabled }
    );
  },
  async startAdminUpdate(mode: 'release' | 'source' = 'source', expectedCommit?: string | null) {
    // Like startLoop: 202 (started) and 409 (already running) both carry
    // the current state as their body, not just an error to throw. Any
    // other non-ok status (404 disabled, 403 unauthenticated, 500) is a
    // real error and goes through the same message extraction as
    // postJson/patchJson.
    const url = apiUrl('/api/admin/update');
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { ...mutationHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, expected_commit: expectedCommit ?? undefined })
    });
    if (res.status === 202 || res.status === 409) {
      return (await res.json()) as AdminUpdateState;
    }
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (typeof body?.message === 'string') message = body.message;
    } catch {
      // response body wasn't JSON -- fall back to the status text above
    }
    throw new GahApiError(message, res.status, '/api/admin/update');
  }
};

export const routingCandidatesApi = {
  add: (profile: string, body: Record<string, unknown>) => postJson<unknown, Record<string, unknown>>(`/api/profiles/${encodeURIComponent(profile)}/routing-candidates/add`, body),
  remove: (profile: string, list: string, index: number) => postJson<unknown, { list: string; index: number }>(`/api/profiles/${encodeURIComponent(profile)}/routing-candidates/remove`, { list, index }),
  move: (profile: string, list: string, from: number, to: number) => postJson<unknown, { list: string; from: number; to: number }>(`/api/profiles/${encodeURIComponent(profile)}/routing-candidates/move`, { list, from, to }),
};

export const promptPoliciesApi = {
  set: (profile: string, body: {
    slot: 'worker_guidance' | 'reviewer_guidance';
    task_class?: string;
    reviewer_tier?: string;
    content: string;
    expected_revision: number;
    dry_run?: boolean;
  }) => postJson<import('@git-agent-harness/contracts').PromptPolicyMutationResult, typeof body>(
    '/api/profiles/' + encodeURIComponent(profile) + '/prompt-policies/set',
    body
  ),
  reset: (profile: string, body: {
    slot: 'worker_guidance' | 'reviewer_guidance';
    task_class?: string;
    reviewer_tier?: string;
    expected_revision: number;
  }) => postJson<import('@git-agent-harness/contracts').PromptPolicyMutationResult, typeof body>(
    '/api/profiles/' + encodeURIComponent(profile) + '/prompt-policies/reset',
    body
  ),
  rollback: (profile: string, body: { to_revision: number; expected_revision: number }) =>
    postJson<import('@git-agent-harness/contracts').PromptPolicyMutationResult, typeof body>(
      '/api/profiles/' + encodeURIComponent(profile) + '/prompt-policies/rollback',
      body
    ),
};

export type BackendRunnerKind = 'codex' | 'claude' | 'opencode' | 'openhands' | 'vibe' | 'agy' | 'hermes';
export const backendInstancesApi = {
  authenticate: (profile: string, instance: string) => postJson<{ key: string; repair: LoginRepairView }, { profile: string; instance: string }>('/api/backend-instances/authenticate', { profile, instance }),
  list: (profile: string) => getJson<{ profile: string; backend_instances: import('@git-agent-harness/contracts').BackendInstanceSummary[] }>('/api/backend-instances', { profile }),
  setEnabled: (profile: string, instance: string, enabled: boolean) => postJson<{ profile: string; backend_instances: import('@git-agent-harness/contracts').BackendInstanceSummary[] }, { profile: string; instance: string }>(`/api/backend-instances/${enabled ? 'enable' : 'disable'}`, { profile, instance }),
  add: (profile: string, instance: string, runnerKind: BackendRunnerKind, accountLabel: string) => postJson<{ profile: string; backend_instances: import('@git-agent-harness/contracts').BackendInstanceSummary[] }, { profile: string; instance: string; runnerKind: BackendRunnerKind; accountLabel: string }>('/api/backend-instances/add', { profile, instance, runnerKind, accountLabel }),
  setLabel: (profile: string, instance: string, accountLabel: string) => postJson<{ profile: string; backend_instances: import('@git-agent-harness/contracts').BackendInstanceSummary[] }, { profile: string; instance: string; accountLabel: string }>('/api/backend-instances/label', { profile, instance, accountLabel })
};

type ScheduledChatTask = import('@git-agent-harness/contracts').ScheduledChatTask;
type ScheduledChatTaskInput = import('@git-agent-harness/contracts').ScheduledChatTaskInput;
const scheduledTaskPath = (id: string, action = '') => `/api/scheduled-chat-tasks/${encodeURIComponent(id)}${action}`;
export const scheduledChatTasksApi = {
  list: () => getJson<import('@git-agent-harness/contracts').ScheduledChatTaskList>('/api/scheduled-chat-tasks'),
  create: (input: ScheduledChatTaskInput) => postJson<ScheduledChatTask, ScheduledChatTaskInput>('/api/scheduled-chat-tasks', input),
  update: (id: string, input: ScheduledChatTaskInput) => putJson<ScheduledChatTask, ScheduledChatTaskInput>(scheduledTaskPath(id), input),
  remove: (id: string) => deleteJson<object>(scheduledTaskPath(id)),
  setEnabled: (id: string, enabled: boolean) => postJson<ScheduledChatTask, object>(scheduledTaskPath(id, enabled ? '/resume' : '/pause'), {}),
  runNow: (id: string) => postJson<object, object>(scheduledTaskPath(id, '/run'), {})
};

export const paidRouteApi = {
  list: (profile: string) => getJson<import('@git-agent-harness/contracts').PaidRouteApproval[]>('/api/route-approvals', { profile }),
  change: (action: 'grant' | 'revoke', scope: import('@git-agent-harness/contracts').PaidRouteScope) => postJson<import('@git-agent-harness/contracts').PaidRouteApproval[], import('@git-agent-harness/contracts').PaidRouteScope & { confirm: true }>(`/api/route-approvals/${action}`, { ...scope, confirm: true })
};

export const externalApprovalApi = {
  list: (profile: string) => getJson<import('@git-agent-harness/contracts').ExternalApprovalScope[]>('/api/external-approvals', { profile }),
  change: (action: 'grant' | 'deny' | 'revoke', scope: import('@git-agent-harness/contracts').ExternalApprovalDecisionScope) => postJson<import('@git-agent-harness/contracts').ExternalApprovalScope[], import('@git-agent-harness/contracts').ExternalApprovalDecisionScope & { confirm: true }>(`/api/external-approvals/${action}`, { ...scope, confirm: true })
};

// ---------------------------------------------------------------------------
// CLI Router types — defined locally to match the concurrent backend contract.
export type { CliRouterSnapshot, CliRouterAccount, CliRouterModel, CliRouterQuota as CliRouterAccountQuota, CliRouterSettingsInput as CliRouterSettingsPayload } from '@git-agent-harness/contracts';
import type { CliRouterSnapshot, CliRouterSettingsInput as CliRouterSettingsPayload } from '@git-agent-harness/contracts';

export const cliRouterApi = {
  getSnapshot: () => getJson<CliRouterSnapshot>('/api/cli-router'),
  saveSettings: (body: CliRouterSettingsPayload) =>
    putJson<{ success: true }, CliRouterSettingsPayload>('/api/cli-router/settings', body),
  setRouting: (body: { strategy: CliRouterSnapshot['strategy']; sessionAffinity: boolean }) =>
    postJson<{ success: true }, typeof body>('/api/cli-router/routing', body),
  setAccountStatus: (body: { id: string; disabled: boolean }) =>
    postJson<{ success: true }, typeof body>('/api/cli-router/accounts/status', body),
  refreshAccount: (body: { id: string }) =>
    postJson<CliRouterSnapshot, typeof body>('/api/cli-router/accounts/refresh', body),
};

export const agentCliApi = {
  versions: () => getJson<import('@git-agent-harness/contracts').AgentVersionsSnapshot>('/api/agents/versions'),
  update: (node_id: string, backend: string) => postJson<{ accepted: boolean }, { node_id: string; backend: string }>('/api/agents/update', { node_id, backend }),
};

import type { McpDetectedServer, McpServerInput, McpServersSummary } from '@git-agent-harness/contracts';
/** Owner-only routes; a secret value of null keeps the stored one. */
export const mcpServersApi = {
  list: () => getJson<McpServersSummary>('/api/mcp-servers'),
  detected: () => getJson<{ servers: McpDetectedServer[]; unavailable: { agent: string; reason: string }[] }>('/api/mcp-servers/detected'),
  create: (server: McpServerInput) => postJson<McpServersSummary, McpServerInput>('/api/mcp-servers', server),
  update: (name: string, server: McpServerInput) => putJson<McpServersSummary, McpServerInput>(`/api/mcp-servers/${encodeURIComponent(name)}`, server),
  remove: (name: string) => deleteJson<McpServersSummary>(`/api/mcp-servers/${encodeURIComponent(name)}`),
  importDetected: (agent: string, name: string, digest: string) => postJson<McpServersSummary, { agent: string; name: string; digest: string }>('/api/mcp-servers/import', { agent, name, digest })
};
