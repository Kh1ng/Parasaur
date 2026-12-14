import { notificationChannelFailure } from './notifyDelivery.js';
import { recordedUsageReport } from './recordedUsage.js';
import { parseDispatchExecutionOptions } from './dispatchExecutionOptions.js';
import { requestFailure } from './requestFailure.js';
import { chatAccounts } from './chatAccounts.js';
import { gitLabEventsRouter, type GitLabRouteDeps } from './integrations/gitlab/route.js';
import { gitLabQueueRouter } from './integrations/gitlab/queueRoute.js';
import { gitLabRunsRouter } from './integrations/gitlab/runsRoute.js';
import { GitLabIdentity, type GitLabIdentityProvider } from './integrations/gitlab/identity.js';
import { parseSkillSelections } from './skillSelections.js';
import { cancelFactoryDispatch, cancellationTarget } from './factoryCancellation.js';
import { runningWorkers } from './runningWorkers.js';
import { documentRouter } from './integrations/gitlab/embedView.js';
import express from 'express';
import type { ActivityEvent, ActivityKind, NodeRoleStatus } from '@git-agent-harness/contracts';
import { workerRouteGuard, validateNodeRole } from './nodeRole.js';
import { workerMemoryRouter } from './workerMemory.js';
import { paidRouteApprovalsRouter } from './paidRouteApprovals.js';
import { externalApprovalsRouter } from './externalApprovals.js';
import { backendInstancesRouter } from './backendInstances.js';
import { mcpServersRouter } from './mcpServerRoutes.js';
import { pmPlansRouter } from './pmPlans.js';
import { scheduledChatTasksRouter, type ScheduledChatTasks } from './scheduledChatTasks.js';
import { planningRouter } from './planning.js';
import { nodeSetupRouter } from './nodeSetup.js';
import { notificationSettingsRouter, type NotificationSettingsDeps } from './notificationSettings.js';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import os from 'node:os';
import { statfsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getServerReadiness } from './serverReadiness.js';
import { getWorkspaceConfigSummary, runWorkspaceHook, setWorkspaceHookPolicy } from './workspaceConfig.js';
import { terminals } from './terminals.js';
import { WORKSPACE_HOOK_POLICIES, type WorkspaceHookPolicy } from '@git-agent-harness/contracts';
import {
  runStatus,
  runQuota,
  runReport,
  runReportSeries,
  runLedgerWork,
  runSync,
  runLedgerSummary,
  runLedgerClearAttempts,
  runCancelDispatch,
  runAvailability,
  runAvailabilityClear,
  runHoldSet,
  runHoldClear,
  runEvents,
  runProfileList,
  runProfileAdd,
  runProfileSet,
  runProfileChecks,
  runProfileRemove,
  runConfigSet,
  runConfigShow,
  runConfigShowProfile,
  runDoctor,
  getLoopStatus,
  startLoop,
  stopLoop,
  type ProfileAddOptions,
  type ProfileSetOptions,
  type ProfileRemoveOptions,
  type ConfigSetOptions,
  runTelemetryAggregate,
  runClaimsList,
  runQuotaList,
  runExternalApprovalInspect,

  runRoutingCandidateMutation,
  runPromptPolicyMutation,
  runPlanningMap,
} from './gahCli.js';
import { COORDINATOR_VERSION, REPORT_GROUP_BY_VALUES } from '@git-agent-harness/contracts';
import { NodeFactoryError } from './nodeFactory.js';
import type {
  ReportGroupBy,
  ReportSeriesData,
  ConfigProfileSummary,
  SettingsConfigProfileSummary,
  DoctorSnapshot,
  ProfileSummary,
  ChatSessionEvent,
  SkillAudience
} from '@git-agent-harness/contracts';
import { parseGitLabDispatchContext } from './integrations/gitlab/dispatchContext.js';
import { getFleetDispatch, sessionStore } from './wsServer.js';
import { GAHError } from '@git-agent-harness/shared';
import { ISSUE_MANAGED_ERROR_CODE, assertIssueNotManaged } from './managedIssues.js';
import { ActivityFeed, validateNotificationPreferences } from './activityFeed.js';
import type { SessionOptions } from './sessions/SessionManager.js';
import { deviceAgentsSnapshot } from './deviceAgents.js';
import { factoryRunOutput } from './factoryRunOutput.js';
import { readLedger, roleMetrics } from './roleMetrics.js';
import { readPriceBook, refreshModelPrices } from './modelPricing.js';
import { helperPriceExtractor } from './modelPriceHelper.js';
import { deriveControllerActivity, deriveLastDecision } from './controllerActivity.js';
import { authMiddleware, coordinatorTokenMatches, isLocalAddress, requireOwner } from './authMiddleware.js';
import { DeviceAccess } from './deviceAccess.js';
import { mutationSafety } from './mutationSafety.js';
import { pairingRouter } from './pairing.js';
import { getCoordinatorIdentity } from './coordinatorIdentity.js';
import { resolveChatProject } from './projectCatalog.js';
import { RegistryService, NodeDoctorError } from './registryService.js';
import { ClaimsService } from './claimsService.js';
import { claimsRouter } from './claimsRouter.js';
import { nativeGrantRouter } from './nativeGrantRouter.js';
import { NativeDispatchBroker } from './nativeDispatchBroker.js';
import { NativeWorkerHttpTransport } from './nativeWorkerTransport.js';
import { NativeDispatchProducer } from './nativeDispatchProducer.js';
import { nativeDispatchAuthority, nativeContinuationAuthority } from './nativeDispatchAuthority.js';
import { runReceiveNativeResult } from './gahCli.js';
import { chooseDefaultProfile, defaultProfile } from './defaultProfile.js';
import { nativeWorkerRouter, type NativeWorker } from './nativeWorker.js';
import { POLICY_AUDIT_LIMIT, backendForProfile, chatModeFromSettings, helperRouteFor, projectPolicy, quotaRouteForProfile, readSettings as readManagerChatSettings, setBackendForProfile, validHelperRoute, validProjectKey, writeSettings as writeManagerChatSettings, type PolicyAuditRecord } from './managerChat/settingsStore.js';
import { authorizeModeChange, parsePermissionMode, type PermissionActor } from './managerChat/permissionPolicy.js';
import { gatewayBaseUrl, gatewayApiKey, gatewayHealth, recall } from './managerChat/memoryGatewayClient.js';
import { readGatewaySettings, writeGatewaySettings } from './gatewaySettingsStore.js';
import { detectTailscaleIPv4 } from './tailscaleDetect.js';
import { listManagerBackends } from './managerChat/registry.js';
import {
  listCommandsForProfile as listManagerChatCommands,
  listModelsForProfile as listManagerChatModels,
  listModelsForBackend as listManagerChatModelsForBackend,
  setModelForProfile as setManagerChatModel,
  setReasoningEffortForProfile as setManagerChatReasoningEffort,
  listChatSessions,
  createChatSession,
  forkChatSession,
  archiveChatSession,
  restoreChatSession,
  updateChatSession,
  chatPermissionMode,
  setChatPermissionMode,
  notePolicyChange,
  resetElevatedChatModes,
  getChatPreview as getManagerChatPreview,
  setChatPreview as setManagerChatPreview,
  listChatIssuesForProfile as listManagerChatIssues,
  startChatFromIssue as startManagerChatFromIssue,
  listChatPrsForProfile as listManagerChatPrs,
  startChatFromPr as startManagerChatFromPr,
  startSeededChat,
  enqueueManagerWake as enqueueManagerChatWake,
  findProfileInfo as findChatProfileInfo
} from './managerChat/ManagerChatManager.js';
import { ChatRewindError, rewindChatSession, undoChatRewind } from './managerChat/chatRewind.js';
import { PreviewTargetRefusedError } from './managerChat/previewProxy.js';
import { reclaimChatSessions } from './managerChat/chatMaintenance.js';
import { getSession, listAllChatSessions, peekSessionCwd, resolveSessionCwd, chatSessionStoreOptions } from './managerChat/chatSessions.js';
import { MAX_CHAT_SEARCH_QUERY_LENGTH, searchChatMessages } from './managerChat/chatSearch.js';
import { usageRollup } from './managerChat/usageRollup.js';
import { MessagingBridge } from './managerChat/messagingBridge.js';
import { projectRoutes } from './projectRoutes.js';
import { chatNodes, chatRoute, configureChatRouting } from './chatRouting.js';
import { cliRouterRouter, type createCliRouterQuotaObserver } from './cliRouter.js';
import { timed } from './serverTiming.js';
import type { AuthHealthMonitor, AuthHealthProber } from './authHealth.js';
import { LoginRepairError, type LoginRepairBroker, type LoginRepairs, type RepairPrincipal } from './loginRepair.js';
import { createWorkerChatRouter } from './workerChat.js';
import { getGitStatusCached, getGitBranchesCached, getGitLogCached, getGitWorktreesCached, getGitReviewState, getReviewChangesForHelper, getSelectedChangesForHelper, getWorktreeDiff, getBranchDiff, getPrChecksForBranch, commitGitChanges, cliInDir, GitDiffClientError } from './gitCache.js';
import { commitMessageInput, helperFallback, linkedIssueNumbers, prSummaryInput, publicSuggestion, readHelperUsage, recordHelperUsage, runHelperTask, type HelperTaskResult } from './managerChat/helperTasks.js';
import { fetchLinkedChatIssues } from './managerChat/issueChats.js';
import { createGitLabMergeRequest, findOpenPullRequest, publishPullRequest, updatePullRequest } from './gitPullRequest.js';
import {
  addCanonicalSkillBinding,
  clearSkillBindings,
  deleteSkill,
  getSkill,
  ensureSkillAudience,
  listSkillSummaries,
  listSkills,
  MANAGER_SKILL_ID,
  parseSkillAudience,
  parseSkillResolutionRole,
  putSkill,
  resolveSkillBindings,
  seedSkillFromDocs,
  setSkillBindings,
  skillBindingSummary
} from './skillBank.js';
import { readLog as readManagerChatLog, visibleEvents as visibleChatEvents } from './managerChat/sessionLog.js';
import { chatAttachmentRateLimit, createChatAttachmentRouter } from './managerChat/chatAttachmentRoutes.js';
import {
  getPendingCommits,
  readAdminUpdateState,
  startAdminUpdate,
  type AdminUpdatePendingInfo,
  type AdminUpdateState,
  type StartAdminUpdateResult
} from './adminUpdate.js';
import { getReleaseStatus, ReleaseChanged, selectReleaseManifest } from './releaseFeed.js';
import { AgentCliVersions } from './agentCliVersions.js';
import { AgentCliFleet, agentCliRouter } from './agentCliRoutes.js';
import { WorkerUpdateService } from './workerUpdate.js';
import { WorkerUpdateBroker, WorkerUpdateError } from './workerUpdateBroker.js';
import type { WebPushNotifications } from './webPush.js';
import type { ApnsNotifications } from './apns.js';
import { buildDiagnosticsBundle } from './diagnostics.js';
import type { FleetUpdateResult, WorkerUpdateStatus } from '@git-agent-harness/contracts';

const SERVER_VERSION = COORDINATOR_VERSION;

type ConfigEffectiveDeps = {
  runConfigShowProfile: (profile: string) => Promise<ConfigProfileSummary>;
  runDoctor: (profile: string) => Promise<DoctorSnapshot>;
};

type CreateServerOptions = Partial<ConfigEffectiveDeps> & {
  usageReport?: Parameters<typeof recordedUsageReport>[1];
  runProfileChecks?: typeof runProfileChecks;
  runProfileList?: () => Promise<ProfileSummary[]>;
  runProfileAdd?: (options: ProfileAddOptions) => Promise<void>;
  registryService?: RegistryService;
  claimsService?: ClaimsService;
  nativeDispatchBroker?: NativeDispatchBroker;
  nativeDispatchRoot?: string;
  nativeWorker?: NativeWorker;
  coordinatorPort?: number;
  deviceAccess?: DeviceAccess;
  node?: NodeRoleStatus;
  getPendingCommits?: typeof getPendingCommits;
  startAdminUpdate?: typeof startAdminUpdate;
  readAdminUpdateState?: typeof readAdminUpdateState;
  detectTailscaleIPv4?: typeof detectTailscaleIPv4;
  messagingBridge?: MessagingBridge;
  webPushNotifications?: WebPushNotifications;
  apnsNotifications?: ApnsNotifications;
  activityFeed?: ActivityFeed;
  /** This node's login checks, reported in /api/status (#1271). */
  authHealthProber?: AuthHealthProber;
  /** Central's fleet view of logins. */
  authHealthMonitor?: AuthHealthMonitor;
  /** This node's login repairs (#1272); central reaches a worker's through its route. */
  loginRepairs?: LoginRepairs;
  loginRepairBroker?: LoginRepairBroker;
  /** Issue #1416: the release channel feed behind "Update available". */
  getReleaseStatus?: typeof getReleaseStatus;
  /** This worker's release update service (#1416); central drives it through the broker. */
  workerUpdates?: WorkerUpdateService;
  agentCliVersions?: AgentCliVersions;
  agentCliFleet?: AgentCliFleet;
  /** Central's coordinator-driven worker update broker (#1416). */
  workerUpdateBroker?: WorkerUpdateBroker;
  cliRouterQuotaObserver?: ReturnType<typeof createCliRouterQuotaObserver>;
  /** Issue #1454: test seams for the notification module routes. */
  notificationSettings?: Omit<NotificationSettingsDeps, 'record'>;
  buildDiagnosticsBundle?: typeof buildDiagnosticsBundle;
  gitLabEvents?: GitLabRouteDeps;
  /** Trusted server-side extension only; never selected by request headers. */
  gitLabIdentityProvider?: GitLabIdentityProvider;
  /** Trusted node extensions share the API's authentication and owner boundary.
   * Mounted before role filtering so a worker can expose its own output. */
  ownerRoutes?: (mutation: ReturnType<typeof mutationSafety>) => express.Router;
  /** Central's scheduled manager chat prompts; owner-only routes when present. */
  scheduledChatTasks?: ScheduledChatTasks;
};

const activityKinds = new Set<ActivityKind>([
  'dispatch_completed', 'dispatch_failed', 'dispatch_deferred', 'review_ready', 'chat_turn_completed',
  'chat_turn_failed', 'chat_permission_requested', 'node_offline', 'node_back',
  'quota_near_limit', 'gateway_down', 'action_required'
]);

function postedActivity(value: unknown): ActivityEvent | null {
  if (!value || typeof value !== 'object') return null;
  const event = value as Record<string, unknown>;
  const text = (key: string, max: number, nullable = false): string | null | undefined => {
    const item = event[key];
    if (item === undefined || (nullable && item === null)) return item as null | undefined;
    return typeof item === 'string' && item.length > 0 && item.length <= max ? item : undefined;
  };
  const id = text('id', 160);
  const occurredAt = text('occurredAt', 64);
  const profile = text('profile', 160, true);
  const title = text('title', 200);
  const message = text('message', 1_000);
  const kind = event.kind;
  const severity = event.severity;
  if (!id || !occurredAt || profile === undefined || !title || !message
    || typeof kind !== 'string' || !activityKinds.has(kind as ActivityKind)
    || !['info', 'success', 'warning', 'error'].includes(String(severity))
    || !Number.isFinite(Date.parse(occurredAt))) return null;
  const validOptional = (key: string) => event[key] === undefined || event[key] === null
    || (typeof event[key] === 'string' && (event[key] as string).length > 0 && (event[key] as string).length <= 160);
  if (!validOptional('sessionId') || !validOptional('workId') || !validOptional('nodeId')) return null;
  const nodeState = event.nodeState as ActivityEvent['nodeState'];
  if (nodeState !== undefined && !['healthy', 'stale', 'unreachable', 'auth_failed', 'incompatible'].includes(nodeState)) return null;
  const sessionId = event.sessionId as string | null | undefined;
  const workId = event.workId as string | null | undefined;
  const nodeId = event.nodeId as string | null | undefined;
  return { id, occurredAt, profile, kind: kind as ActivityKind,
    severity: severity as ActivityEvent['severity'], title, message, sessionId, workId, nodeId, nodeState };
}

const DEFAULT_CONFIG_EFFECTIVE_DEPS: ConfigEffectiveDeps = {
  runConfigShowProfile,
  runDoctor
};

/** Validate and seed the central skill bank before the HTTP server starts. */
export function initializeSkillBank(node: NodeRoleStatus = { role: 'central', central_url: null }): void {
  if (node.role === 'worker') throw new Error('A worker must not initialize a local skill bank.');
  listSkills();
  const docsPath = process.env.PARASAUR_SKILL_DOCS_PATH
    || fileURLToPath(new URL('../../../docs/gah-manager-skill.md', import.meta.url));
  try {
    seedSkillFromDocs(
      docsPath,
      'docs/gah-manager-skill.md',
      'gah-manager',
      '1.0.0',
      'GAH Project Manager & Orchestrator',
      'The GAH manager agent skill: sits above worker agents to break down issues, enforce policies, and dispatch isolated tasks.',
      ['hermes', 'codex', 'claude', 'opencode'],
      // #1730: the manager skill carries the manager's role text, so it is
      // manager-only; worker resolutions filter it out by audience.
      'manager'
    );
  } catch (error) {
    console.error('Failed to seed skill bank from docs:', error);
  }
  // Banks written before the audience field existed keep the built-in
  // manager skill unmarked (the idempotent seed never overwrites them), so
  // mark every existing gah-manager version manager-only. Content, versions
  // and bindings are untouched, so version pins survive (#1730).
  ensureSkillAudience('gah-manager', 'manager');
  if (getSkill('gah-manager')) {
    for (const backend of ['hermes', 'codex', 'claude', 'opencode']) {
      addCanonicalSkillBinding('gah-manager', backend);
    }
  }
}

/** Same hardcoded default as wsServer.ts's welcome message, until Settings
 * gains real profile switching (see apps/web Settings page). */

function isReportGroupBy(value: unknown): value is ReportGroupBy {
  return REPORT_GROUP_BY_VALUES.some(groupBy => groupBy === value);
}

