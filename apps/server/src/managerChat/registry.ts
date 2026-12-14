/**
 * Manager backend registry for the manager-chat MVP.
 *
 * Hermes and OpenCode speak ACP natively; Codex and Claude use their
 * official ACP bridge packages. Vibe, AGY, and OpenHands use the headless adapter,
 * which preserves transcript replay; AGY also advertises its CLI-native
 * model and reasoning-effort options, Vibe its config-native models (#1510),
 * and OpenHands its profile provider's models with the configured one
 * marked (#1512).
 */

import {
  createAcpBackend,
  hermesSpawnSpec,
  codexSpawnSpec,
  claudeSpawnSpec,
  claudeNativeMode,
  codexNativeMode,
  opencodeSpawnSpec,
  type ManagerCommandInfo,
  type ManagerModelInfo,
  type ManagerReasoningEffortInfo,
  type SpawnSpec
} from './acpAdapter.js';
import { createHeadlessBackend, vibeBackendSpec, agyBackendSpec, openhandsBackendSpec } from './headlessAdapter.js';
import { SCHEDULED_CHAT_BACKENDS, type ChatAttachment, type ChatTaskItem, type ChatTranscriptTurn, type ChatUsage, type ManagerChatPermissionMode } from '@git-agent-harness/contracts';
import type { PermissionAsk } from './permissionPolicy.js';
import { runBackendInstanceRuntime } from '../gahCli.js';
import { bindOpenCodeModels, instanceAcpSpawn, instanceHeadlessSpec } from './instanceLaunch.js';
import { findInstalledExecutable } from './installedExecutable.js';
import { readAgentUpdates } from '../agentCliState.js';
import { createCliRouterModelRefresher } from '../cliRouter.js';
import { workspaceEnvironment } from './workspaceEnvironment.js';
import { onMcpStoreChange } from './mcpServers.js';

export type { ManagerCommandInfo, ManagerModelInfo, ManagerReasoningEffortInfo };

/** One attachment a turn carries, with its bytes (never a path). Only ACP
 * backends in CHAT_ATTACHMENT_BACKENDS receive these (acpAdapter). */
export type ManagerAttachment = ChatAttachment & { data: Buffer };

export interface ManagerBackendInfo {
  id: string;
  displayName: string;
  implemented: boolean;
}

/** Conversation identity and its real GAH profile. Keys are opaque and must
 * never be parsed to resolve profile-scoped configuration. */
export interface ManagerConversation {
  key: string;
  profile: string;
}

export interface ManagerAdapter extends ManagerBackendInfo {
  runTurn(
    conversation: ManagerConversation,
    input: {
      prompt: string;
      history: ChatTranscriptTurn[];
      onChunk: (text: string) => void;
      onToolResult: (name: string, text: string) => void;
      /** Session working directory (WP2); omitted = the server's cwd. */
      cwd?: string;
      /** Model override for this conversation (WP2 sessions). */
      model?: string | null;
      /** Scheduled dispatch must stop on abort and enforce its model pin. */
      scheduledSignal?: AbortSignal;
      /** Per-session reasoning effort (WP2 sessions); backends without the
       * control ignore it rather than failing the turn. */
      reasoningEffort?: string | null;
      /** The chat's permission mode (undefined = supervised). Backends set
       * their native permission setting from it, never looser; the server
       * still decides every request they surface. */
      permissionMode?: ManagerChatPermissionMode;
      /** Files attached to this turn. Absent = a text-only turn. Never
       * carries a slash command. */
      attachments?: ManagerAttachment[];
      /** Loads earlier turns' attachments for a cold replay, authorized
       * for the sender; ids it may not use or that are gone are omitted. */
      loadHistoryAttachments?: (ids: string[]) => { attachments: ManagerAttachment[]; omitted: string[] };
      /** Structured tool-call stream (slice 3). */
      onToolCall?: (tool: {
        toolCallId: string;
        name: string | null;
        title: string;
        kind: string | null;
        status: 'pending' | 'completed' | 'failed';
        locations: string[];
        summary: string | null;
      }) => void;
      /** Provider-neutral agent task list updates (#1403). */
      onTaskList?: (tasks: ChatTaskItem[]) => void;
      /** Permission round-trip (slice 3). */
      requestPermission?: (request: PermissionAsk) => Promise<string>;
      /** Managed MCP servers for this project and backend (mcpServers.ts). */
      mcpServers?: import('@agentclientprotocol/sdk').McpServer[];
      /** Secret values among them, so a worker redacts its own logs too. */
      mcpSecrets?: string[];
    }
  ): Promise<{ reply: string; model: string | null; usage: ChatUsage | null }>;
  listCommands(gahProfile: string): Promise<ManagerCommandInfo[]>;
  listModels(conversation: ManagerConversation, cwd?: string): Promise<{
    models: ManagerModelInfo[];
    currentModelId: string | null;
    reasoningEfforts: ManagerReasoningEffortInfo[];
    currentReasoningEffortId: string | null;
    /** Context-window occupancy (issue #865); null for backends that don't
     * advertise it (only Hermes does today, via ACP's usage_update). */
    contextUsage: { size: number; used: number } | null;
    /** True when the backend runs its bundled SDK binary because no CLI is
     * installed, so its model list may differ from the CLI's. Absent means
     * false (older workers and backends without a bundled fallback). */
    bundledRuntime?: boolean;
  }>;
  /** Read a catalog and its revision from one inventory snapshot when supported. */
  listModelsSnapshot?(conversation: ManagerConversation): Promise<{
    summary: Awaited<ReturnType<ManagerAdapter['listModels']>>;
    version?: string;
    available?: boolean;
  }>;
  modelCatalogAvailable?(): boolean | Promise<boolean>;
  /** Cheap inventory revision; changes when background discovery replaces the catalog. */
  modelCatalogVersion?(): string | undefined | Promise<string | undefined>;
  setModel(conversation: ManagerConversation, modelId: string): Promise<void>;
  setReasoningEffort(conversation: ManagerConversation, effortId: string): Promise<void>;
  steerTurn(gahProfile: string, message: string): Promise<{ outcome: 'injected' }>;
  cancelTurn(gahProfile: string): Promise<void>;
  /** Release one idle conversation's runtime while retaining its durable history. */
  releaseConversation?(key: string): Promise<void>;
  /** Retire agents holding managed MCP servers (their credentials): idle ones
   * now, running ones when their prompt settles. `only` limits it to one
   * project's agents whose list differs from the one given. */
  releaseIdleMcpSessions?(only?: { profile: string; mcpServers: import('@agentclientprotocol/sdk').McpServer[]; exceptKey?: string }): void;
  /** Release processes when a selected credential or instance changes. */
  dispose?(): void;
  /** Refresh catalogs while retaining controllers for active prompts. */
  invalidateModels?(): void;
}