function observedSkills(profile: string, backend: string, sessionId?: string): { id: string; version: string }[] | null {
  const options = sessionId && sessionId !== 'default' ? { sessionId } : {};
  // A rewind hides later turns; their skills are no longer what was applied.
  const applied = visibleChatEvents(readManagerChatLog(profile, options))
    .reverse()
    .find((event: ChatSessionEvent) => event.type === 'skills/applied' && event.backend === backend);
  return applied?.type === 'skills/applied' ? applied.skills : null;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function gatewayPort(url: string): string {
  try {
    return new URL(url).port || '8420';
  } catch {
    return '8420';
  }
}

function toSettingsConfigProfileSummary(config: ConfigProfileSummary): SettingsConfigProfileSummary {
  const { env_file, env_file_prod, ...notifications } = config.notifications;
  return {
    ...config,
    notifications: {
      ...notifications,
      env_file_configured: env_file != null,
      env_file_prod_configured: env_file_prod != null
    }
  };
}

function getLocalResourcePressure() {
  const cpus = os.cpus().length || 0;
  const loadAvg = os.loadavg()[0] || 0;
  const cpuPercent = cpus > 0 ? Math.max(0, Math.min(100, (loadAvg / cpus) * 100)) : null;
  const rssBytes = process.memoryUsage().rss;
  let diskPercent: number | null = null;
  try {
    const stats = statfsSync(process.cwd());
    if (stats.blocks > 0) {
      diskPercent = Math.max(0, Math.min(100, ((stats.blocks - stats.bfree) / stats.blocks) * 100));
    }
  } catch {
    diskPercent = null;
  }
  return {
    cpu_percent: cpuPercent,
    rss_bytes: rssBytes,
    disk_percent: diskPercent
  };
}

export function createServer(
  configDeps: CreateServerOptions = {}
): express.Express {
  const configEffectiveDeps: ConfigEffectiveDeps = {
    ...DEFAULT_CONFIG_EFFECTIVE_DEPS,
    ...configDeps
  };
  const coordinatorPort = configDeps.coordinatorPort ?? 3773;
  const listProfiles = configDeps.runProfileList ?? runProfileList;
  const addProfile = configDeps.runProfileAdd ?? runProfileAdd;
  const getPendingCommitsFn = configDeps.getPendingCommits ?? getPendingCommits;
  const startAdminUpdateFn = configDeps.startAdminUpdate ?? startAdminUpdate;
  const readAdminUpdateStateFn = configDeps.readAdminUpdateState ?? readAdminUpdateState;
  const getReleaseStatusFn = configDeps.getReleaseStatus ?? getReleaseStatus;
  const detectTailscaleIPv4Fn = configDeps.detectTailscaleIPv4 ?? detectTailscaleIPv4;
  const buildDiagnosticsBundleFn = configDeps.buildDiagnosticsBundle ?? buildDiagnosticsBundle;
  const gatewaySettingsSummary = async () => {
    const apiKey = gatewayApiKey();
    const stored = readGatewaySettings();
    return {
      url: gatewayBaseUrl(),
      apiKeyConfigured: !!apiKey,
      enabled: stored.enabled,
      disabledProfiles: stored.disabledProfiles,
      contextPolicy: stored.contextPolicy,
      contextPolicies: stored.contextPolicies,
      degraded: gatewayHealth(),
      tailscaleIPv4: await detectTailscaleIPv4Fn()
    };
  };

  const node = validateNodeRole(configDeps.node ?? { role: 'central', central_url: null });
  const messagingBridge = configDeps.messagingBridge ?? new MessagingBridge();
  const registryService =
    configDeps.registryService ||
    new RegistryService(node.role === 'worker' ? null : undefined, getCoordinatorIdentity(undefined, coordinatorPort).advertised_url, coordinatorPort);
  let claimsService = configDeps.claimsService;
  const centralClaims = () => claimsService ??= new ClaimsService();
  const app = express();
  if (node.role === 'central') app.locals.deviceAccess = configDeps.deviceAccess ?? new DeviceAccess();
  if (node.role === 'central') app.locals.gitLabIdentity = new GitLabIdentity(configDeps.gitLabIdentityProvider, app.locals.deviceAccess);
  if (node.role === 'central' && (configDeps.webPushNotifications || configDeps.apnsNotifications)) {
    app.locals.deviceAccess.onRevoke((deviceId: string) => {
      configDeps.webPushNotifications?.removeForDevice(deviceId);
      configDeps.apnsNotifications?.removeForDevice(deviceId);
    });
  }
  // Trust X-Forwarded-* only when the immediate hop is loopback (a TLS-terminating
  // reverse proxy on this same host). `true` would trust those headers from any
  // direct peer, letting a remote attacker forge `X-Forwarded-Proto: https` and
  // defeat authMiddleware's TLS requirement outright.
  app.set('trust proxy', 'loopback');

  // Middleware
  app.use(cors());
  app.use(express.json());
  if (node.role === 'central') {
    const gitLabEvents = gitLabEventsRouter(configDeps.gitLabEvents);
    app.locals.gitLabEventsQueue = gitLabEvents.queue;
    app.locals.gitLabEventsStore = gitLabEvents.store;
    app.use('/api/integrations/gitlab', gitLabEvents);
  }
  if (node.role === 'central') {
    // Telegram delivers every update for the bot from its own servers, so
    // this bounds unpaired senders and bad-secret probes, not one operator.
    // Telegram retries an update refused with 429, so a burst is delayed,
    // not lost.
    const telegramWebhookLimit = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false,
      message: { error: 'rate_limited' } });
    app.post('/api/manager-chat/bridge/telegram', telegramWebhookLimit, async (req, res) => {
      if (!req.secure && !isLocalAddress(req.socket.remoteAddress ?? '')) {
        res.status(403).json({ error: 'https_required' });
        return;
      }
      if (!messagingBridge.telegramAuthenticated(req.get('X-Telegram-Bot-Api-Secret-Token'))) {
        res.status(401).json({ error: 'authentication_required' });
        return;
      }
      try {
        const result = await messagingBridge.handleTelegram(req.body);
        res.status(result.duplicate ? 200 : 202).json({ accepted: true, ...result });
      } catch {
        console.error('[messagingBridge] Telegram update failed; retry the same update id.');
        res.status(502).json({ error: 'messaging_bridge_failed' });
      }
    });
  }
  // Pairing's public offer/request flows retain origin and transport checks;
  // device management and delegated approval enforce authority inside the router.
  if (node.role === 'central') app.use('/api/pairing', pairingRouter(app.locals.deviceAccess, getCoordinatorIdentity(undefined, coordinatorPort), request => {
    const event: ActivityEvent = {
      id: `pairing:${request.id}`, occurredAt: new Date().toISOString(), profile: null,
      kind: 'action_required', severity: 'warning', title: 'Device sign-in approval requested',
      message: `${request.name} wants dashboard control. Compare its matching code in Settings.`, pairingRequestId: request.id,
    };
    if (configDeps.activityFeed?.record(event)) sessionStore.broadcast({ type: 'activity.event', event });
  }));
  // Attachment uploads and discards write files: rate-limited per client
  // before auth, so a flood is refused before it costs an auth check.
  app.use('/api/manager-chat/attachments', chatAttachmentRateLimit());
  // All API reads and mutations share one boundary, including future routes.
  // Direct same-origin loopback access remains local; /health stays public.
  app.use('/api', authMiddleware);
  // Context-scoped runs feed for the GitLab panel (#1595): a read-only
  // GET behind the same auth as every other /api route. The events route
  // (#1592) mounts its own hook-secret boundary before this line; workers
  // expose neither.
  if (node.role === 'central') app.use('/api/integrations/gitlab', gitLabRunsRouter());
  const mutation = mutationSafety(getCoordinatorIdentity(undefined, coordinatorPort).node_id);
  if (configDeps.ownerRoutes) app.use('/api/owner', requireOwner, configDeps.ownerRoutes(mutation));
  app.use(workerRouteGuard(node));
  if (configDeps.scheduledChatTasks) app.use('/api/scheduled-chat-tasks', requireOwner, scheduledChatTasksRouter(configDeps.scheduledChatTasks, mutation));
  if(node.role==='worker' && configDeps.nativeWorker) app.use('/api/native-worker',nativeWorkerRouter(configDeps.nativeWorker));
  if (node.role === 'central') app.use('/api/integrations/gitlab',
    gitLabQueueRouter(app.locals.gitLabEventsStore, app.locals.gitLabEventsQueue, mutation));
  const agentCliVersions = configDeps.agentCliVersions ?? new AgentCliVersions(getCoordinatorIdentity(undefined, coordinatorPort));
  const agentCliFleet = configDeps.agentCliFleet ?? (node.role === 'central' ? new AgentCliFleet(agentCliVersions, registryService) : undefined);
  app.use('/api/agents', agentCliRouter(agentCliVersions, agentCliFleet, mutation));
  if (node.role === 'central' && (configDeps.webPushNotifications || configDeps.apnsNotifications)) {
    app.use('/api/push', rateLimit({
      windowMs: 60_000,
      limit: 60,
      standardHeaders: true,
      legacyHeaders: false
    }));
  }
  const rejectInvalidRequest = (res: express.Response, code: string, error: unknown) => {
    res.status(400).json({ error: code, message: error instanceof Error ? error.message : String(error) });
  };
  if (node.role === 'central' && configDeps.activityFeed) {
    const canApprovePairing = (res: express.Response): boolean => res.locals.authPrincipal?.kind === 'owner'
      || app.locals.deviceAccess.canApprovePairing(res.locals.authPrincipal?.id ?? '');
    // Workers post every Rust-side activity event here; the route writes an
    // audit receipt, so it is rate-limited like the other writing mounts.
    app.use('/api/activity', rateLimit({
      windowMs: 60_000,
      limit: 600,
      standardHeaders: true,
      legacyHeaders: false
    }));
    app.post('/api/activity', mutation('activity.record'), (req, res) => {
      const event = postedActivity(req.body);
      if (!event) return res.status(400).json({ error: 'invalid_activity', message: 'Supply a valid, length-bounded activity event.' });
      const recorded = configDeps.activityFeed!.record(event);
      if (recorded) sessionStore.broadcast({ type: 'activity.event', event }, undefined, event.profile ?? undefined);
      return res.status(recorded ? 201 : 200).json({ recorded, id: event.id });
    });
    app.get('/api/activity/notifications', (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const feed = configDeps.activityFeed!;
      const canApprove = canApprovePairing(res);
      res.json({ events: feed.notifications(canApprove), unread: feed.unreadCount(canApprove) });
    });
    app.get('/api/activity/notification-preferences', (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(configDeps.activityFeed!.notificationPreferences());
    });
    // Like marking activity read, this shared notification choice is idempotent
    // and available to authenticated paired devices. The mount rate-limits writes.
    app.post('/api/activity/notification-preferences', (req, res) => {
      let preferences;
      try { preferences = validateNotificationPreferences(req.body); }
      catch (error) { return rejectInvalidRequest(res, 'invalid_notification_preference', error); }
      try { return res.json(configDeps.activityFeed!.setNotificationPreferences(preferences)); }
      catch { return res.status(500).json({ error: 'notification_preference_save_failed' }); }
    });
    // Idempotent by nature, so no replay receipt; the mount above rate-limits it.
    app.post('/api/activity/read', (req, res) => {
      const ids: unknown = req.body?.ids;
      const all = req.body?.all === true;
      if (!all && !(Array.isArray(ids) && ids.length > 0 && ids.length <= 200 && ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256))) {
        return res.status(400).json({ error: 'invalid_activity_read', message: 'Supply up to 200 notification ids, or all: true.' });
      }
      const feed = configDeps.activityFeed!;
      const canApprove = canApprovePairing(res);
      const changed = feed.markRead(all ? 'all' : ids as string[], canApprove);
      return res.json({ changed, unread: feed.unreadCount(canApprove) });
    });
  }
  if (node.role === 'central' && configDeps.webPushNotifications) {
    const push = configDeps.webPushNotifications;
    app.get('/api/push/public-key', (_req, res) => res.json({ publicKey: push.publicKey() }));
    app.get('/api/push/subscriptions', (_req, res) => res.json(push.list()));
    app.post('/api/push/subscriptions', mutation('push_subscription.add'), (req, res) => {
      try {
        res.status(201).json(push.register(req.body?.subscription, req.body?.label, res.locals.authPrincipal?.kind === 'device' ? res.locals.authPrincipal.id : undefined));
      } catch (error) {
        rejectInvalidRequest(res, 'invalid_push_subscription', error);
      }
    });
    app.delete('/api/push/subscriptions/:id', mutation('push_subscription.remove'), (req, res) => {
      try {
        const result = push.remove(req.params.id);
        res.status(result.removed ? 200 : 404).json(result);
      } catch (error) {
        rejectInvalidRequest(res, 'invalid_push_subscription', error);
      }
    });
  }
  if (node.role === 'central' && configDeps.apnsNotifications) {
    const apns = configDeps.apnsNotifications;
    app.get('/api/push/apns-devices', (_req, res) => res.json(apns.list()));
    app.post('/api/push/apns-devices', mutation('apns_device.add'), (req, res) => {
      try {
        res.status(201).json(apns.register(req.body, res.locals.authPrincipal?.kind === 'device' ? res.locals.authPrincipal.id : undefined));
      } catch (error) {
        rejectInvalidRequest(res, 'invalid_apns_device', error);
      }
    });
    app.delete('/api/push/apns-devices/:id', mutation('apns_device.remove'), (req, res) => {
      try {
        const result = apns.remove(req.params.id);
        res.status(result.removed ? 200 : 404).json(result);
      } catch (error) {
        rejectInvalidRequest(res, 'invalid_apns_device', error);
      }
    });
  }
  if (node.role === 'central') configureChatRouting(registryService, () => getCoordinatorIdentity(undefined, coordinatorPort));
  // Worker chat actions start git processes and write files (worktree create,
  // handoff commits and pushes), so the route is rate-limited like /api/push.
  app.use('/api/worker-chat', rateLimit({
    windowMs: 60_000,
    limit: 240,
    standardHeaders: true,
    legacyHeaders: false
  }));
  app.use('/api/worker-chat', createWorkerChatRouter({ node, nodeId: getCoordinatorIdentity(undefined, coordinatorPort).node_id }));
  app.use('/api/worker-memory', workerMemoryRouter());
  app.use('/api/pm', pmPlansRouter());
  if (node.role === 'central') app.use('/api/planning', planningRouter({ map: runPlanningMap, startChat: startSeededChat }));
  app.use('/api/route-approvals', paidRouteApprovalsRouter(mutation));
  app.use('/api/external-approvals', externalApprovalsRouter(mutation));
  app.use('/api/backend-instances', backendInstancesRouter(mutation));
  if (node.role === 'central') app.use('/api/mcp-servers', rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }), mcpServersRouter(mutation));
  if (node.role === 'central') {
    app.use('/api/cli-router', rateLimit({
      windowMs: 60_000,
      limit: 60,
      standardHeaders: true,
      legacyHeaders: false
    }));
    app.use('/api/cli-router', cliRouterRouter(mutation, {}, configDeps.cliRouterQuotaObserver));
  }
  if (node.role === 'central') {
    // Pairing and revoking rewrite the operator file; both are rare owner
    // actions, so a small budget is plenty.
    const bridgeOperatorLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false,
      message: { error: 'rate_limited' } });
    app.use('/api/manager-chat/bridge/operators', bridgeOperatorLimit);
    app.get('/api/manager-chat/bridge/operators', requireOwner, (_req, res) => {
      res.json({ operators: messagingBridge.listOperators() });
    });
    app.post('/api/manager-chat/bridge/operators', mutation('messaging_bridge.pair'), (req, res) => {
      try { res.status(201).json({ operator: messagingBridge.pair(req.body ?? {}) }); }
      catch (error) { rejectInvalidRequest(res, 'invalid_bridge_operator', error); }
    });
    app.post('/api/manager-chat/bridge/operators/revoke', mutation('messaging_bridge.revoke'), (req, res) => {
      try { res.json({ operator: messagingBridge.revoke(req.body?.operatorId) }); }
      catch (error) { res.status(404).json({ error: 'bridge_operator_not_found', message: error instanceof Error ? error.message : String(error) }); }
    });
  }

  // Issue #149: ordered routing-candidate editing. Mutations wrap the fixed
  // `gah config routing-candidate` commands (the CLI owns effective-list
  // resolution, validation before save, and the profile-level write);
  // reads come from the config projection the Settings page already loads.
  const routingCandidateText = (value: unknown, max: number): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
  const routingCandidateNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  for (const action of ['add', 'remove', 'move'] as const) {
    app.post(`/api/profiles/:profile/routing-candidates/${action}`, mutation(`config.routing_candidate.${action}`), async (req, res) => {
      const profile = req.params.profile;
      if (!routingCandidateText(profile, 128)) {
        return res.status(400).json({ error: 'invalid_profile', message: 'Choose a configured profile.' });
      }
      const body = req.body ?? {};
      const allowed = ['profile', 'list', 'backend', 'instance', 'model', 'quota_pool', 'priority', 'included_in_quota', 'requires_approval', 'marginal_cost_usd', 'index', 'from', 'to'];
      if (Object.keys(body).some(key => !allowed.includes(key)) || !routingCandidateText(body.list, 16)) {
        return res.status(400).json({ error: 'invalid_request', message: 'Invalid routing-candidate mutation.' });
      }
      const params: Record<string, unknown> = { profile, list: body.list };
      if (action === 'add') {
        if (!routingCandidateText(body.backend, 128)) return res.status(400).json({ error: 'invalid_request', message: 'backend is required.' });
        params.backend = body.backend;
        for (const key of ['instance', 'model', 'quota_pool'] as const) {
          if (body[key] !== undefined && !routingCandidateText(body[key], 512)) return res.status(400).json({ error: 'invalid_request', message: `Invalid ${key}.` });
          if (body[key] !== undefined) params[key] = body[key];
        }
        if (body.priority !== undefined && !routingCandidateNum(body.priority)) return res.status(400).json({ error: 'invalid_request', message: 'Invalid priority.' });
        if (body.priority !== undefined) params.priority = body.priority;
        if (body.included_in_quota !== undefined) params.included_in_quota = body.included_in_quota === true;
        if (body.requires_approval !== undefined) params.requires_approval = body.requires_approval === true;
        if (body.marginal_cost_usd !== undefined && !routingCandidateNum(body.marginal_cost_usd)) return res.status(400).json({ error: 'invalid_request', message: 'Invalid marginal cost.' });
        if (body.marginal_cost_usd !== undefined) params.marginal_cost_usd = body.marginal_cost_usd;
      }
      if (action === 'remove') {
        if (!routingCandidateNum(body.index) || body.index < 0) return res.status(400).json({ error: 'invalid_request', message: 'index is required.' });
        params.index = body.index;
      }
      if (action === 'move') {
        if (!routingCandidateNum(body.from) || !routingCandidateNum(body.to) || body.from < 0 || body.to < 0) return res.status(400).json({ error: 'invalid_request', message: 'from and to are required.' });
        params.from = body.from;
        params.to = body.to;
      }
      try {
        await runRoutingCandidateMutation(action, params as Parameters<typeof runRoutingCandidateMutation>[1]);
        return res.json({ success: true });
      } catch (error) {
        return res.status(502).json({
          error: 'routing_candidate_outcome_unknown',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  const promptPolicyOperations = {
    set: 'config.prompt_policy.set',
    reset: 'config.prompt_policy.reset',
    rollback: 'config.prompt_policy.rollback',
  } as const;
  for (const action of ['set', 'reset', 'rollback'] as const) {
    app.post('/api/profiles/:profile/prompt-policies/' + action, mutation(promptPolicyOperations[action]), async (req, res) => {
      const profile = req.params.profile;
      const body = req.body ?? {};
      const validText = (value: unknown, max: number): value is string =>
        typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= max && !value.includes('\0');
      const validRevision = (value: unknown): value is number =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
      const allowed = action === 'rollback'
        ? ['to_revision', 'expected_revision', 'dry_run']
        : ['slot', 'task_class', 'reviewer_tier', 'content', 'expected_revision', 'dry_run'];
      if (!routingCandidateText(profile, 128) || !validRevision(body.expected_revision)) {
        return res.status(400).json({ error: 'invalid_request', message: 'Profile and expected_revision are required.' });
      }
      if (Object.keys(body).some(key => !allowed.includes(key)) || (body.dry_run !== undefined && typeof body.dry_run !== 'boolean')) {
        return res.status(400).json({ error: 'invalid_request', message: 'Invalid prompt-policy mutation.' });
      }
      const params: Parameters<typeof runPromptPolicyMutation>[1] = {
        profile,
        expected_revision: body.expected_revision,
        ...(body.dry_run === undefined ? {} : { dry_run: body.dry_run }),
      };
      if (action === 'rollback') {
        if (!validRevision(body.to_revision)) {
          return res.status(400).json({ error: 'invalid_request', message: 'to_revision is required.' });
        }
        params.to_revision = body.to_revision;
      } else {
        if (!['worker_guidance', 'reviewer_guidance'].includes(body.slot)) {
          return res.status(400).json({ error: 'invalid_request', message: 'Choose a valid prompt-policy slot.' });
        }
        params.slot = body.slot;
        if (body.task_class !== undefined) {
          if (!routingCandidateText(body.task_class, 64)) return res.status(400).json({ error: 'invalid_request', message: 'Invalid task_class.' });
          params.task_class = body.task_class;
        }
        if (body.reviewer_tier !== undefined) {
          if (!['strong', 'escalatory', 'standard', 'weak'].includes(body.reviewer_tier)) {
            return res.status(400).json({ error: 'invalid_request', message: 'Invalid reviewer_tier.' });
          }
          params.reviewer_tier = body.reviewer_tier;
        }
        if (body.slot === 'worker_guidance' && body.reviewer_tier !== undefined) {
          return res.status(400).json({ error: 'invalid_request', message: 'Worker guidance does not accept reviewer_tier.' });
        }
        if (action === 'set') {
          if (!validText(body.content, 4096)) {
            return res.status(400).json({ error: 'invalid_request', message: 'Content must be 1-4096 bytes.' });
          }
          params.content = body.content;
        }
      }
      try {
        return res.json(await runPromptPolicyMutation(action, params));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return res.status(message.includes('stale prompt policy revision') ? 409 : 502).json({
          error: 'prompt_policy_mutation_failed',
          message,
        });
      }
    });
  }

  app.use('/api/settings/nodes', requireOwner, nodeSetupRouter());
  // Updating the running service also requires the existing operator opt-in.
  app.use('/api/admin', (req, res, next) => {
    if (process.env.PARASAUR_ENABLE_ADMIN_UPDATE !== '1') {
      return res.status(404).json({
        error: 'Not Found',
        message: 'Admin update is disabled; set PARASAUR_ENABLE_ADMIN_UPDATE=1 on the server to enable it.'
      });
    }
    next();
  });
  app.use('/api', projectRoutes({ node, registry: registryService, listProfiles, addProfile, localNodeId: getCoordinatorIdentity(undefined, coordinatorPort).node_id }));
  // Issue #882 (CodeQL: js/missing-rate-limiting) -- these routes are
  // authenticated but called frequently by design (a renewal every
  // lease/3, ~5 min, per in-flight dispatch), so the limit is generous for
  // legitimate traffic and exists as defense-in-depth against a buggy or
  // compromised node hammering the endpoint, not to throttle normal use.
  app.use(
    '/api/claims',
    rateLimit({
      windowMs: 60_000,
      limit: 60,
      standardHeaders: true,
      legacyHeaders: false
    })
  );
  // These authenticated writes start processes (dispatch, git worktree, gh,
  // helper-model turns, the loop) or rewrite session files. Every caller is
  // one click or one agent tool call, so 30/min per client address never
  // throttles the UI. Registered per method, ahead of the handlers, so
  // sibling GETs stay unlimited.
  const processLimiter = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Too many requests that start work. Retry in a minute.' }
  });
  app.post([
    '/api/dispatch', '/api/git/suggest', '/api/git/pr', '/api/loop/start',
    '/api/manager-chat/sessions', '/api/manager-chat/sessions/fork', '/api/manager-chat/sessions/archive', '/api/manager-chat/sessions/restore',
    '/api/manager-chat/sessions/rewind', '/api/manager-chat/sessions/rewind/undo',
    '/api/manager-chat/issues/start', '/api/manager-chat/prs/start',
    '/api/workspaces/hooks/run'
  ], processLimiter);
  // Preview, skill-binding and session metadata edits (rename, backend or
  // model switch) only rewrite small settings or session-index files and
  // follow quick toggles in the chat UI, so they get a roomier bucket. A
  // session update starts no process; the next turn picks up the change.
  const settingsWriteLimiter = rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Too many setting changes. Retry in a minute.' }
  });
  app.post(['/api/manager-chat/preview/set', '/api/manager-chat/sessions/update', '/api/workspaces/hook-policy'], settingsWriteLimiter);
  app.put('/api/skills/bindings', settingsWriteLimiter);
  app.delete('/api/skills/bindings', settingsWriteLimiter);

  // Health check endpoint
  app.get('/health', (req, res) => {
    const readiness = getServerReadiness();
    const status = readiness.isReady ? 'healthy' : 'starting';
    const identity = getCoordinatorIdentity(undefined, coordinatorPort);

    res.json({
      status,
      node,
      node_id: identity.node_id,
      display_name: identity.display_name,
      advertised_url: identity.advertised_url,
      version: identity.version,
      build_revision: identity.build_revision,
      schema_digest: identity.schema_digest,
      timestamp: Date.now(),
      checks: { ...readiness.checks, nodeRole: { name: 'nodeRole', ready: true } }
    });
  });

  // API info endpoint
  app.get('/api/info', (req, res) => {
    const identity = getCoordinatorIdentity(undefined, coordinatorPort);
    res.json({
      name: 'Parasaur',
      version: SERVER_VERSION,
      description: 'Parasaur: parallel automated routing of agents. WebSocket server for managing sessions and providers',
      identity: {
        node_id: identity.node_id,
        display_name: identity.display_name,
        advertised_url: identity.advertised_url,
        version: identity.version,
        build_revision: identity.build_revision,
        schema_digest: identity.schema_digest
      },
      endpoints: {
        health: '/health',
        info: '/api/info',
        status: '/api/status',
        fleet: '/api/registry/fleet',
        pmPlans: '/api/pm/plans',
        quota: '/api/quota',
        doctor: '/api/doctor',
        report: '/api/report',
        work: '/api/work/:workId',
        sync: '/api/sync',
        ledgerSummary: '/api/ledger/summary',
        ledgerClearAttempts: '/api/ledger/clear-attempts',
        availability: '/api/availability',
        availabilityClear: '/api/availability/clear',
        hold: '/api/hold',
        holdSet: '/api/hold/set',
        holdClear: '/api/hold/clear',
        dispatch: '/api/dispatch',
        events: '/api/events',
        controllerActivity: '/api/controller-activity',
        profiles: '/api/profiles',
        projects: '/api/projects',
        config: '/api/config',
        configEffective: '/api/config/effective',
        loopStatus: '/api/loop/status',
        loopStart: '/api/loop/start',
        loopStop: '/api/loop/stop',
        websocket: '/ws',
        registryNodes: '/api/registry/nodes',
        registryNodeHealth: '/api/registry/nodes/:nodeId/health',
        registryNodeRotateSecret: '/api/registry/nodes/:nodeId/rotate-secret'
      },
      features: {
        webSocket: true,
        providerManagement: true,
        sessionManagement: true,
        rustBackendProxy: true,
        nodeRegistry: true
      }
    });
  });

  // Registry API endpoints
  app.get('/api/registry/nodes', (req, res) => {
    try {
      res.json(registryService.getNodesSummary());
    } catch (error) {
      res.status(500).json({
        error: 'Internal Server Error',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/registry/nodes', requireOwner, (req, res) => {
    try {
      const nodeId = (req.body as { node_id?: unknown } | undefined)?.node_id;
      // Ownership check (#951 review): creating a NEW node is how a worker
      // self-registers using the coordinator token; paired devices cannot
      // change the central node's trust registry.
      // UPDATING an existing node_id repoints where the central polls
      // (advertised_url) and how it authenticates (secret_ref), so it must
      // prove it knows the coordinator token, even for a locally trusted
      // owner request without an explicit credential.
      if (typeof nodeId === 'string' && registryService.getNode(nodeId)) {
        const authHeader = req.headers.authorization ?? '';
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
        if (!coordinatorTokenMatches(token)) {
          return res.status(403).json({
            error: 'Forbidden',
            message: 'Updating an existing node registration requires the coordinator token'
          });
        }
      }
      const { warnings, created } = registryService.registerNode(req.body);
      res.status(created ? 201 : 200).json({
        success: true,
        message: created ? 'Node registered successfully' : 'Node registration updated',
        warnings
      });
    } catch (error) {
      res.status(400).json({
        error: 'Bad Request',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.delete('/api/registry/nodes/:nodeId', requireOwner, (req, res) => {
    try {
      const revoked = registryService.revokeNode(req.params.nodeId);
      if (!revoked) {
        res.status(404).json({
          error: 'Not Found',
          message: `Node ${req.params.nodeId} not found`
        });
        return;
      }
      res.json({
        success: true,
        message: 'Node registration revoked successfully'
      });
    } catch (error) {
      res.status(500).json({
        error: 'Internal Server Error',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/registry/nodes/:nodeId/health', async (req, res) => {
    try {
      const profile = typeof req.query.profile === 'string' ? req.query.profile : undefined;
      const health = await timed(res, 'probe', () => registryService.checkNodeHealth(req.params.nodeId, profile));
      res.json(health);
    } catch (error) {
      res.status(404).json({
        error: 'Not Found',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/registry/nodes/:nodeId/doctor', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const profile = typeof req.query.profile === 'string' ? req.query.profile : '';
      res.json(await registryService.checkNodeDoctor(req.params.nodeId, profile));
    } catch (error) {
      res.status(error instanceof NodeDoctorError ? error.status : 502).json({
        error: 'Worker readiness unavailable', message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/registry/nodes/:nodeId/factory', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const profile = typeof req.query.profile === 'string' ? req.query.profile : '';
      res.json(await registryService.checkNodeFactory(req.params.nodeId, profile));
    } catch (error) {
      res.status(error instanceof NodeFactoryError ? error.status : 502).json({ error: 'Worker factory check failed', message: error instanceof NodeFactoryError ? error.message : 'Cannot read worker factory state.' });
    }
  });

  app.get('/api/auth-health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ rows: configDeps.authHealthMonitor?.rows() ?? [] });
  });

  // #1272: repairing a login is the one credential change a paired device may
  // start (owner decision, 2026-09-30). The node that owns the credential runs
  // it; only the starting principal, holding the returned key, can read the
  // code or submit a key.
  if (node.role === 'central' && configDeps.loginRepairBroker) {
    const broker = configDeps.loginRepairBroker;
    app.use(['/api/auth-health/repairs', '/api/backend-instances/authenticate'], rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));
    const principal = (res: express.Response): RepairPrincipal | null => {
      const value = res.locals.authPrincipal;
      if (value?.kind === 'owner') return { kind: 'owner' };
      if (value?.kind === 'device' && typeof value.id === 'string') return { kind: 'device', id: value.id };
      return null;
    };
    const repairRoute = (handler: (req: express.Request, res: express.Response, who: RepairPrincipal) => Promise<unknown>) =>
      async (req: express.Request, res: express.Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const who = principal(res);
        if (!who) return res.status(401).json({ error: 'unauthorized', message: 'Authenticate before repairing a login.' });
        try {
          return await handler(req, res, who);
        } catch (error) {
          const status = error instanceof LoginRepairError ? error.status : 500;
          return res.status(status).json({ error: 'login_repair_failed', message: error instanceof LoginRepairError ? error.message : 'The login repair failed.' });
        }
      };
    app.post('/api/backend-instances/authenticate', requireOwner, mutation('backend_instance.authenticate'), repairRoute(async (req, res, who) => {
      const body = req.body;
      const valid = (value: unknown): value is string => typeof value === 'string' && value.length > 0
        && value.length <= 128 && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
      if (!body || Object.keys(body).some(key => !['profile', 'instance'].includes(key)) || !valid(body.profile) || !valid(body.instance)) {
        return res.status(400).json({ error: 'invalid_instance', message: 'Choose a configured profile and account instance.' });
      }
      return res.status(201).json(await broker.startInstance(who, body.profile, body.instance));
    }));
    app.post('/api/auth-health/repairs', mutation('auth.repair.start'), repairRoute(async (req, res, who) => {
      const { node_id: nodeId, backend, provider } = req.body ?? {};
      if (req.body?.backend_instance != null) {
        return res.status(409).json({ error: 'instance_repair_required', message: 'Repair the named instance on its owning machine. Replace a saved subscription credential or sign in through its isolated state.' });
      }
      const text = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 64;
      if (!text(nodeId) || !text(backend) || !(provider === null || text(provider))) {
        return res.status(400).json({ error: 'invalid_login', message: 'Name the node, backend, and provider of the login.' });
      }
      const known = configDeps.authHealthMonitor?.rows().some((row) => row.node_id === nodeId && row.backend === backend && row.provider === provider && row.backend_instance == null);
      if (!known) return res.status(404).json({ error: 'unknown_login', message: 'Parasaur has not seen this login on that node.' });
      res.status(201).json(await broker.start(who, nodeId, { backend, provider }));
    }));
    app.get('/api/auth-health/repairs/:id', repairRoute(async (req, res, who) => {
      res.json(await broker.view(req.params.id, who, req.get('X-Login-Repair-Key')));
    }));
    app.post('/api/auth-health/repairs/:id/input', repairRoute(async (req, res, who) => {
      res.json(await broker.submit(req.params.id, who, req.get('X-Login-Repair-Key'), req.body?.text));
    }));
    app.delete('/api/auth-health/repairs/:id', repairRoute(async (req, res, who) => {
      await broker.cancel(req.params.id, who, req.get('X-Login-Repair-Key'));
      res.json({ cancelled: true });
    }));
  }

  // A worker runs repairs for its own logins; central is its only caller.
  if (node.role === 'worker' && configDeps.loginRepairs) {
    const repairs = configDeps.loginRepairs;
    app.post('/api/login-repair', requireOwner, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const body = req.body ?? {};
      const id = typeof body.id === 'string' ? body.id : '';
      try {
        if (body.action === 'start') {
          if (body.backend_instance != null) {
            return res.status(409).json({ message: 'Repair the named instance on this machine through its saved credential or isolated state.' });
          }
          if (typeof body.backend !== 'string' || !(body.provider === null || typeof body.provider === 'string')) {
            return res.status(400).json({ message: 'Name the backend and provider of the login.' });
          }
          const known = configDeps.authHealthProber?.latest()?.probes.some((probe) => probe.backend === body.backend && probe.provider === body.provider && probe.backend_instance == null);
          if (!known) return res.status(404).json({ message: 'This machine has not checked that login.' });
          return res.status(201).json(repairs.start({ backend: body.backend, provider: body.provider }));
        }
        if (body.action === 'status') {
          const view = repairs.view(id);
          return view ? res.json(view) : res.status(404).json({ message: 'This login repair is no longer available.' });
        }
        if (body.action === 'input') return res.json(await repairs.submit(id, body.text));
        if (body.action === 'cancel') { repairs.cancel(id); return res.json({ cancelled: true }); }
        return res.status(400).json({ message: 'Unknown login repair action.' });
      } catch (error) {
        return res.status(error instanceof LoginRepairError ? error.status : 500).json({ message: error instanceof LoginRepairError ? error.message : 'The login repair failed.' });
      }
    });
  }

  // A worker runs its own release updates on central's instruction (#1416).
  // `start` arms the update; the service itself waits for the last active
  // dispatch to finish before launching anything, so this endpoint can never
  // restart a worker mid-run. `status` mirrors the state file central polls.
  if (node.role === 'worker' && configDeps.workerUpdates) {
    const updates = configDeps.workerUpdates;
    app.post('/api/worker-update', requireOwner, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const body = req.body ?? {};
      try {
        if (body.action === 'start') {
          if (body.expected_commit !== undefined && (typeof body.expected_commit !== 'string' || !/^[0-9a-f]{40}$/.test(body.expected_commit))) {
            return res.status(400).json({ message: 'Expected a full release commit.' });
          }
          return res.json(await updates.start(body.expected_commit));
        }
        if (body.action === 'status') return res.json({ started: true, status: updates.status() });
        if (body.action === 'cancel') return res.json({ cancelled: updates.cancel() });
        return res.status(400).json({ message: 'Unknown worker update action.' });
      } catch (error) {
        if (error instanceof ReleaseChanged) return res.status(409).json({ message: error.message });
        return res.status(500).json({
          message: error instanceof Error ? error.message : 'The worker update failed.'
        });
      }
    });
  }

  app.get('/api/registry/fleet/snapshot', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json({
        nodes: registryService.getNodesSummary(),
        observations: registryService.getCachedObservations(),
        leases: centralClaims().getLeases()
      });
    } catch (error) {
      res.status(500).json({ error: 'Failed to read fleet', message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/registry/fleet', async (req, res) => {
    try {
      const profile = typeof req.query.profile === 'string' ? req.query.profile : undefined;
      res.json(await timed(res, 'probe', () => registryService.getNodeObservations(profile)));
    } catch (error) {
      res.status(500).json({
        error: 'Internal Server Error',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/registry/nodes/:nodeId/rotate-secret', requireOwner, (req, res) => {
    try {
      const { secret_ref } = req.body;
      registryService.rotateSecret(req.params.nodeId, secret_ref);
      res.json({
        success: true,
        message: 'Secret rotated successfully'
      });
    } catch (error) {
      res.status(400).json({
        error: 'Bad Request',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Issue #1416: coordinator-driven worker updates. Central asks a worker
  // to pull the same release artifacts it installs itself; the worker
  // decides when it is safe (a mid-dispatch worker finishes first).
  app.post('/api/registry/nodes/:nodeId/update', requireOwner, async (req, res) => {
    if (!configDeps.workerUpdateBroker) {
      return res.status(503).json({ error: 'Worker updates unavailable', message: 'This server does not run the fleet update broker.' });
    }
    try {
      const result = await configDeps.workerUpdateBroker.start(req.params.nodeId);
      return res.status(result.started ? 202 : 409).json(result.status);
    } catch (error) {
      if (error instanceof WorkerUpdateError) {
        return res.status(error.status).json({ error: 'Worker update failed', message: error.message });
      }
      return res.status(500).json({ error: 'Worker update failed', message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/registry/nodes/:nodeId/update', requireOwner, async (req, res) => {
    if (!configDeps.workerUpdateBroker) {
      return res.status(503).json({ error: 'Worker updates unavailable', message: 'This server does not run the fleet update broker.' });
    }
    try {
      const status: WorkerUpdateStatus = await configDeps.workerUpdateBroker.status(req.params.nodeId);
      return res.json(status);
    } catch (error) {
      if (error instanceof WorkerUpdateError) {
        return res.status(error.status).json({ error: 'Worker update status failed', message: error.message });
      }
      return res.status(500).json({ error: 'Worker update status failed', message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/registry/fleet/update-all', requireOwner, async (_req, res) => {
    if (!configDeps.workerUpdateBroker) {
      return res.status(503).json({ error: 'Worker updates unavailable', message: 'This server does not run the fleet update broker.' });
    }
    try {
      const results: FleetUpdateResult[] = await configDeps.workerUpdateBroker.updateAll();
      return res.json({ results });
    } catch (error) {
      return res.status(500).json({ error: 'Fleet update failed', message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/registry/nodes/:nodeId/auto-update', requireOwner, (req, res) => {
    try {
      const enabled = req.body?.enabled === true;
      registryService.setAutoUpdate(req.params.nodeId, enabled);
      const node = registryService.getNodesSummary().find((summary) => summary.node_id === req.params.nodeId);
      res.json({ node_id: req.params.nodeId, auto_update: enabled, update: node?.update ?? null });
    } catch (error) {
      res.status(400).json({
        error: 'Bad Request',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.use('/api/claims', claimsRouter({
    claims: centralClaims,
    localNodeId: getCoordinatorIdentity(undefined, coordinatorPort).node_id,
    profiles: listProfiles,
    node: id => registryService.getNode(id)
  }));
  if (node.role === 'central' && (configDeps.nativeDispatchBroker || configDeps.nativeDispatchRoot)) {
    const identity=getCoordinatorIdentity(undefined,coordinatorPort);
    const root=configDeps.nativeDispatchRoot!;
    const centralUrl=node.central_url??identity.advertised_url;
    const transport=root?new NativeWorkerHttpTransport({contextRoot:root,worker:id=>registryService.getNode(id)}):undefined;
    const held=(profile:string)=>broker.heldWork(profile);
    const broker:NativeDispatchBroker=configDeps.nativeDispatchBroker??new NativeDispatchBroker({root,centralUrl,coordinatorNodeId:identity.node_id,
      claims:centralClaims(),transport:transport!,
      authorizeStart:nativeDispatchAuthority(root,centralUrl,undefined,(binding,signal)=>transport!.catalog(binding,signal),held),
      authorizeContinuation:nativeContinuationAuthority(root,centralUrl,undefined,(binding,signal)=>transport!.catalog(binding,signal),held),
      recordCanonicalResult:runReceiveNativeResult});
    app.locals.nativeDispatchBroker=broker;
    const producer=root && transport?new NativeDispatchProducer({root,centralUrl,coordinatorId:identity.node_id,broker,claims:centralClaims(),
      workers:()=>registryService.getNodes(),profiles:listProfiles,transport}):undefined;
    app.use('/api/native-dispatch', nativeGrantRouter({broker,producer,worker:id=>registryService.getNode(id)}));
  }

  // Pull-data REST endpoints (TICKET-productization): these are on-demand
  // fetches -- report parameters, one work item's timeline -- that don't
  // fit the WS welcome message's connect-once push shape. Live/push data
  // (sessions, provider status) stays on the WebSocket; this is
  // additive, it does not replace or narrow the existing WS contract.
  //
  // `/api/status` returns an aggregated fleet snapshot (cached worker
  // observations), so it must be auth-gated even though loopback callers may
  // still access it without credentials via authMiddleware's local exemption.
  app.get('/api/status', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const light = req.query.light === '1';
    try {
      const status = await timed(res, 'gah', () => runStatus(profile, undefined, light));
      // Workers are never waited on here: an offline one would cost a probe
      // timeout on every dashboard load. The observations are fleet-wide and
      // refresh in the background.
      const nodes = node.role === 'worker' || light ? [] : registryService.getObservationsWithoutWaiting();
      const identity = getCoordinatorIdentity(undefined, coordinatorPort);
      const enriched = {
        ...status,
        running_workers: runningWorkers(status, nodes, identity.node_id),
        dispatch_backend_instances: true,
        dispatch_execution_options: true,
        // The Windows worker runs in WSL. Native Windows has no equivalent
        // process-group completion observation for an already-exited parent.
        dispatch_execution_results: process.platform !== 'win32',
        node: {
          ...node,
          central_claim_observation: node.central_url && status.node?.central_url === node.central_url
            ? status.node.central_claim_observation : undefined
        },
        node_id: identity.node_id,
        display_name: identity.display_name,
        advertised_url: identity.advertised_url,
        version: identity.version,
        build_revision: identity.build_revision,
        schema_digest: identity.schema_digest,
        resource_pressure: getLocalResourcePressure(),
        event_cursor: status.recent_ledger?.most_recent_dispatch_timestamp ?? status.generated_at,
        auth_health: configDeps.authHealthProber?.latest() ?? null,
        nodes
      };
      res.json(enriched);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load gah status',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Conversation identities select a catalog checkout; quota APIs need its
  // configured profile name. Never infer a profile from an unregistered alias.
  async function resolveQuotaProfile(profile: string): Promise<string | undefined> {
    if (!profile.startsWith('gah-node:')) return profile;
    try {
      return (await resolveChatProject(profile, { localNodeId: getCoordinatorIdentity().node_id, listProfiles }))?.name;
    } catch { return undefined; }
  }

  app.get('/api/quota', async (req, res) => {
    const selectedProfile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const since = typeof req.query.since === 'string' ? req.query.since : '7d';
    try {
      const profile = await resolveQuotaProfile(selectedProfile);
      if (profile === undefined) return res.status(404).json({ error: 'quota_project_not_found' });
      const quota = await runQuota({ profile, since });
      res.json(quota);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load gah quota snapshot',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/registry/quota', async (req, res) => {
    if (node.role !== 'central') return res.status(403).json({ error: 'central_only' });
    const selectedProfile = req.query.profile ?? defaultProfile();
    const since = req.query.since ?? '7d';
    if (typeof selectedProfile !== 'string' || (!selectedProfile.startsWith('gah-node:') && !/^[a-zA-Z0-9_.-]{1,128}$/.test(selectedProfile))
      || typeof since !== 'string' || !/^[1-9][0-9]{0,3}[mhdw]$/.test(since)) {
      return res.status(400).json({ error: 'invalid_quota_query' });
    }
    res.setHeader('Cache-Control', 'no-store');
    try {
      const profile = await resolveQuotaProfile(selectedProfile);
      if (profile === undefined) return res.status(404).json({ error: 'quota_project_not_found' });
      if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(profile)) return res.status(400).json({ error: 'invalid_quota_query' });
      res.json(await registryService.getNodeQuotas(profile, since));
    }
    catch { res.status(502).json({ error: 'node_quota_unavailable' }); }
  });

  // Issue #519: HTTP adapters for the four JSON-ready read operations from
  // the read-API audit. Fixed argv; the CLI owns parsing and validation.
  const QUERY_TEXT_LIMITS: Record<string, number> = {
    profile: 128,
    since: 64,
    until: 64,
    project: 128,
    ticket: 512,
    execution_type: 64,
    backend_instance: 128,
    provider: 128,
    model: 512,
    account: 128,
    work_id: 512,
    credential_label: 128,
    operation_kind: 64,
  };
  const readQueryText = (query: express.Request['query'], key: string): string | undefined => {
    const raw = query[key];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string') return undefined;
    const limit = QUERY_TEXT_LIMITS[key];
    if (!limit || raw.length > limit || raw.trim() !== raw || /[\x00-\x1f\x7f]/.test(raw)) return undefined;
    return raw;
  };

  // Each export runs ps and gzips the timeline. A tester asks for one when
  // something misbehaves, so 10/min never throttles a human.
  app.get('/api/diagnostics/export', rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false }), requireOwner, async (_req, res) => {
    try {
      const bundle = await buildDiagnosticsBundleFn(node.role);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Content-Disposition', `attachment; filename="parasaur-diagnostics-${stamp}.json.gz"`);
      return res.send(bundle);
    } catch (error) {
      console.error('[diagnostics] export failed:', error);
      return res.status(500).json({ error: 'diagnostics_export_failed', message: 'Could not build the diagnostics bundle.' });
    }
  });

  app.get('/api/telemetry/aggregate', async (req, res) => {
    const rawDimensions = req.query.dimensions;
    const dimensions = typeof rawDimensions === 'string' && rawDimensions.trim() !== ''
      ? rawDimensions.split(',').map(d => d.trim()).filter(d => d !== '')
      : [];
    if (dimensions.length === 0) {
      return res.status(400).json({ error: 'dimensions_required', message: 'Provide at least one aggregation dimension.' });
    }
    try {
      const report = await runTelemetryAggregate({
        dimensions,
        since: readQueryText(req.query, 'since'),
        until: readQueryText(req.query, 'until'),
        profile: readQueryText(req.query, 'profile'),
        project: readQueryText(req.query, 'project'),
        ticket: readQueryText(req.query, 'ticket'),
        executionType: readQueryText(req.query, 'execution_type'),
        backendInstance: readQueryText(req.query, 'backend_instance'),
        provider: readQueryText(req.query, 'provider'),
        model: readQueryText(req.query, 'model'),
        account: readQueryText(req.query, 'account'),
      });
      return res.json(report);
    } catch (error) {
      return res.status(502).json({
        error: 'telemetry_aggregate_unavailable',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/claims', async (req, res) => {
    const profile = readQueryText(req.query, 'profile');
    try {
      const claims = await runClaimsList(profile);
      return res.json(claims);
    } catch (error) {
      return res.status(502).json({
        error: 'claims_unavailable',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/quota/list', async (_req, res) => {
    try {
      const records = await runQuotaList();
      return res.json(records);
    } catch (error) {
      return res.status(502).json({
        error: 'quota_list_unavailable',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/external-approval/inspect', async (req, res) => {
    const profile = readQueryText(req.query, 'profile');
    const workId = readQueryText(req.query, 'work_id');
    const credentialLabel = readQueryText(req.query, 'credential_label');
    const operationKind = readQueryText(req.query, 'operation_kind');
    if (!profile || !workId || !credentialLabel || !operationKind) {
      return res.status(400).json({ error: 'scope_required', message: 'Provide profile, work_id, credential_label, and operation_kind.' });
    }
    try {
      const scope = await runExternalApprovalInspect({ profile, workId, credentialLabel, operationKind });
      return res.json(scope);
    } catch (error) {
      return res.status(502).json({
        error: 'external_approval_unavailable',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Actual usage observed by GAH itself, aggregated from the manager-chat
  // session logs (#940): the dispatch ledger and account-level quota checks
  // don't cover manager-chat turns, so subscription-burn visibility comes
  // from here.
  app.get('/api/usage/rollup', (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const rawDays = Number.parseInt(typeof req.query.days === 'string' ? req.query.days : '', 10);
    const days = Number.isFinite(rawDays) ? Math.min(Math.max(rawDays, 1), 90) : 7;
    try {
      res.json(usageRollup(profile, days));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to roll up manager-chat usage',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/usage/report', async (req, res) => {
    const profile = req.query.profile;
    const days = req.query.days === undefined ? 7 : Number(req.query.days);
    if ((profile !== undefined && (typeof profile !== 'string' || !profile.trim() || profile.length > 256))
      || !Number.isInteger(days) || days < 1 || days > 90) {
      res.status(400).json({ error: 'Usage requires a profile name and an integer day window from 1 to 90' });
      return;
    }
    res.json(await recordedUsageReport({ profile: profile as string | undefined, days }, configDeps.usageReport));
  });

  app.get('/api/doctor', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      res.json(await configEffectiveDeps.runDoctor(profile));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to run gah doctor',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/report', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : undefined;
    const since = typeof req.query.since === 'string' ? req.query.since : undefined;
    const groupBy = req.query.groupBy;
    if (groupBy !== undefined && !isReportGroupBy(groupBy)) {
      res.status(400).json({ error: 'Invalid groupBy', message: `groupBy must be one of: ${REPORT_GROUP_BY_VALUES.join(', ')}` });
      return;
    }
    try {
      const report = await runReport({ profile, since, groupBy });
      res.json(report);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load gah report',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Per role and model, what the ledger says: delivered rate with its
  // confidence, validation, first-review acceptance, tokens per delivered PR.
  // Published API prices per model, checked daily, so token counts can be read as dollars.
  app.get('/api/model-prices', (_req, res) => {
    res.json(readPriceBook());
  });
  app.post('/api/model-prices/refresh', requireOwner, async (_req, res) => {
    try {
      res.json(await refreshModelPrices({ extract: helperPriceExtractor(defaultProfile()) }));
    } catch (error) {
      res.status(502).json({ error: 'Failed to check model prices', message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/report/roles', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : undefined;
    const since = typeof req.query.since === 'string' ? req.query.since : '7d';
    try {
      // Only ledger_path is used; roleMetrics applies `since` itself. `gah report`
      // accepts only Nd/Nh, so ask for the cheapest valid window.
      const report = await runReport({ profile, since: '1d' });
      res.json(roleMetrics(readLedger(report.ledger_path), { since, profile: profile ?? null, prices: readPriceBook().prices }));
    } catch (error) {
      res.status(502).json({ error: 'Failed to compute role metrics', message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/report/series', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : undefined;
    const since = typeof req.query.since === 'string' ? req.query.since : undefined;
    const bucket = typeof req.query.bucket === 'string' ? req.query.bucket : undefined;
    try {
      const series: ReportSeriesData = await runReportSeries({ profile, since, bucket });
      res.json(series);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load gah report series',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/work/:workId', async (req, res) => {
    const profile = req.query.profile;
    if (profile !== undefined && (typeof profile !== 'string' || !profile || profile.length > 128 || profile.trim() !== profile || /[\x00-\x1f\x7f]/.test(profile))) {
      return res.status(400).json({ error: 'invalid_profile', message: 'Profile must be one non-empty project name.' });
    }
    try {
      const entries = await runLedgerWork(req.params.workId);
      res.json(typeof profile === 'string' ? entries.filter(entry => entry.profile === profile) : entries);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load work item history',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/sync', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      res.json(await runSync({ profile }));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load gah sync',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/ledger/summary', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : undefined;
    const since = typeof req.query.since === 'string' ? req.query.since : undefined;
    const groupBy = req.query.groupBy;
    if (groupBy !== undefined && !isReportGroupBy(groupBy)) {
      res.status(400).json({ error: 'Invalid groupBy', message: `groupBy must be one of: ${REPORT_GROUP_BY_VALUES.join(', ')}` });
      return;
    }
    try {
      res.json(await runLedgerSummary({ profile, since, groupBy }));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load gah ledger summary',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/ledger/clear-attempts', mutation('ledger.clear_attempts'), async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const workId = typeof req.body?.workId === 'string' ? req.body.workId : undefined;
    const dryRun = req.body?.dryRun === true;
    if (!workId) {
      res.status(400).json({ error: 'workId is required' });
      return;
    }
    try {
      await runLedgerClearAttempts({ profile, workId, dryRun });
      res.json({ ok: true });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to clear ledger attempts',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/availability', async (_req, res) => {
    try {
      res.json(await runAvailability());
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load gah availability',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/availability/clear', mutation('availability.clear'), async (req, res) => {
    const backend = typeof req.body?.backend === 'string' ? req.body.backend : undefined;
    const backendInstance = typeof req.body?.backendInstance === 'string' ? req.body.backendInstance : undefined;
    const model = typeof req.body?.model === 'string' ? req.body.model : undefined;
    const quotaPool = typeof req.body?.quotaPool === 'string' ? req.body.quotaPool : undefined;
    if (!backend) {
      res.status(400).json({ error: 'backend is required' });
      return;
    }
    try {
      await runAvailabilityClear({ backend, backendInstance, model, quotaPool });
      res.json({ ok: true });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to clear gah availability',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Manager review-hold state has no standalone `gah hold list` -- it's
  // surfaced as StatusSnapshot.review_held_work_ids, so this reads status
  // rather than a dedicated CLI subcommand.
  app.get('/api/hold', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      const status = await runStatus(profile, undefined, true);
      res.json({ profile, workIds: status.review_held_work_ids ?? [] });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load gah hold state',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/hold/set', mutation('hold.set'), async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const workId = typeof req.body?.workId === 'string' ? req.body.workId : undefined;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    if (!workId) {
      res.status(400).json({ error: 'workId is required' });
      return;
    }
    try {
      await runHoldSet({ profile, workId, reason });
      res.json({ ok: true });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to set gah hold',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/hold/clear', mutation('hold.clear'), async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const workId = typeof req.body?.workId === 'string' ? req.body.workId : undefined;
    if (!workId) {
      res.status(400).json({ error: 'workId is required' });
      return;
    }
    try {
      await runHoldClear({ profile, workId });
      res.json({ ok: true });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to clear gah hold',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/dispatch/cancel', requireOwner, mutation('dispatch.cancel'), async (req,res) => {
    const target = cancellationTarget(req.body);
    if (!target) return res.status(400).json({message:'Provide a work ID. A node-specific request also needs the profile and run ID.'});
    const localId = getCoordinatorIdentity(undefined, coordinatorPort).node_id;
    try {
      const receipt = await cancelFactoryDispatch(target, {
        localId, central:node.role === 'central', local:runCancelDispatch, registered:id=>registryService.getNode(id),
        list: async profile => {
          const names = profile ? [profile] : (await listProfiles()).map(p=>p.name);
          const observations = registryService.getObservationsWithoutWaiting();
          return (await Promise.all(names.map(async name =>
            runningWorkers(await runStatus(name,undefined,true), observations, localId)))).flat();
        },
      });
      return res.status(202).json(receipt);
    } catch (error) { return res.status(409).json({message:error instanceof Error ? error.message : 'Cancellation could not be confirmed.'}); }
  });

  // Submits a dispatch as a fleet Session. Callers may opt into a single
  // push-driven wait for its terminal event; the default remains immediate.
  app.post('/api/dispatch', async (req, res) => {
    const body = req.body ?? {};
    const profile = typeof body.profile === 'string' ? body.profile : undefined;
    const providerKind = typeof body.providerKind === 'string' ? body.providerKind : undefined;
    const instanceId = typeof body.instanceId === 'string' ? body.instanceId : undefined;
    const repo = typeof body.repo === 'string' ? body.repo : undefined;
    const mode = typeof body.mode === 'string' ? body.mode : undefined;
    if (!profile || !providerKind || !instanceId || !repo || !mode) {
      res.status(400).json({ error: 'profile, providerKind, instanceId, repo, and mode are required' });
      return;
    }
    const gitlab = parseGitLabDispatchContext(body.gitlab);
    if (gitlab === 'invalid') {
      res.status(400).json({ error: 'gitlab must be a valid context: project, kind (issue|merge_request), iid, webUrl' });
      return;
    }
    const executionOptions = parseDispatchExecutionOptions(body);
    if (executionOptions === 'invalid') {
      res.status(400).json({ error: 'Execution options require booleans and retries must be an unsigned 32-bit integer' });
      return;
    }
    const options: SessionOptions & { requestId?: string; nodeId?: string; coordinatorNodeId?: string } = {
      profile,
      providerKind: providerKind as SessionOptions['providerKind'],
      instanceId: instanceId as SessionOptions['instanceId'],
      repo,
      mode,
      branch: typeof body.branch === 'string' ? body.branch : undefined,
      target: typeof body.target === 'string' ? body.target : undefined,
      mr: typeof body.mr === 'string' ? body.mr : undefined,
      backend: typeof body.backend === 'string' ? body.backend : undefined,
      backendInstance: body.backendInstance,
      model: typeof body.model === 'string' ? body.model : undefined,
      budget: typeof body.budget === 'number' ? body.budget : undefined,
      ...executionOptions,
      reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined,
      gitlab: gitlab ?? undefined,
      requestId: typeof body.requestId === 'string' ? body.requestId : undefined,
      nodeId: typeof body.nodeId === 'string' ? body.nodeId : undefined,
      coordinatorNodeId: typeof body.coordinatorNodeId === 'string' ? body.coordinatorNodeId : undefined
    };
    try {
      // A managed issue belongs to a manager: no implementation job starts on it from here.
      await assertIssueNotManaged({ profile, mode, target: options.target });
      const fleetDispatch = getFleetDispatch();
      const session = await fleetDispatch.startSession(options);
      if (body.waitForCompletion === true) {
        const requestedSeconds = typeof body.waitTimeoutSeconds === 'number'
          ? body.waitTimeoutSeconds
          : 3_600;
        const timeoutMs = Math.max(1, Math.min(7_200, requestedSeconds)) * 1_000;
        const terminal = await fleetDispatch.waitForSession(session.id, timeoutMs);
        res.status(terminal.timedOut ? 202 : 200).json(terminal);
        return;
      }
      res.status(202).json({ session });
    } catch (error) {
      if (error instanceof GAHError && error.code === ISSUE_MANAGED_ERROR_CODE) {
        res.status(409).json({ error: 'Issue is managed', code: error.code, message: error.message });
        return;
      }
      res.status(502).json({
        error: 'Failed to start dispatch session',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Config-driven profile discovery: lets the frontend list/switch between
  // real configured repos instead of a blind free-text profile field. See
  // apps/web SettingsPage.
  app.get('/api/profiles', async (req, res) => {
    try {
      const profiles = await listProfiles();
      chooseDefaultProfile(profiles);
      res.json(profiles);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load gah profiles',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // ── Skill bank (issue #963/#964) ───────────────────────────────────────

  app.get('/api/skills', (_req, res) => {
    try {
      res.json({ skills: listSkillSummaries() });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load skills',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/skills/bindings', (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : '';
    const backend = typeof req.query.backend === 'string' ? req.query.backend : '';
    const instance = typeof req.query.instance === 'string' ? req.query.instance : undefined;
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    if (!profile || !backend) {
      res.status(400).json({ error: 'Invalid skill binding', message: 'profile and backend are required' });
      return;
    }
    try {
      res.json(skillBindingSummary(profile, backend, {
        instance,
        sessionId,
        observedSkills: observedSkills(profile, backend, sessionId)
      }));
    } catch (error) {
      res.status(400).json({
        error: 'Failed to resolve skill bindings',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/skills/resolve', (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : '';
    const backend = typeof req.query.backend === 'string' ? req.query.backend : '';
    const instance = typeof req.query.instance === 'string' ? req.query.instance : undefined;
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    // This endpoint serves dispatched worker jobs, so an absent role means
    // worker: manager-only skills (e.g. the seeded gah-manager skill) are
    // never delivered to a job prompt (#1730).
    const role = req.query.role === undefined ? 'worker' : parseSkillResolutionRole(req.query.role);
    if (!profile || !backend) {
      res.status(400).json({ error: 'Invalid skill resolution', message: 'profile and backend are required' });
      return;
    }
    if (!role) {
      res.status(400).json({ error: 'Invalid skill resolution', message: "role must be 'manager' or 'worker'" });
      return;
    }
    try {
      res.json(resolveSkillBindings(profile, backend, { instance, sessionId, role }));
    } catch (error) {
      res.status(400).json({
        error: 'Failed to resolve skills',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.put('/api/skills/bindings', (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : '';
    const backend = typeof req.body?.backend === 'string' ? req.body.backend : '';
    const instance = typeof req.body?.instance === 'string' ? req.body.instance : undefined;
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    if (!profile || !backend) {
      res.status(400).json({ error: 'Invalid skill binding', message: 'profile and backend are required' });
      return;
    }
    try {
      const bindings = parseSkillSelections(req.body.bindings ?? req.body.skillIds);
      setSkillBindings(profile, backend, bindings, { instance, sessionId });
      res.json(skillBindingSummary(profile, backend, { instance, sessionId }));
    } catch (error) {
      res.status(400).json({
        error: 'Failed to update skill bindings',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.delete('/api/skills/bindings', (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : '';
    const backend = typeof req.query.backend === 'string' ? req.query.backend : '';
    const instance = typeof req.query.instance === 'string' ? req.query.instance : undefined;
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    if (!profile || !backend) {
      res.status(400).json({ error: 'Invalid skill binding', message: 'profile and backend are required' });
      return;
    }
    clearSkillBindings(profile, backend, { instance, sessionId });
    res.json(skillBindingSummary(profile, backend, { instance, sessionId }));
  });

  app.get('/api/skills/:id', (req, res) => {
    try {
      const skill = getSkill(req.params.id, typeof req.query.version === 'string' ? req.query.version : undefined);
      if (!skill) {
        res.status(404).json({ error: `Skill '${req.params.id}' not found` });
        return;
      }
      res.json(skill);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load skill',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/skills', requireOwner, (req, res) => {
    const body = req.body as {
      id?: unknown;
      version?: unknown;
      displayName?: unknown;
      description?: unknown;
      content?: unknown;
      backends?: unknown;
      audience?: unknown;
      source?: unknown;
    };
    if (
      typeof body.id !== 'string'
      || !body.id.trim()
      || typeof body.version !== 'string'
      || !body.version.trim()
      || typeof body.content !== 'string'
      || !body.content.trim()
    ) {
      res.status(400).json({ error: 'Invalid skill', message: 'id, version, and non-empty content are required' });
      return;
    }
    const existing = getSkill(body.id, body.version);
    // #1730: an omitted audience keeps the stored value on update (a
    // title-only edit must not widen a manager-only skill to workers);
    // 'both' is the default only for a new record. The built-in manager id
    // stays manager-only regardless of what is posted.
    let audience: SkillAudience;
    if (body.id === MANAGER_SKILL_ID) {
      audience = 'manager';
    } else if (body.audience !== undefined) {
      const parsed = parseSkillAudience(body.audience);
      if (!parsed) {
        res.status(400).json({ error: 'Invalid skill', message: "audience must be 'manager', 'worker', or 'both'" });
        return;
      }
      audience = parsed;
    } else {
      audience = existing?.audience ?? 'both';
    }
    try {
      const now = Date.now();
      const skill = putSkill({
        id: body.id,
        version: body.version,
        displayName: typeof body.displayName === 'string' ? body.displayName : body.id,
        description: typeof body.description === 'string' ? body.description : '',
        content: body.content,
        backends: Array.isArray(body.backends) ? body.backends.filter((b): b is string => typeof b === 'string') : [],
        audience,
        source: typeof body.source === 'string' ? body.source : 'api',
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      });
      res.status(existing ? 200 : 201).json(skill);
    } catch (error) {
      res.status(400).json({
        error: 'Failed to store skill',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.delete('/api/skills/:id', requireOwner, (req, res) => {
    try {
      const removed = deleteSkill(req.params.id);
      res.json({ removed: removed.length });
    } catch (error) {
      // Deletion refused because the skill is bound (AC7).
      res.status(409).json({
        error: 'Failed to delete skill',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Profile CRUD operations for Issue #148
  const validCommandLists = (body: unknown): boolean => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    return ['validation_commands', 'auto_fix_commands'].every(field => {
      const commands = (body as Record<string, unknown>)[field];
      return commands === undefined || (Array.isArray(commands) && commands.length <= 128
        && commands.every(command => typeof command === 'string' && command.trim().length > 0
          && command.length <= 16_384 && !command.includes('\0')));
    });
  };
  app.get('/api/profiles/:name/checks', requireOwner, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.params.name.trim() || req.params.name.length > 128 || /[\x00-\x1f\x7f]/.test(req.params.name)) {
      return res.status(400).json({ error: 'invalid_profile', message: 'Choose a configured profile.' });
    }
    try { return res.json(await (configDeps.runProfileChecks ?? runProfileChecks)(req.params.name)); }
    catch { return res.status(502).json({ error: 'profile_checks_unavailable', message: 'Cannot load workspace checks. Check the profile and update Parasaur on this node.' }); }
  });
  app.post('/api/profiles', requireOwner, async (req, res) => {
    if (req.body?.validation_required !== undefined && typeof req.body.validation_required !== 'boolean') {
      return res.status(400).json({ error: 'invalid_validation_required', message: 'validation_required must be true or false.' });
    }
    if (!validCommandLists(req.body)) return res.status(400).json({ error: 'invalid_commands', message: 'Commands must be lists of up to 128 nonempty strings, each at most 16384 characters without NUL.' });
    // Issue #635 AC3: a missing required field must fail closed with 4xx
    // before ever reaching the CLI, not surface as an opaque 502 once
    // `gah profile add` itself rejects it.
    const REQUIRED_PROFILE_FIELDS: (keyof ProfileAddOptions)[] = [
      'name',
      'display_name',
      'repo_id',
      'provider',
      'repo',
      'local_path',
      'artifact_root',
    ];
    const missing = REQUIRED_PROFILE_FIELDS.filter(
      (field) => typeof req.body?.[field] !== 'string' || req.body[field].trim() === ''
    );
    if (missing.length > 0) {
      res.status(400).json({
        error: 'Invalid profile',
        message: `Missing required field(s): ${missing.join(', ')}`
      });
      return;
    }
    try {
      const options: ProfileAddOptions = {
        ...req.body,
        // Ensure required fields are present
        name: req.body.name,
        display_name: req.body.display_name,
        repo_id: req.body.repo_id,
        provider: req.body.provider,
        repo: req.body.repo,
        local_path: req.body.local_path,
        artifact_root: req.body.artifact_root,
      };
      await runProfileAdd(options);
      res.status(201).json({ success: true, message: `Profile '${req.body.name}' added` });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to add profile',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.patch('/api/profiles/:name', requireOwner, async (req, res) => {
    if (req.body?.validation_required !== undefined && typeof req.body.validation_required !== 'boolean') {
      return res.status(400).json({ error: 'invalid_validation_required', message: 'validation_required must be true or false.' });
    }
    if (!validCommandLists(req.body)) return res.status(400).json({ error: 'invalid_commands', message: 'Commands must be lists of up to 128 nonempty strings, each at most 16384 characters without NUL.' });
    try {
      const options: ProfileSetOptions = {
        name: req.params.name,
        ...req.body,
      };
      await runProfileSet(options);
      res.json({ success: true, message: `Profile '${req.params.name}' updated` });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to update profile',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.delete('/api/profiles/:name', requireOwner, async (req, res) => {
    try {
      const options: ProfileRemoveOptions = {
        name: req.params.name,
        force: req.query.force === 'true',
      };
      await runProfileRemove(options);
      res.json({ success: true, message: `Profile '${req.params.name}' removed` });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to remove profile',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Global config defaults (current_manager, etc.) -- Issue #194. Read-only
  // GET plus a PATCH/POST that shells out to `gah config set` so the TOML
  // config stays the single source of truth and the running loop picks the
  // change up on its next iteration without a restart.
  app.get('/api/config', async (_req, res) => {
    try {
      const config = await runConfigShow();
      const failure = notificationChannelFailure();
      res.json({ ...config, notifications: config.notifications && { ...config.notifications, last_error: failure?.reason ?? null } });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to read global config',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/config', requireOwner, async (req, res) => {
    try {
      // Node-capacity values go straight into argv; a non-integer would
      // surface as a CLI failure (502) instead of the caller's mistake.
      for (const field of ['worker_memory_mib', 'memory_floor_mib', 'worker_cpu_cores', 'cpu_ceiling_percent'] as const) {
        const value = req.body?.[field];
        if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value))) {
          return res.status(400).json({ error: 'invalid_request', message: `${field} must be an integer.` });
        }
      }
      const options: ConfigSetOptions = {
        current_manager: req.body.current_manager,
        worker_memory_mib: req.body.worker_memory_mib,
        memory_floor_mib: req.body.memory_floor_mib,
        worker_cpu_cores: req.body.worker_cpu_cores,
        cpu_ceiling_percent: req.body.cpu_ceiling_percent,
        notification_channel: req.body.notification_channel,
        telegram_chat_id: req.body.telegram_chat_id,
        notifications_enabled: typeof req.body.notifications_enabled === 'boolean' ? req.body.notifications_enabled : undefined,
        clear: req.body.clear,
      };
      await runConfigSet(options);
      res.json({ success: true, message: 'Global config updated' });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to update global config',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Issue #1454: the notification module switch, credential and test message.
  app.use('/api/settings/notifications', requireOwner, notificationSettingsRouter({
    ...configDeps.notificationSettings,
    record: (event) => {
      if (configDeps.activityFeed?.record(event, false)) sessionStore.broadcast({ type: 'activity.event', event });
    }
  }));

  app.get('/api/config/effective', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      const config = await configEffectiveDeps.runConfigShowProfile(profile);
      res.json(toSettingsConfigProfileSummary(config));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load effective config',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Manager Chat backend selection: a default backend plus optional
  // per-profile overrides. Deliberately separate from `current_manager`
  // above -- that field selects the backend for autonomous wakes, while this
  // setting selects the backend for ordinary interactive chat turns.
  app.get('/api/manager-chat/settings', (_req, res) => {
    // The policy audit names devices; it stays in the owner's state file.
    const { policyAudit: _audit, quotaRoutes: _routes, modelOverrides: _models, reasoningEffortOverrides: _efforts, ...settings } = readManagerChatSettings();
    res.json({ ...settings, availableBackends: listManagerBackends() });
  });

  // Writes a state file and can turn off Manager Chat permission prompts
  // (issue #1382): owner-only and rate-limited. A policy change (the global
  // default, or one field of one project) must name the policyRevision it
  // read, so a stale tab cannot undo a newer change, and is audited in the
  // same atomic write.
  app.post('/api/manager-chat/settings', rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false }), requireOwner, (req, res) => {
    try {
      const current = readManagerChatSettings();
      const body = req.body ?? {};
      const audit: PolicyAuditRecord[] = [];
      const at = new Date().toISOString();
      const origin = `settings page from ${req.ip ?? req.socket.remoteAddress ?? 'an unknown address'}`;
      const reviewed = body.confirmPolicyReviewed === true;
      const policyChange = body.permissionMode !== undefined || body.projectPermission !== undefined || reviewed;
      if (policyChange && body.policyRevision !== current.policyRevision) {
        return res.status(409).json({ error: 'stale_policy', message: 'The permission policy changed since this page loaded. Reload and try again.', policyRevision: current.policyRevision });
      }
      let permissionMode = current.permissionMode;
      if (body.permissionMode !== undefined) {
        const requested = parsePermissionMode(body.permissionMode);
        if (!requested) return res.status(400).json({ error: 'invalid_permission_mode', message: 'permissionMode must be supervised, auto-edits, auto, or full-access.' });
        audit.push({ at, actor: 'owner', origin, field: 'permissionMode', from: current.permissionMode, to: requested });
        permissionMode = requested;
      }
      const projectPermissions = { ...current.projectPermissions };
      if (body.projectPermission !== undefined) {
        const { profile, field, mode } = body.projectPermission ?? {};
        const requested = mode === null ? null : parsePermissionMode(mode);
        if (!validProjectKey(profile) || (field !== 'default' && field !== 'ceiling') || (mode !== null && !requested)) {
          return res.status(400).json({ error: 'invalid_project_permission', message: 'projectPermission must be { profile, field: default|ceiling, mode: a mode or null }.' });
        }
        const policy = { ...(Object.hasOwn(projectPermissions, profile) ? projectPermissions[profile] : {}) };
        audit.push({ at, actor: 'owner', origin, field: `project:${profile}:${field}`, from: policy[field as 'default' | 'ceiling'] ?? null, to: requested });
        if (requested) policy[field as 'default' | 'ceiling'] = requested;
        else delete policy[field as 'default' | 'ceiling'];
        projectPermissions[profile] = policy;
      }
      const defaultBackend = typeof body.defaultBackend === 'string' ? body.defaultBackend : current.defaultBackend;
      const profileOverrides =
        typeof body.profileOverrides === 'object' && body.profileOverrides !== null
          ? body.profileOverrides
          : current.profileOverrides;
      const helperRoutes = body.helperRoutes === undefined
        ? current.helperRoutes
        : Array.isArray(body.helperRoutes) && body.helperRoutes.every(validHelperRoute)
          ? body.helperRoutes
          : null;
      if (!helperRoutes) return res.status(400).json({ error: 'Invalid helper routes' });
      // Only an explicit review lifts the unavailable hold: a single saved
      // field leaves every other project's lost ceiling missing.
      const keepNotice = current.legacyBypassNotice && body.permissionMode === undefined && body.dismissLegacyBypassNotice !== true;
      const keepUnavailable = current.policyUnavailable && !reviewed;
      if (reviewed) audit.push({ at, actor: 'owner', origin, field: 'policyReviewed', from: null, to: null });
      // Reset first: if the settings write then fails, the hold stays.
      if (reviewed && current.policyUnavailable) resetElevatedChatModes({ kind: 'owner' });
      writeManagerChatSettings({
        defaultBackend,
        profileOverrides,
        modelOverrides: current.modelOverrides,
        reasoningEffortOverrides: current.reasoningEffortOverrides,
        helperRoutes,
        quotaRoutes: current.quotaRoutes,
        permissionMode,
        projectPermissions,
        policyRevision: current.policyRevision + (policyChange ? 1 : 0),
        policyAudit: [...current.policyAudit, ...audit].slice(-POLICY_AUDIT_LIMIT),
        ...(keepNotice ? { legacyBypassNotice: true } : {}),
        ...(keepUnavailable ? { policyUnavailable: true } : {})
      });
      if (policyChange) notePolicyChange({ kind: 'owner' });
      res.json({ success: true, policyRevision: current.policyRevision + (policyChange ? 1 : 0) });
    } catch (error) {
      res.status(400).json({
        error: 'Failed to update manager chat settings',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/backend', (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : '';
    const backendId = typeof req.body?.backendId === 'string' ? req.body.backendId : '';
    const backend = listManagerBackends().find((candidate) => candidate.id === backendId);
    if (!profile || !backend?.implemented) {
      res.status(400).json({ error: 'A valid profile and available backend are required.' });
      return;
    }
    try {
      setBackendForProfile(profile, backendId);
      res.json({ success: true });
    } catch (error) {
      res.status(400).json({
        error: 'Failed to switch manager chat backend',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/wake', requireOwner, async (req, res) => {
    const manager = typeof req.body?.manager === 'string' ? req.body.manager : '';
    const repoId = typeof req.body?.repoId === 'string' ? req.body.repoId : '';
    const instruction = typeof req.body?.instruction === 'string' ? req.body.instruction : '';
    if (!manager || !repoId || !instruction) {
      res.status(400).json({ error: 'Missing required fields: manager, repoId, instruction' });
      return;
    }
    try {
      const matches = (await listProfiles()).filter((profile) => profile.repo_id === repoId);
      if (matches.length !== 1) {
        res.status(matches.length === 0 ? 404 : 409).json({
          error: matches.length === 0 ? 'Profile not found' : 'Ambiguous repoId',
          message: `Expected one profile for repoId '${repoId}', found ${matches.length}`
        });
        return;
      }
      // The wake runs with the requester's authority: a paired device's wake
      // never runs above supervised.
      const principal = res.locals.authPrincipal;
      enqueueManagerChatWake(matches[0].name, manager, instruction, principal?.kind === 'owner' ? { kind: 'owner' } : { kind: 'device', id: String(principal?.id ?? 'unknown') });
      res.status(202).json({ accepted: true, profile: matches[0].name });
    } catch (error) {
      res.status(400).json({
        error: 'Failed to enqueue manager wake',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Ordinary Settings reads are credential-free. An operator setting up a
  // second node must explicitly request the sensitive bootstrap command via
  // the authenticated POST below.
  app.get('/api/settings/gateway', async (_req, res) => {
    res.json(await gatewaySettingsSummary());
  });

  app.post('/api/settings/gateway/bootstrap-command', requireOwner, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const apiKey = gatewayApiKey();
    if (!apiKey) {
      res.status(409).json({ message: 'Configure a gateway API key before revealing the setup command.' });
      return;
    }
    const tailscaleIPv4 = await detectTailscaleIPv4Fn();
    if (!tailscaleIPv4) {
      res.status(409).json({ message: "Couldn't detect this host's Tailscale address." });
      return;
    }
    const remoteGatewayUrl = `http://${tailscaleIPv4}:${gatewayPort(gatewayBaseUrl())}`;
    const command =
      'curl -fsSL https://raw.githubusercontent.com/Kh1ng/git-agent-harness/main/scripts/bootstrap.sh' +
      ` | PARASAUR_GATEWAY_MODE=remote PARASAUR_GATEWAY_URL=${shellQuote(remoteGatewayUrl)}` +
      ` PARASAUR_GATEWAY_API_KEY=${shellQuote(apiKey)} bash`;
    res.json({ command });
  });

  app.put('/api/settings/gateway', requireOwner, async (req, res) => {
    const { url, apiKey, enabled, disabledProfiles, contextPolicy, contextPolicies } = req.body as {
      url?: string | null;
      apiKey?: string | null;
      enabled?: boolean;
      disabledProfiles?: string[];
      contextPolicy?: import('./gatewaySettingsStore.js').MemoryContextPolicy;
      contextPolicies?: Record<string, import('./gatewaySettingsStore.js').MemoryContextPolicy>;
    };
    const patch: Parameters<typeof writeGatewaySettings>[0] = {};
    if ('url' in req.body) patch.url = url ?? null;
    if ('apiKey' in req.body) patch.apiKey = apiKey ?? null;
    if (typeof enabled === 'boolean') patch.enabled = enabled;
    if (Array.isArray(disabledProfiles)) patch.disabledProfiles = disabledProfiles;
    if (contextPolicy && typeof contextPolicy === 'object') patch.contextPolicy = contextPolicy;
    if (contextPolicies && typeof contextPolicies === 'object') patch.contextPolicies = contextPolicies;
    writeGatewaySettings(patch);
    res.json(await gatewaySettingsSummary());
  });

  app.post('/api/context/recall', async (req, res) => {
    const { profile, query } = req.body as { profile?: string; query?: string };
    if (!query) return res.status(400).json({ error: 'query required' });
    const p = typeof profile === 'string' && profile ? profile : defaultProfile();
    // #878: recall is fail-open (never throws), so surface a degraded result
    // here explicitly -- this is a diagnostic endpoint, an empty 200 would
    // silently lie about why nothing came back.
    const result = await recall(p, query);
    if (result.degraded) {
      res.status(502).json({ error: result.error ?? 'memory gateway unreachable', degraded: true });
      return;
    }
    res.json(result);
  });

  // Real slash commands for the active backend, sourced live from the
  // backend's own command registry (e.g. Hermes's ACP available-commands
  // push) -- not something GAH invents. Powers the "/" palette.
  app.get('/api/manager-chat/commands', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      const commands = await listManagerChatCommands(profile, typeof req.query.nodeId === 'string' ? req.query.nodeId : undefined);
      res.json({ commands });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load manager chat commands',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Real selectable models and reasoning efforts for the active backend,
  // sourced live from its own ACP session state -- not lists GAH maintains.
  // `backend` overrides the profile default (new-chat flow shows
  // per-backend lists).
  app.get('/api/manager-chat/models', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const backend = typeof req.query.backend === 'string' ? req.query.backend : undefined;
    try {
      const summary = backend
        ? await listManagerChatModelsForBackend(profile, backend, typeof req.query.nodeId === 'string' ? req.query.nodeId : undefined, typeof req.query.backendInstance === 'string' ? req.query.backendInstance : null)
        : await listManagerChatModels(profile, typeof req.query.nodeId === 'string' ? req.query.nodeId : undefined);
      res.json(summary);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load manager chat models',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/model', async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const modelId = typeof req.body?.modelId === 'string' ? req.body.modelId : undefined;
    if (!modelId) {
      res.status(400).json({ error: 'Missing required field: modelId' });
      return;
    }
    try {
      await setManagerChatModel(profile, modelId, typeof req.body.nodeId === 'string' ? req.body.nodeId : undefined);
      res.json({ success: true });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to set manager chat model',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Capability-aware reasoning effort: values come from the active ACP
  // backend's thought_level config option and are validated by that adapter.
  app.post('/api/manager-chat/reasoning-effort', async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const effortId = typeof req.body?.effortId === 'string' ? req.body.effortId : undefined;
    if (!effortId) {
      res.status(400).json({ error: 'Missing required field: effortId' });
      return;
    }
    try {
      await setManagerChatReasoningEffort(profile, effortId, typeof req.body.nodeId === 'string' ? req.body.nodeId : undefined);
      res.json({ success: true });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to set manager chat reasoning effort',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Reuse the existing fleet observations; a selector request never polls workers.
  app.get('/api/manager-chat/nodes', async (req, res) => {
    try {
      res.json({ nodes: await chatNodes(typeof req.query.profile === 'string' ? req.query.profile : undefined, typeof req.query.backend === 'string' ? req.query.backend : undefined) });
    } catch { res.status(502).json({ error: 'Unable to read worker availability for this project.' }); }
  });

  app.get('/api/manager-chat/accounts', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { profile, backend, nodeId } = req.query;
    if (typeof profile !== 'string' || !profile || profile.length > 256
      || typeof backend !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(backend)
      || !(nodeId === undefined || (typeof nodeId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(nodeId)))) {
      return void res.status(400).json({ error: 'Choose a project, runner and execution node.' });
    }
    try { res.json({ accounts: await chatAccounts(profile, backend, nodeId) }); }
    catch { res.status(502).json({ error: 'chat_accounts_unavailable', message: 'Cannot read accounts on this execution node. Check its connection and Parasaur version, then retry.' }); }
  });

  // Chat attachment uploads (manager chat): one file per request, raw
  // octet-stream body (see chatAttachmentRoutes.ts). Rate-limited by the
  // chatAttachmentRateLimit mount above, then the global /api auth
  // middleware; the router adds its own worker-role refusal.
  app.use('/api/manager-chat/attachments', createChatAttachmentRouter({
    defaultProfile,
    nodeRole: node.role === 'worker' ? 'worker' : 'central',
    profileExists: async (profile) => !!(await findChatProfileInfo(profile)),
    defaultBackend: (profile) => quotaRouteForProfile(profile)?.backend ?? backendForProfile(profile)
  }));

  // WP2 chat sessions: a session is one conversation bound to one worktree.
  // List/create/archive are plain REST (the UI's session rail); turns
  // themselves keep flowing over the WS manager.chat.* messages, which now
  // carry an optional sessionId.
  app.get('/api/manager-chat/sessions', (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    res.json({ sessions: listChatSessions(profile) });
  });

  // Message-text search over the stored session logs (one store, no copy).
  // Same surface as the other chat routes: authenticated above, and the
  // worker route guard answers 409 on execution workers like chat listing.
  // Archived chats only match when explicitly asked for. The scan is
  // rate-limited, and each request's scan stops when that request closes --
  // independent clients never cancel each other (the rail already aborts its
  // own superseded request). The query/result caps inside searchChatMessages
  // bound each scan.
  const searchLimiter = rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Too many searches. Retry in a minute.' }
  });
  app.get('/api/manager-chat/search', searchLimiter, async (req, res) => {
    const rawQuery = req.query.q;
    if (typeof rawQuery !== 'string' || rawQuery.trim() === '') {
      res.status(400).json({ error: 'invalid_query', message: 'Provide a non-empty q query parameter.' });
      return;
    }
    if (rawQuery.length > MAX_CHAT_SEARCH_QUERY_LENGTH) {
      res.status(400).json({ error: 'invalid_query', message: `q must be at most ${MAX_CHAT_SEARCH_QUERY_LENGTH} characters.` });
      return;
    }
    // An absent profile means all projects; a supplied one must be a single
    // well-formed name (repeated/empty/over-long values are rejected instead
    // of silently widening the scan to every project).
    let profile: string | undefined;
    if (req.query.profile !== undefined) {
      const value = req.query.profile;
      if (typeof value !== 'string' || value.length === 0 || value.length > 128 || value.trim() !== value || /[\x00-\x1f\x7f]/.test(value)) {
        res.status(400).json({ error: 'invalid_profile', message: 'profile must be a single project name of at most 128 characters.' });
        return;
      }
      profile = value;
    }
    const includeArchived = req.query.includeArchived === 'true' || req.query.includeArchived === '1';
    const controller = new AbortController();
    let clientGone = false;
    const onClose = () => { clientGone = true; controller.abort(); };
    req.on('close', onClose);
    try {
      res.json(await searchChatMessages(rawQuery, { profile, includeArchived, signal: controller.signal }));
    } catch (error) {
      if (clientGone || res.writableEnded) return; // the caller disconnected mid-scan
      // Stable error code, no internals: messages can embed filesystem paths.
      res.status(502).json({ error: 'search_failed', message: 'Failed to search chat history' });
    } finally {
      req.off('close', onClose);
    }
  });

  // Cross-project listing for the chat picker: every project's sessions,
  // grouped and named from the profile list when it resolves (the picker
  // falls back to the raw profile id for projects the list doesn't cover).
  app.get('/api/manager-chat/sessions/all', async (_req, res) => {
    try {
      const profiles = await listProfiles().catch(() => []);
      const displayNames = new Map(profiles.map((p) => [p.name, p.display_name || p.name]));
      res.json({
        projects: listAllChatSessions().map((group) => ({
          profile: group.profile,
          profileName: displayNames.get(group.profile) ?? group.profile,
          sessions: group.sessions
        }))
      });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to list chat sessions',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/manager-chat/storage', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      res.json(await reclaimChatSessions({ profile, dryRun: true }));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to inspect chat storage',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/reclaim', requireOwner, async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : undefined;
    const dryRun = req.body?.dryRun !== false;
    try {
      res.json(await reclaimChatSessions({ profile, dryRun }));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to reclaim chat sessions',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/sessions', async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const backend = typeof req.body?.backend === 'string' ? req.body.backend : undefined;
    const model = typeof req.body?.model === 'string' ? req.body.model : null;
    const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
    const baseBranch = typeof req.body?.baseBranch === 'string' && req.body.baseBranch.trim() ? req.body.baseBranch.trim() : undefined;
    const compareGroupRaw = typeof req.body?.compareGroupId === 'string' ? req.body.compareGroupId.trim() : undefined;
    if (compareGroupRaw !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(compareGroupRaw)) {
      res.status(400).json({ error: 'Invalid compareGroupId' });
      return;
    }
    try {
      const workspaceOpts = (baseBranch || compareGroupRaw) ? { ...(baseBranch ? { baseBranch } : {}), ...(compareGroupRaw ? { compareGroupId: compareGroupRaw } : {}) } : undefined;
      const session = await createChatSession(profile, backend, model, title, typeof req.body.reasoningEffort === 'string' ? req.body.reasoningEffort : null, typeof req.body.nodeId === 'string' ? req.body.nodeId : undefined, typeof req.body.backendInstance === 'string' ? req.body.backendInstance : null, workspaceOpts);
      res.status(201).json(session);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to create chat session',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/sessions/fork', async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const sourceSessionId = typeof req.body?.sourceSessionId === 'string' ? req.body.sourceSessionId : undefined;
    if (!sourceSessionId || !/^[a-zA-Z0-9_-]{1,128}$/.test(sourceSessionId)) {
      res.status(400).json({ error: 'Missing or invalid required field: sourceSessionId' });
      return;
    }
    const upToTurnRaw = req.body?.upToTurn;
    let upToTurn: number | undefined;
    if (upToTurnRaw !== undefined && upToTurnRaw !== null) {
      const n = Number(upToTurnRaw);
      if (!Number.isSafeInteger(n) || n <= 0) {
        res.status(400).json({ error: 'upToTurn must be a positive integer' });
        return;
      }
      upToTurn = n;
    }
    const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
    const backend = typeof req.body?.backend === 'string' ? req.body.backend : undefined;
    const model = typeof req.body?.model === 'string' || req.body?.model === null ? req.body.model : undefined;
    try {
      const forked = await forkChatSession(profile, sourceSessionId, { title, upToTurn, backend, model });
      res.status(201).json(forked);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to fork chat session',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/sessions/update', async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    if (!sessionId) {
      res.status(400).json({ error: 'Missing required field: sessionId' });
      return;
    }
    const patch: { backend?: string; backendInstance?: string | null; model?: string | null; reasoningEffort?: string | null; title?: string; pinned?: boolean } = {};
    if (typeof req.body?.backend === 'string') patch.backend = req.body.backend;
    if (typeof req.body?.backendInstance === 'string' || req.body?.backendInstance === null) patch.backendInstance = req.body.backendInstance;
    if (typeof req.body?.model === 'string' || req.body?.model === null) patch.model = req.body.model;
    if (typeof req.body?.reasoningEffort === 'string' || req.body?.reasoningEffort === null) patch.reasoningEffort = req.body.reasoningEffort;
    if (typeof req.body?.title === 'string') patch.title = req.body.title;
    if (typeof req.body?.pinned === 'boolean') patch.pinned = req.body.pinned;
    const requestedMode = req.body?.permissionMode === null ? null : req.body?.permissionMode === undefined ? undefined : parsePermissionMode(req.body.permissionMode);
    if (requestedMode === null && req.body?.permissionMode !== null) {
      return res.status(400).json({ error: 'invalid_permission_mode', message: 'permissionMode must be supervised, auto-edits, auto, full-access, or null to inherit.' });
    }
    try {
      let notice: string | undefined;
      const actor: PermissionActor = res.locals.authPrincipal?.kind === 'owner' ? { kind: 'owner' } : { kind: 'device', id: String(res.locals.authPrincipal?.id ?? 'unknown') };
      if (requestedMode !== undefined) {
        // Raising, or pinning an inherited mode, is an owner action (the
        // principal that may set the global default); anyone else may only
        // lower it; nobody may pass the ceiling.
        const settings = readManagerChatSettings();
        const ceiling = projectPolicy(settings, profile)?.ceiling ?? 'full-access';
        const before = chatPermissionMode(profile, sessionId);
        const after = requestedMode ?? chatModeFromSettings(settings, profile, null);
        const verdict = authorizeModeChange(actor.kind, before, after, ceiling);
        if (verdict !== 'ok') {
          return res.status(403).json({ error: verdict, message: verdict === 'above_ceiling' ? 'This project does not allow that permission mode.' : 'Only the owner can raise a chat\'s permission mode or keep it where it is.' });
        }
      }
      let session = requestedMode === undefined || Object.keys(patch).length > 0 ? await updateChatSession(profile, sessionId, patch) : null;
      if (requestedMode !== undefined) ({ session, notice } = setChatPermissionMode(profile, sessionId, requestedMode, actor));
      if (notice) return res.json({ ...session, permissionNotice: notice });
      res.json(session);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to update chat session',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/sessions/archive', async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const sessionIds: string[] = Array.isArray(req.body?.sessionIds)
      ? req.body.sessionIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    const requested = [...new Set(sessionId ? [sessionId] : sessionIds)].slice(0, 200);
    if (requested.length === 0) {
      res.status(400).json({ error: 'Missing required field: sessionId or sessionIds' });
      return;
    }
    try {
      const sessions = [];
      for (const id of requested) sessions.push(await archiveChatSession(profile, id));
      res.json(sessionId ? sessions[0] : { sessions });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to archive chat session',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/sessions/restore', async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    // The session id flows into worktree directory names on restore; hold it
    // to the same shape the worker surface validates before any git access.
    if (!sessionId || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) return void res.status(400).json({ error: 'Missing or invalid required field: sessionId' });
    try {
      res.json(await restoreChatSession(profile, sessionId));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to restore chat session',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Conversation rewind and its undo. They rewrite what the backend sees
  // of a session, so they require the owner, like reclaim; paired devices
  // and controllers get 403. Worktree files are never touched.
  const rewindTarget = (source: Record<string, unknown> | undefined) => {
    const profile = typeof source?.profile === 'string' ? source.profile : defaultProfile();
    const sessionId = typeof source?.sessionId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(source.sessionId) ? source.sessionId : null;
    const turn = Number(source?.turn);
    return { profile, sessionId, turn: Number.isSafeInteger(turn) && turn > 0 ? turn : null };
  };
  const rewindFailure = (res: import('express').Response, error: unknown) => {
    if (error instanceof ChatRewindError) return void res.status(error.status).json({ error: error.code, message: error.message });
    console.error('[chatRewind] unexpected failure:', error);
    res.status(502).json({ error: 'chat_rewind_error', message: 'The rewind failed unexpectedly. Reload the conversation to see its current state.' });
  };
  app.post('/api/manager-chat/sessions/rewind', requireOwner, async (req, res) => {
    const { profile, sessionId, turn } = rewindTarget(req.body);
    if (!sessionId || turn === null) return void res.status(400).json({ error: 'invalid_request', message: 'sessionId and a positive integer turn are required.' });
    try { res.json(await rewindChatSession(profile, sessionId, turn)); } catch (error) { rewindFailure(res, error); }
  });
  app.post('/api/manager-chat/sessions/rewind/undo', requireOwner, async (req, res) => {
    const { profile, sessionId } = rewindTarget(req.body);
    if (!sessionId) return void res.status(400).json({ error: 'invalid_request', message: 'sessionId is required.' });
    try { res.json(await undoChatRewind(profile, sessionId)); } catch (error) { rewindFailure(res, error); }
  });

  app.get('/api/workspaces/config', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      const info = await findChatProfileInfo(profile);
      if (!info) return res.status(404).json({ error: `Profile '${profile}' not found` });
      res.json(getWorkspaceConfigSummary(profile, info.local_path));
    } catch (error) {
      res.status(502).json({ error: 'Failed to load workspace config', message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/workspaces/hook-policy', requireOwner, (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const policy = req.body?.policy;
    if (typeof policy !== 'string' || !(WORKSPACE_HOOK_POLICIES as readonly string[]).includes(policy)) {
      return res.status(400).json({ error: `policy must be one of: ${WORKSPACE_HOOK_POLICIES.join(', ')}` });
    }
    try {
      const saved = setWorkspaceHookPolicy(profile, policy as WorkspaceHookPolicy);
      res.json({ profile, policy: saved });
    } catch (error) {
      res.status(500).json({ error: 'Failed to save workspace hook policy', message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/workspaces/hooks/run', requireOwner, async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
    const kind = req.body?.kind === 'archive' ? 'archive' : req.body?.kind === 'setup' ? 'setup' : null;
    if (!sessionId || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) {
      return res.status(400).json({ error: 'Missing or invalid required field: sessionId' });
    }
    if (!kind) return res.status(400).json({ error: "kind must be 'setup' or 'archive'" });
    try {
      const info = await findChatProfileInfo(profile);
      if (!info) return res.status(404).json({ error: `Profile '${profile}' not found` });
      const resolved = await resolveSessionCwd(profile, sessionId, info, chatSessionStoreOptions);
      if (!resolved) return res.status(404).json({ error: `Chat session '${sessionId}' not found` });
      const config = getWorkspaceConfigSummary(profile, info.local_path);
      const commands = kind === 'setup' ? config.setup : config.archive;
      const result = await runWorkspaceHook(kind, resolved.cwd, commands);
      res.json(result);
    } catch (error) {
      res.status(502).json({ error: 'Failed to run workspace hook', message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/workspaces/overview', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      const info = await findChatProfileInfo(profile);
      if (!info) return res.status(404).json({ error: `Profile '${profile}' not found` });
      const config = getWorkspaceConfigSummary(profile, info.local_path);
      const sessions = listChatSessions(profile);
      const worktreesResult = await getGitWorktreesCached(profile, info.local_path).catch(() => ({ worktrees: [] }));
      const dirtyByPath = new Map(worktreesResult.worktrees.map((wt) => [wt.path, wt.changedFiles]));
      const workspaces = sessions.map((session) => ({
        sessionId: session.id,
        title: session.title,
        branch: session.branch,
        worktreePath: session.worktreePath,
        outcome: session.outcome,
        dirtyCount: session.worktreePath ? (dirtyByPath.get(session.worktreePath) ?? null) : null,
        openTerminals: terminals.countForSession(profile, session.id),
        lastActiveAt: session.lastActiveAt
      }));
      res.json({ profile, config, workspaces });
    } catch (error) {
      res.status(502).json({ error: 'Failed to load workspaces overview', message: error instanceof Error ? error.message : String(error) });
    }
  });

  // Issue → chat (issue-to-workflow): open issues for the project's repo,
  // and grab one into a chat -- branch for it, mark in progress, seed the
  // session with the issue body.
  app.get('/api/manager-chat/issues', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      res.json({ issues: await listManagerChatIssues(profile) });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to list issues',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/issues/start', async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const issueNumber = typeof req.body?.issueNumber === 'number' ? req.body.issueNumber : undefined;
    const backend = typeof req.body?.backend === 'string' ? req.body.backend : undefined;
    const model = typeof req.body?.model === 'string' ? req.body.model : null;
    if (issueNumber === undefined) {
      res.status(400).json({ error: 'Missing required field: issueNumber' });
      return;
    }
    try {
      res.status(201).json(await startManagerChatFromIssue(profile, issueNumber, backend, model,
        typeof req.body?.nodeId === 'string' ? req.body.nodeId : undefined,
        typeof req.body?.backendInstance === 'string' ? req.body.backendInstance : null));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to start chat from issue',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // PR → chat: open PRs for the project's repo, and open a read-only chat
  // seeded with one -- no worktree, no branch, nothing at the provider is
  // touched (browsing a PR must never mutate it).
  app.get('/api/manager-chat/prs', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      res.json({ prs: await listManagerChatPrs(profile) });
    } catch (error) {
      res.status(502).json({
        error: 'Failed to list pull requests',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/manager-chat/prs/start', async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const prNumber = typeof req.body?.prNumber === 'number' ? req.body.prNumber : undefined;
    const backend = typeof req.body?.backend === 'string' ? req.body.backend : undefined;
    const model = typeof req.body?.model === 'string' ? req.body.model : null;
    if (prNumber === undefined) {
      res.status(400).json({ error: 'Missing required field: prNumber' });
      return;
    }
    try {
      res.status(201).json(await startManagerChatFromPr(profile, prNumber, backend, model,
        typeof req.body?.nodeId === 'string' ? req.body.nodeId : undefined,
        typeof req.body?.backendInstance === 'string' ? req.body.backendInstance : null));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to start chat from pull request',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // WP3 session preview: the dedicated port proxying the session worktree's
  // dev server. GET the current state; POST sets (or clears with port:null)
  // — auto-detection from agent tool output pushes manager.chat.preview.
  app.get('/api/manager-chat/preview', (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
    if (!sessionId) {
      res.status(400).json({ error: 'Missing required query param: sessionId' });
      return;
    }
    res.json({ preview: getManagerChatPreview(profile, sessionId) });
  });

  app.post('/api/manager-chat/preview/set', async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const port = req.body?.port === null ? null : typeof req.body?.port === 'number' ? req.body.port : undefined;
    if (!sessionId) {
      res.status(400).json({ error: 'Missing required field: sessionId' });
      return;
    }
    if (port === undefined) {
      res.status(400).json({ error: 'Field "port" must be a number or null' });
      return;
    }
    try {
      const preview = await setManagerChatPreview(profile, sessionId, port);
      res.json({ preview });
    } catch (error) {
      if (error instanceof PreviewTargetRefusedError) {
        res.status(400).json({ error: 'Preview target refused', message: error.message });
        return;
      }
      res.status(502).json({
        error: 'Failed to set preview',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Start/stop/status for the `gah loop --profile <p>` daemon, so a stuck
  // loop can be killed from the dashboard instead of requiring SSH/terminal
  // access. Conflict detection is `gah`'s own per-profile flock
  // (acquire_profile_lock in src/controller.rs) -- see gahCli.ts for why the
  // check isn't reimplemented here.
  app.get('/api/loop/status', (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    res.json(getLoopStatus(profile));
  });

  app.post('/api/loop/start', mutation('loop.start'), async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    try {
      const result = await startLoop(profile);
      if (!result.started) {
        res.status(409).json(result);
        return;
      }
      res.json(result);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to start gah loop',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post('/api/loop/stop', mutation('loop.stop'), async (req, res) => {
    const profile = typeof req.body?.profile === 'string' ? req.body.profile : defaultProfile();
    try {
      const result = await stopLoop(profile);
      if (!result.stopped) {
        res.status(409).json(result);
        return;
      }
      res.json(result);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to stop gah loop',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/events', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const since = typeof req.query.since === 'string' ? req.query.since : '7d';
    try {
      const events = await runEvents(profile, since);
      res.json(events);
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load gah events',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Agent CLIs on this device the factory did not start (claude, codex, …),
  // so the dashboard can show what else is using the subscriptions.
  app.get('/api/device-agents', async (_req, res) => {
    try {
      const profiles = await listProfiles();
      res.json(deviceAgentsSnapshot(profiles.map((profile) => profile.worktree_base).filter((root): root is string => !!root)));
    } catch (error) {
      res.status(502).json({ error: 'Failed to list device agents', message: error instanceof Error ? error.message : String(error) });
    }
  });

  // Read-only view of a running factory job's agent output, for debugging.
  app.get('/api/factory-runs/:runId/output', (req, res) => {
    try {
      const since = typeof req.query.log === 'string' ? req.query.log : null;
      res.json(factoryRunOutput(req.params.runId, Number(req.query.after ?? 0), undefined, req.query.full === '1', since));
    } catch (error) {
      res.status(502).json({ error: 'Failed to read run output', message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/loop/last-decision', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      res.json(deriveLastDecision(await runEvents(profile, '24h')));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load the last loop decision',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.get('/api/controller-activity', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const since = typeof req.query.since === 'string' ? req.query.since : '24h';
    try {
      const events = await runEvents(profile, since);
      res.json(deriveControllerActivity(events));
    } catch (error) {
      res.status(502).json({
        error: 'Failed to load controller activity',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Git integration: thin wrappers over git/gh/glab so the UI can show
  // branch/PR state without the user leaving the dashboard.
  async function resolveProfileInfo(profile: string): Promise<ProfileSummary | null> {
    const profiles = await runProfileList();
    return profiles.find((p) => p.name === profile) ?? null;
  }

  async function resolveLocalPath(profile: string): Promise<string | null> {
    return (await resolveProfileInfo(profile))?.local_path ?? null;
  }

  type GitTarget =
    | { kind: 'checkout'; cwd: string }
    | { kind: 'read-only'; branch: string }
    | { kind: 'error'; status: number; error: string };

  /** Resolves the checkout represented by a git request. A session request
   * never falls back to the shared profile checkout. Worktree-less sessions
   * expose only their recorded branch and reject mutations. */
  async function resolveGitTarget(profile: string, sessionId?: string): Promise<GitTarget> {
    const profileInfo = await resolveProfileInfo(profile);
    if (!profileInfo) return { kind: 'error', status: 404, error: 'Profile not found' };
    if (!sessionId) return { kind: 'checkout', cwd: profileInfo.local_path };
    const resolved = await resolveSessionCwd(profile, sessionId, profileInfo, chatSessionStoreOptions);
    if (!resolved) return { kind: 'error', status: 404, error: 'Chat session not found' };
    if (!resolved.session.worktreePath) return { kind: 'read-only', branch: resolved.session.branch };
    return { kind: 'checkout', cwd: resolved.cwd };
  }

  /** Read-only variant of resolveGitTarget for inspection routes: a pruned
   * session worktree is reported as read-only, never rematerialized with
   * `git worktree add`. */
  async function resolveGitTargetReadOnly(profile: string, sessionId?: string): Promise<GitTarget> {
    const profileInfo = await resolveProfileInfo(profile);
    if (!profileInfo) return { kind: 'error', status: 404, error: 'Profile not found' };
    if (!sessionId) return { kind: 'checkout', cwd: profileInfo.local_path };
    const peeked = await peekSessionCwd(profile, sessionId, profileInfo, chatSessionStoreOptions);
    if (!peeked) return { kind: 'error', status: 404, error: 'Chat session not found' };
    if (peeked.kind === 'read-only') return { kind: 'read-only', branch: peeked.branch };
    return { kind: 'checkout', cwd: peeked.cwd };
  }

  app.get('/api/git/status', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const nodeId = typeof req.query.nodeId === 'string' ? req.query.nodeId : undefined;
    try {
      const route = await chatRoute(profile, nodeId, undefined, false);
      let result: object;
      if (route.remote) {
        result = await route.remote.request<object>({ action: 'git-status', sessionId });
      } else {
        const target = await resolveGitTarget(route.profileName, sessionId);
        if (target.kind === 'error') return res.status(target.status).json({ error: target.error });
        result = target.kind === 'read-only'
          ? { branch: target.branch, changes: [], cwd: null, readOnly: true }
          : await getGitStatusCached(route.profileName, target.cwd, sessionId);
      }
      const identity = getCoordinatorIdentity(undefined, coordinatorPort);
      res.json({ ...result, ownerNodeId: route.nodeId ?? identity.node_id, ownerNodeName: route.nodeName ?? identity.display_name });
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/git/review', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const nodeId = typeof req.query.nodeId === 'string' ? req.query.nodeId : undefined;
    const base = typeof req.query.base === 'string' ? req.query.base : undefined;
    const whitespace = req.query.w === '1' || req.query.w === 'true';
    try {
      const route = await chatRoute(profile, nodeId, undefined, false);
      const review = route.remote
        ? await route.remote.request<Record<string, unknown>>({ action: 'git-review', sessionId, base })
        : await (async () => {
          const target = await resolveGitTarget(route.profileName, sessionId);
          if (target.kind === 'error') throw new Error(target.error);
          const profileInfo = await resolveProfileInfo(route.profileName);
          if (!profileInfo || !['github', 'gitlab'].includes(profileInfo.provider)) throw new Error('Unsupported repository provider');
          if (target.kind === 'read-only') {
            // A read-only checkout still shows its state; publishing stays
            // disabled client-side through the readOnly field.
            return {
              provider: profileInfo.provider,
              providerLabel: profileInfo.provider === 'gitlab' ? 'merge request' : 'pull request',
              branch: target.branch,
              base: '',
              upstream: null,
              ahead: 0,
              behind: 0,
              files: [],
              commits: [],
              changedFiles: [],
              patch: '',
              existing: null,
              readOnly: true
            };
          }
          const state = await getGitReviewState(target.cwd, base, { whitespace });
          return {
            ...state,
            provider: profileInfo.provider,
            providerLabel: profileInfo.provider === 'gitlab' ? 'merge request' : 'pull request',
            existing: await findOpenPullRequest(profileInfo, target.cwd, state.branch).catch(() => null)
          };
        })();
      res.json({ ...review, ownerNodeId: route.nodeId ?? getCoordinatorIdentity(undefined, coordinatorPort).node_id, ownerNodeName: route.nodeName ?? getCoordinatorIdentity(undefined, coordinatorPort).display_name });
    } catch (error) {
      const detail = error instanceof Error ? error.message : '';
      const message = detail === 'A named branch is required'
        || detail === 'Session is read-only and has no writable checkout'
        || /^Base branch '[^'\r\n]+' is unavailable locally$/.test(detail)
        ? detail
        : 'Failed to prepare git review';
      res.status(502).json({ error: 'Failed to prepare git review', message });
    }
  });

  // Starts git processes, so it sits behind the process limiter like the
  // other work-starting routes.
  app.get('/api/git/diff', processLimiter, async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    // A supplied-but-malformed scope field (empty or repeated parameter,
    // wrong type) is a client error; it must never fall through to the
    // shared profile checkout.
    const sessionIdRaw = req.query.sessionId;
    if (sessionIdRaw !== undefined && (typeof sessionIdRaw !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionIdRaw))) {
      return res.status(400).json({ error: 'Invalid chat session identity' });
    }
    const nodeIdRaw = req.query.nodeId;
    if (nodeIdRaw !== undefined && (typeof nodeIdRaw !== 'string' || !nodeIdRaw || nodeIdRaw.length > 128)) {
      return res.status(400).json({ error: 'Invalid node identity' });
    }
    const baseRaw = req.query.base;
    if (baseRaw !== undefined && typeof baseRaw !== 'string') return res.status(400).json({ error: 'Invalid base branch' });
    const mode = req.query.mode === 'base' ? 'base' : req.query.mode === 'worktree' ? 'worktree' : null;
    if (!mode) return res.status(400).json({ error: "mode must be 'worktree' or 'base'" });
    const whitespace = req.query.w === '1' || req.query.w === 'true';
    const sessionId = sessionIdRaw as string | undefined;
    const nodeId = nodeIdRaw as string | undefined;
    const base = baseRaw as string | undefined;
    try {
      // ponytail: diffs are read only where the worktree lives; a worker
      // action for remote sessions is a follow-up. The session's own record
      // decides where it lives, whatever node the request names.
      const remoteOnly = () => res.status(409).json({ error: 'git_diff_remote_unavailable', message: 'Diff is not available for chats on another node yet.' });
      const owner = sessionId ? getSession(profile, sessionId, chatSessionStoreOptions)?.nodeId : undefined;
      if (owner && owner !== getCoordinatorIdentity(undefined, coordinatorPort).node_id) return remoteOnly();
      const route = await chatRoute(profile, nodeId, undefined, false);
      if (route.remote) return remoteOnly();
      const target = await resolveGitTargetReadOnly(route.profileName, sessionId);
      if (target.kind === 'error') return res.status(target.status).json({ error: target.error });
      let result: object;
      if (target.kind === 'read-only') {
        result = { mode, branch: target.branch, base: null, patch: '', readOnly: true };
      } else if (mode === 'worktree') {
        result = { mode, base: null, ...await getWorktreeDiff(target.cwd, { whitespace }), whitespace };
      } else {
        result = { mode, ...await getBranchDiff(target.cwd, base, { whitespace }), whitespace };
      }
      const identity = getCoordinatorIdentity(undefined, coordinatorPort);
      res.json({ ...result, ownerNodeId: route.nodeId ?? identity.node_id, ownerNodeName: route.nodeName ?? identity.display_name });
    } catch (error) {
      if (error instanceof GitDiffClientError) return res.status(400).json({ error: 'git_diff_failed', message: error.message });
      res.status(502).json({ error: 'git_diff_failed', message: 'Failed to read git diff' });
    }
  });

  app.get('/api/git/pr-checks', processLimiter, async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const sessionIdRaw = req.query.sessionId;
    if (sessionIdRaw !== undefined && (typeof sessionIdRaw !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionIdRaw))) {
      return res.status(400).json({ error: 'Invalid chat session identity' });
    }
    const sessionId = sessionIdRaw as string | undefined;
    try {
      const target = await resolveGitTargetReadOnly(profile, sessionId);
      if (target.kind === 'error') return res.status(target.status).json({ error: target.error });
      const branch = target.kind === 'read-only' ? target.branch : undefined;
      const cwd = target.kind === 'read-only'
        ? (await findChatProfileInfo(profile))?.local_path
        : target.cwd;
      if (!cwd) return res.json({ prNumber: null, prTitle: null, prUrl: null, branch: branch ?? null, checks: [], passed: 0, failed: 0, pending: 0 });
      res.json(await getPrChecksForBranch(cwd, branch));
    } catch {
      res.json({ prNumber: null, prTitle: null, prUrl: null, branch: null, checks: [], passed: 0, failed: 0, pending: 0 });
    }
  });

  app.post('/api/git/suggest', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const nodeId = typeof req.body?.nodeId === 'string' ? req.body.nodeId : undefined;
    const kind = req.body?.kind;
    if (kind !== 'commit_message' && kind !== 'pr_summary') return res.status(400).json({ error: 'Invalid helper task.' });
    const source = sessionId ? getSession(profile, sessionId, chatSessionStoreOptions) : null;
    if (sessionId && !source) return res.status(404).json({ error: 'Chat session not found' });
    const sourceBackend = source?.backend ?? backendForProfile(profile);
    const sourceBackendInstance = source?.backendInstance ?? null;
    const preference = helperRouteFor(profile, sourceBackend, sourceBackendInstance);
    const startedAt = Date.now();
    let result: HelperTaskResult;
    try {
      const route = await chatRoute(profile, nodeId, sourceBackend, false);
      if (route.remote) {
        result = await route.remote.request<HelperTaskResult>({
          action: 'helper-task', sessionId, kind, sourceBackend, sourceBackendInstance,
          ...(kind === 'commit_message' ? { files: req.body?.files } : { base: req.body?.base }),
          ...(preference ? { preference: { ...preference, profile: route.profileName } } : {})
        });
      } else {
        const target = await resolveGitTarget(route.profileName, sessionId);
        if (target.kind === 'error') return res.status(target.status).json({ error: target.error });
        if (target.kind === 'read-only') return res.status(403).json({ error: 'Session is read-only and has no writable checkout' });
        let input: string;
        let skippedFiles: string[] = [];
        if (kind === 'commit_message') {
          const files = req.body?.files;
          if (!Array.isArray(files) || !files.every(path => typeof path === 'string')) return res.status(400).json({ error: 'Select changed files.' });
          const selected = getSelectedChangesForHelper(target.cwd, files);
          input = commitMessageInput(selected.files, selected.patch);
          skippedFiles = selected.skippedFiles;
        } else {
          const base = typeof req.body?.base === 'string' ? req.body.base : undefined;
          const changes = getReviewChangesForHelper(target.cwd, base);
          const review = { ...await getGitReviewState(target.cwd, base), patch: changes.patch };
          const profileInfo = await resolveProfileInfo(route.profileName);
          const issues = profileInfo ? await fetchLinkedChatIssues(profileInfo, linkedIssueNumbers(review)) : [];
          input = prSummaryInput(review, issues);
          skippedFiles = changes.skippedFiles;
        }
        result = { ...await runHelperTask({
          profile: route.profileName, sourceBackend, sourceBackendInstance, kind, input,
          fallback: kind === 'commit_message' ? { text: '' } : { text: '', title: '', body: '' }
        }, preference ? { preference } : {}), ...(skippedFiles.length ? { skippedFiles } : {}) };
      }
    } catch {
      result = helperFallback(kind, kind === 'commit_message' ? { text: '' } : { text: '', title: '', body: '' }, 'helper_unavailable', Date.now() - startedAt, {
        backend: preference?.backend ?? sourceBackend,
        backendInstance: preference ? preference.backendInstance : sourceBackendInstance,
        requestedModel: preference?.model ?? null,
        effectiveModel: null,
        actualModel: null
      });
    }
    try { recordHelperUsage(profile, result); } catch (error) { console.error('[server] helper telemetry failed:', error); }
    res.json(publicSuggestion(result));
  });

  app.get('/api/manager-chat/helper-usage', (req, res) => {
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 100;
    res.json({ records: readHelperUsage(Number.isFinite(limit) ? limit : 100) });
  });

  app.get('/api/git/branches', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      const cwd = await resolveLocalPath(profile);
      if (!cwd) return res.status(404).json({ error: 'Profile not found' });
      const result = await getGitBranchesCached(profile, cwd);
      res.json(result);
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/git/worktrees', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      const cwd = await resolveLocalPath(profile);
      if (!cwd) return res.status(404).json({ error: 'Profile not found' });
      res.json(await getGitWorktreesCached(profile, cwd));
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/git/log', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const limit = typeof req.query.limit === 'string' ? Math.min(50, parseInt(req.query.limit, 10) || 20) : 20;
    try {
      const cwd = await resolveLocalPath(profile);
      if (!cwd) return res.status(404).json({ error: 'Profile not found' });
      const result = await getGitLogCached(profile, cwd, limit);
      res.json(result);
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/git/prs', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    try {
      res.json({ prs: await listManagerChatPrs(profile) });
    } catch (error) {
      res.json({ prs: [], warning: error instanceof Error ? error.message : 'Unknown error' });
    }
  });

  app.post('/api/git/pr', async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const { title, body = '', base, draft = false } = req.body ?? {};
    if (typeof title !== 'string' || !title.trim()) return res.status(400).json({ error: 'title required' });
    if (typeof body !== 'string' || typeof draft !== 'boolean'
      || (base !== undefined && (typeof base !== 'string' || !base.trim()))) {
      return res.status(400).json({ error: 'Invalid pull request fields' });
    }
    let profileInfo: ProfileSummary | null;
    try {
      profileInfo = await resolveProfileInfo(profile);
    } catch {
      return res.status(502).json({ error: 'Could not read profiles' });
    }
    if (!profileInfo?.local_path) return res.status(404).json({ error: 'Profile not found' });
    if (profileInfo.provider === 'gitlab') {
      try {
        return res.json({ url: await createGitLabMergeRequest(profileInfo, { title, body, base, draft }) });
      } catch {
        return res.status(502).json({ error: 'GitLab merge request creation failed' });
      }
    }
    if (profileInfo.provider !== 'github') return res.status(400).json({ error: 'Unsupported repository provider' });
    const args = ['pr', 'create', '--title', title, '--body', body];
    if (base) args.push('--base', base);
    if (draft) args.push('--draft');
    const { ok, out } = cliInDir('gh', args, profileInfo.local_path);
    if (!ok) return res.status(502).json({ error: 'gh pr create failed' });
    res.json({ url: out.trim() });
  });

  app.post('/api/git/commit', mutation('git.commit'), async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const { message, files, nodeId } = req.body as { message?: string; files?: unknown; nodeId?: unknown };
    if (!message || !message.trim()) return res.status(400).json({ error: 'message required' });
    if (files !== undefined && (!Array.isArray(files) || !files.every(path => typeof path === 'string'))) return res.status(400).json({ error: 'files must be an array of changed paths' });
    if (nodeId !== undefined && typeof nodeId !== 'string') return res.status(400).json({ error: 'nodeId must be a string' });
    try {
      const route = await chatRoute(profile, nodeId as string | undefined, undefined, false);
      if (route.remote) return res.json(await route.remote.request({ action: 'git-commit', sessionId, message: message.trim(), files }));
      const target = await resolveGitTarget(route.profileName, sessionId);
      if (target.kind === 'error') return res.status(target.status).json({ error: target.error });
      if (target.kind === 'read-only') return res.status(403).json({ error: 'Session is read-only and has no writable checkout' });
      const result = await commitGitChanges(route.profileName, target.cwd, message.trim(), sessionId, files as string[] | undefined);
      res.json(result);
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/git/publish', mutation('git.publish'), async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const { title, body = '', base, draft = false, nodeId } = req.body ?? {};
    if (typeof title !== 'string' || !title.trim() || typeof body !== 'string' || typeof base !== 'string' || !base.trim()
      || typeof draft !== 'boolean' || (nodeId !== undefined && typeof nodeId !== 'string')) {
      return res.status(400).json({ error: 'Invalid pull request review' });
    }
    try {
      const route = await chatRoute(profile, nodeId, undefined, false);
      if (route.remote) return res.json(await route.remote.request({ action: 'git-publish', sessionId, title: title.trim(), body, base: base.trim(), draft }));
      const target = await resolveGitTarget(route.profileName, sessionId);
      if (target.kind === 'error') return res.status(target.status).json({ error: target.error });
      if (target.kind === 'read-only') return res.status(403).json({ error: 'Session is read-only and has no writable checkout' });
      const profileInfo = await resolveProfileInfo(route.profileName);
      if (!profileInfo) return res.status(404).json({ error: 'Profile not found' });
      const review = await getGitReviewState(target.cwd, base.trim());
      if (review.commits.length === 0) return res.status(409).json({ error: 'No committed changes exist against the selected base' });
      res.json(await publishPullRequest(profileInfo, target.cwd, { title: title.trim(), body, base: review.base, draft }));
    } catch {
      res.status(502).json({ error: 'Push or provider request failed' });
    }
  });

  app.post('/api/git/pull-request/update', mutation('git.update'), async (req, res) => {
    const profile = typeof req.query.profile === 'string' ? req.query.profile : defaultProfile();
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const { number, title, body = '', draft, nodeId } = req.body ?? {};
    if (!Number.isSafeInteger(number) || number <= 0 || typeof title !== 'string' || !title.trim()
      || typeof body !== 'string' || (draft !== undefined && typeof draft !== 'boolean')
      || (nodeId !== undefined && typeof nodeId !== 'string')) {
      return res.status(400).json({ error: 'Invalid pull request update', message: 'A positive request number, title, and description are required.' });
    }
    try {
      const route = await chatRoute(profile, nodeId, undefined, false);
      if (route.remote) return res.json(await route.remote.request({ action: 'git-update', sessionId, number, title: title.trim(), body, draft }));
      const target = await resolveGitTarget(route.profileName, sessionId);
      if (target.kind === 'error') return res.status(target.status).json({ error: target.error });
      if (target.kind === 'read-only') return res.status(403).json({ error: 'read_only_checkout', message: 'Session is read-only and cannot edit provider pull requests.' });
      const profileInfo = await resolveProfileInfo(route.profileName);
      if (!profileInfo) return res.status(404).json({ error: 'Profile not found' });
      res.json(await updatePullRequest(profileInfo, target.cwd, { number, title: title.trim(), body, draft }));
    } catch (error) {
      const stderr = typeof (error as { stderr?: unknown })?.stderr === 'string' ? (error as { stderr: string }).stderr.trim() : '';
      res.status(502).json({ error: 'Provider pull request update failed', message: (stderr || (error instanceof Error ? error.message : 'Provider update failed')).slice(0, 4096) });
    }
  });

  // Issue #989: in-app update path. Operates on this server's own GAH
  // checkout (process.cwd(), the repo `gah-server.service`'s
  // WorkingDirectory points at) -- not a managed profile's repo.
  app.get('/api/admin/update', (req, res) => {
    const pending: AdminUpdatePendingInfo = getPendingCommitsFn(process.cwd());
    res.json(pending);
  });

  app.post('/api/admin/update', requireOwner, async (req, res) => {
    // Issue #1416: `release` installs published artifacts (--from-release,
    // no rebuild); `source` (default) keeps the git pull + rebuild path.
    const mode = req.body?.mode === 'release' ? 'release' : 'source';
    const expected = req.body?.expected_commit;
    let selectedManifest: string | undefined;
    if (expected !== undefined) {
      if (mode !== 'release' || typeof expected !== 'string' || !/^[a-f0-9]{40}$/i.test(expected)) {
        return res.status(400).json({ message: 'Expected a full release commit.' });
      }
      try {
        selectedManifest = await selectReleaseManifest(expected);
      } catch (error) {
        return res.status(error instanceof ReleaseChanged ? 412 : 502).json({
          message: error instanceof ReleaseChanged ? error.message : 'Could not verify the selected release manifest.'
        });
      }
    }
    try {
      const result: StartAdminUpdateResult = startAdminUpdateFn(selectedManifest ? { mode, selectedManifest } : { mode });
      res.status(result.started ? 202 : 409).json(result.state);
    } catch {
      res.status(500).json({ message: 'Could not start the server updater.' });
    }
  });

  app.get('/api/admin/update/status', (req, res) => {
    const state: AdminUpdateState = readAdminUpdateStateFn();
    res.json(state);
  });

  // Issue #1416: the release channel feed behind "Update available · vX →
  // vY". Same operator gate as the update itself (PARASAUR_ENABLE_ADMIN_UPDATE):
  // knowing an update exists is already operational information.
  app.get('/api/admin/release/status', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await getReleaseStatusFn());
    } catch (error) {
      res.status(502).json({
        error: 'Release channel unavailable',
        message: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // The server serves the built web app itself. The entry point (bin.ts)
  // resolves the root: the service owner's PARASAUR_WEB_ROOT, else the checkout's
  // build; empty means another web server serves the dashboard.
  const webRoot = process.env.PARASAUR_WEB_ROOT;
  if (webRoot) {
    const absoluteWebRoot = resolve(webRoot);
    // The document router owns framing, prefix bootstrap, and rate limiting.
    // Only /embed allows the configured GitLab origins to frame it; ordinary
    // documents (including encoded /index.html URLs) receive DENY. Assets use
    // express.static, while every document reads the configured index.html.
    app.use(documentRouter({ webRoot: absoluteWebRoot }));
  }

  // 404 handler
  app.use((req, res) => {
    res.status(404).json({
      error: 'Not Found',
      message: `Route ${req.method} ${req.path} not found`
    });
  });
  
  // Error handler
  app.use((err: Error & { type?: string }, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    // Body-parser errors can contain the complete request body, including
    // credentials. Return fixed client errors without logging that payload.
    switch (err.type) {
      case 'entity.parse.failed':
      case 'request.aborted':
      case 'request.size.invalid':
        return res.status(400).json({ error: 'Bad Request', message: 'Invalid request body' });
      case 'entity.too.large':
        return res.status(413).json({ error: 'Payload Too Large', message: 'Request body exceeds the size limit' });
      case 'encoding.unsupported':
      case 'charset.unsupported':
        return res.status(415).json({ error: 'Unsupported Media Type', message: 'Unsupported request encoding' });
    }
    // Unexpected exceptions can also embed CLI output or request credentials.
    console.error('Server error: an unexpected request failure occurred', requestFailure(err, req.path));
    res.status(500).json({
      error: 'Internal Server Error',
      message: 'An unexpected error occurred'
    });
  });
  
  return app;
}

export { SERVER_VERSION };