function acpManagerAdapter(
  id: string,
  displayName: string,
  spawnSpec: () => import('./acpAdapter.js').SpawnSpec,
  options?: { consecutiveFailureReconnectThreshold?: number; workspaceEnvironment?: boolean; nativeMode?: (mode: ManagerChatPermissionMode) => string }
): ManagerAdapter {
  const backend = createAcpBackend(displayName, spawnSpec, {
    consecutiveFailureReconnectThreshold: options?.consecutiveFailureReconnectThreshold,
    nativeMode: options?.nativeMode,
    ...(options?.workspaceEnvironment ? { environment: workspaceEnvironment } : {})
  });
  return { id, displayName, implemented: true, ...backend };
}

/** Default Claude Manager Chat runs the `claude` that dispatch resolves, so
 * its model list is that CLI's own (#1507). With none installed, the ACP
 * bridge falls back to the SDK binary pinned in package-lock.json.
 * Each new connection resolves again, so installing or removing `claude`
 * takes effect on the next spawn, and the connection keeps the provenance of
 * the spawn that started it. */
export function defaultClaudeSpawn(searchPath?: string): SpawnSpec & { bundledRuntime: boolean } {
  const executable = findInstalledExecutable('claude', searchPath) ?? process.env.CLAUDE_CODE_EXECUTABLE;
  return {
    ...claudeSpawnSpec(executable ? { executable, state_root: null } : undefined),
    bundledRuntime: !executable
  };
}

const DEFAULT_ADAPTERS: Record<string, () => ManagerAdapter> = {
  hermes: () => acpManagerAdapter('hermes', 'Hermes', hermesSpawnSpec, { workspaceEnvironment: true }),
  codex: () => acpManagerAdapter('codex', 'Codex', codexSpawnSpec, { consecutiveFailureReconnectThreshold: 2, workspaceEnvironment: true, nativeMode: codexNativeMode }),
  claude: () => acpManagerAdapter('claude', 'Claude', () => defaultClaudeSpawn(), { workspaceEnvironment: true, nativeMode: claudeNativeMode }),
  opencode: () => acpManagerAdapter('opencode', 'OpenCode', opencodeSpawnSpec, { workspaceEnvironment: true }),
  vibe: () => ({ ...createHeadlessBackend(vibeBackendSpec(), { environment: workspaceEnvironment }) }) as ManagerAdapter,
  agy: () => ({ ...createHeadlessBackend(agyBackendSpec(), { environment: workspaceEnvironment }) }) as ManagerAdapter,
  openhands: () => ({ ...createHeadlessBackend(openhandsBackendSpec(), { environment: workspaceEnvironment }) }) as ManagerAdapter
};

const REGISTRY = Object.fromEntries(Object.entries(DEFAULT_ADAPTERS).map(([id, create]) => [id, create()]));

export const DEFAULT_BACKEND_ID = 'hermes';

export function listManagerBackends(): ManagerBackendInfo[] {
  return Object.values(REGISTRY).map(({ id, displayName, implemented }) => ({ id, displayName, implemented }));
}

export function resolveAdapter(backendId: string): ManagerAdapter {
  void refreshUpdatedAgentModels();
  const adapter = REGISTRY[backendId];
  if (!adapter) {
    throw new Error(`Unknown manager backend "${backendId}"`);
  }
  return adapter;
}

const INSTANCE_ADAPTERS = new Map<string, { runtime: string; runnerKind: string; adapter: ManagerAdapter }>();

/** Retire every backend/account visited by this conversation, including before a handoff. */
export async function releaseManagerConversation(key: string): Promise<void> {
  await Promise.all([
    ...Object.values(REGISTRY),
    ...Array.from(INSTANCE_ADAPTERS.values(), entry => entry.adapter)
  ].map(adapter => adapter.releaseConversation?.(key)));
}

/** Resolve one named account to its own ACP process and connection map. */
export async function resolveInstanceAdapter(profile: string, backendId: string, instance?: string | null, scheduled = false): Promise<ManagerAdapter> {
  if (scheduled && !SCHEDULED_CHAT_BACKENDS.includes(backendId)) {
    throw new Error(`Backend '${backendId}' is not approved to handle scheduled tool permissions.`);
  }
  if (!instance) return resolveAdapter(backendId);
  void refreshUpdatedAgentModels();
  const key = `${profile}\0${instance}`;
  const runtime = await runBackendInstanceRuntime(profile, instance);
  if (runtime.logical_backend !== backendId) throw new Error(`Backend instance "${instance}" does not serve ${backendId}.`);
  if (scheduled && !SCHEDULED_CHAT_BACKENDS.includes(runtime.runner_kind)) {
    throw new Error(`Backend instance '${instance}' is not approved to handle scheduled tool permissions.`);
  }
  const runtimeKey = JSON.stringify(runtime);
  const cached = INSTANCE_ADAPTERS.get(key);
  if (cached?.runtime === runtimeKey) return cached.adapter;
  const label = runtime.account_label ? `${backendId} · ${runtime.account_label}` : `${backendId} · ${instance}`;
  let adapter: ManagerAdapter;
  switch (runtime.runner_kind) {
    case 'codex':
      adapter = acpManagerAdapter(backendId, label, () => instanceAcpSpawn(profile, runtime, codexSpawnSpec(runtime)), { consecutiveFailureReconnectThreshold: 2, nativeMode: codexNativeMode });
      break;
    case 'claude':
      adapter = acpManagerAdapter(backendId, label, () => instanceAcpSpawn(profile, runtime, claudeSpawnSpec(runtime)), { nativeMode: claudeNativeMode });
      break;
    case 'opencode':
      adapter = acpManagerAdapter(backendId, label, () => instanceAcpSpawn(profile, runtime, opencodeSpawnSpec(runtime)));
      break;
    case 'hermes':
      adapter = acpManagerAdapter(backendId, label, () => instanceAcpSpawn(profile, runtime, hermesSpawnSpec()));
      break;
    case 'vibe':
    case 'agy':
    case 'openhands': {
      const spec = runtime.runner_kind === 'vibe' ? vibeBackendSpec({ executable: runtime.executable, instance, stateRoot: runtime.state_root })
        : runtime.runner_kind === 'agy' ? agyBackendSpec(runtime) : openhandsBackendSpec({ instanceCredential: Boolean(runtime.credential_id) });
      adapter = { ...createHeadlessBackend(instanceHeadlessSpec(profile, runtime, spec)), displayName: label } as ManagerAdapter;
      break;
    }
    default: throw new Error(`Backend instance "${instance}" is not supported by Manager Chat.`);
  }
  adapter = bindOpenCodeModels(adapter, runtime);
  cached?.adapter.dispose?.();
  INSTANCE_ADAPTERS.set(key, { runtime: runtimeKey, runnerKind: runtime.runner_kind, adapter });
  return adapter;
}

/** Retire agents still holding an old MCP list. Central calls it on every
 * store change; a worker calls it when a turn brings a different list. */
export function retireStaleMcpAgents(only?: Parameters<NonNullable<ManagerAdapter['releaseIdleMcpSessions']>>[0]): void {
  for (const adapter of [...Object.values(REGISTRY), ...Array.from(INSTANCE_ADAPTERS.values(), entry => entry.adapter)]) adapter.releaseIdleMcpSessions?.(only);
}
onMcpStoreChange(() => retireStaleMcpAgents());

/** New connections discover models from the updated CLI; active prompts finish. */
export function invalidateAgentModels(backend: string): void {
  REGISTRY[backend]?.invalidateModels?.();
  for (const entry of INSTANCE_ADAPTERS.values()) {
    if (entry.runnerKind === backend) entry.adapter.invalidateModels?.();
  }
}

const modelUpdateRevisions = new Map<string, string>();
const updatedRouterModels = createCliRouterModelRefresher();

/** Also observes terminal updates made outside this server, before reusing models. */
export function refreshUpdatedAgentModels(): Promise<void> {
  let updates;
  try { updates = readAgentUpdates(); } catch { return Promise.resolve(); }
  let changed = false;
  for (const update of updates) {
    const revision = update.finished_at ?? update.started_at;
    if (update.status !== 'success' || modelUpdateRevisions.get(update.backend) === revision) continue;
    modelUpdateRevisions.set(update.backend, revision);
    invalidateAgentModels(update.backend);
    changed = true;
  }
  return changed ? updatedRouterModels.refresh() : Promise.resolve();
}
