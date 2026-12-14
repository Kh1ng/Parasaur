/**
 * Manager chat backend selection: a global default plus optional per-profile
 * overrides. This is a WebUI-only preference (which backend answers manager
 * chat), not part of GAH's own dispatch config -- deliberately kept out of
 * config.toml/the Rust side. Follows the same local-JSON-file pattern as
 * coordinatorIdentity.ts.
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { preserveCorruptFile, writeFileAtomic } from '../atomicFile.js';
import { DEFAULT_BACKEND_ID } from './registry.js';
import { effectivePermissionMode, type HelperRoutePreference, type ChatSessionSummary, type ManagerChatPermissionMode, type ProjectPermissionPolicy } from '@git-agent-harness/contracts';
import { parsePermissionMode } from './permissionPolicy.js';

export interface ManagerChatSettings {
  defaultBackend: string;
  profileOverrides: Record<string, string>;
  /** Last model the user picked per "profile:backendId" pair. The ACP
   * connection itself only remembers this in memory (ProfileConnection.
   * currentModelId) -- if that connection is ever recreated (crash, quota
   * error, server restart), a fresh session reverts to the backend's own
   * default. This survives that. */
  modelOverrides: Record<string, string>;
  /** Last ACP-advertised thought level picked per profile/backend. */
  reasoningEffortOverrides: Record<string, string>;
  helperRoutes: HelperRoutePreference[];
  /** Global default chat mode. Legacy 'ask'/'bypass' (issue #1382) read as
   * supervised/auto; anything unrecognized reads as supervised. */
  permissionMode: ManagerChatPermissionMode;
  /** Per-project default and ceiling. A malformed entry reads as a
   * supervised ceiling, never as no ceiling. */
  projectPermissions: Record<string, ProjectPermissionPolicy>;
  /** Set when the stored policy could not be read: every chat then runs
   * supervised until the owner saves a policy change. Persisted, so moving
   * a corrupt file aside does not quietly restore stored chat modes. */
  policyUnavailable?: boolean;
  /** The stored mode was the old 'bypass', now read as Auto. Cleared when
   * the owner dismisses the notice or saves a mode. */
  legacyBypassNotice?: boolean;
  /** Increments on every policy change; writes must name the revision they
   * read, so a stale Settings tab cannot undo a newer change. */
  policyRevision: number;
  /** Who changed the policy, from what, to what. Written atomically with
   * the change; the newest POLICY_AUDIT_LIMIT records are kept. */
  policyAudit: PolicyAuditRecord[];
  quotaRoutes?: Record<string, { backend: string; backendInstance: string | null; model: string | null; original: NonNullable<ChatSessionSummary['quotaHandoff']> }>;
}

export interface PolicyAuditRecord {
  at: string;
  actor: 'owner' | 'device';
  deviceId?: string;
  /** Where the change came from: 'gah setup', or the HTTP client's address. */
  origin?: string;
  /** 'permissionMode', or `project:<profile>:default|ceiling`. */
  field: string;
  from: ManagerChatPermissionMode | null;
  to: ManagerChatPermissionMode | null;
}

export const POLICY_AUDIT_LIMIT = 200;

function settingsPath(): string {
  return process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH || resolve(process.cwd(), 'config/manager-chat-settings.json');
}

function defaults(): ManagerChatSettings {
  return {
    defaultBackend: DEFAULT_BACKEND_ID,
    profileOverrides: {},
    modelOverrides: {},
    reasoningEffortOverrides: {},
    helperRoutes: [],
    permissionMode: 'supervised',
    projectPermissions: {},
    policyRevision: 0,
    policyAudit: []
  };
}

export function readSettings(): ManagerChatSettings {
  const path = settingsPath();
  if (!existsSync(path)) {
    if (!existsSync(presenceMarker())) return defaults();
    console.error(`error: manager chat settings ${path} are missing; every chat asks for each action until the owner reviews the permission policy.`);
    return { ...defaults(), policyUnavailable: true };
  }
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SyntaxError('settings are not a JSON object');
    const projectPermissions = data.projectPermissions === undefined ? {} : parseProjectPermissions(data.projectPermissions);
    return {
      defaultBackend: typeof data.defaultBackend === 'string' ? data.defaultBackend : DEFAULT_BACKEND_ID,
      profileOverrides: typeof data.profileOverrides === 'object' && data.profileOverrides ? data.profileOverrides : {},
      modelOverrides: typeof data.modelOverrides === 'object' && data.modelOverrides ? data.modelOverrides : {},
      reasoningEffortOverrides:
        typeof data.reasoningEffortOverrides === 'object' && data.reasoningEffortOverrides
          ? data.reasoningEffortOverrides
          : {},
      quotaRoutes: data.quotaRoutes ?? {},
      helperRoutes: Array.isArray(data.helperRoutes) ? data.helperRoutes.filter(validHelperRoute) : [],
      permissionMode: parsePermissionMode(data.permissionMode) ?? 'supervised',
      projectPermissions: projectPermissions ?? {},
      ...(data.policyUnavailable === true || !projectPermissions ? { policyUnavailable: true } : {}),
      ...(data.permissionMode === 'bypass' || data.legacyBypassNotice === true ? { legacyBypassNotice: true } : {}),
      policyRevision: Number.isSafeInteger(data.policyRevision) && data.policyRevision >= 0 ? data.policyRevision : 0,
      policyAudit: Array.isArray(data.policyAudit) ? data.policyAudit.slice(-POLICY_AUDIT_LIMIT) : []
    };
  } catch (error) {
    // Every default is the conservative choice, so manager chat keeps
    // working, and policyUnavailable holds every chat at supervised. Corrupt
    // contents are moved aside once for recovery and replaced by defaults
    // that keep the flag; a failed read leaves the file alone and fails
    // closed again on the next read.
    const unavailable = { ...defaults(), policyUnavailable: true };
    const preserved = (error as NodeJS.ErrnoException).code ? null : preserveCorruptFile(path);
    if (preserved) writeSettings(unavailable);
    console.error(`error: manager chat settings ${path} are unreadable; every chat asks for each action until the owner saves the permission policy${preserved ? `; moved the file to ${preserved}` : ''}.`);
    return unavailable;
  }
}

/** One project's policy, ignoring inherited object keys ('constructor'). */
export function projectPolicy(settings: ManagerChatSettings, profile: string): ProjectPermissionPolicy | undefined {
  return Object.hasOwn(settings.projectPermissions, profile) ? settings.projectPermissions[profile] : undefined;
}

/** A chat's mode under these settings: supervised while the policy is
 * unavailable, else chat > project default > global, capped by the ceiling. */
export function chatModeFromSettings(settings: ManagerChatSettings, profile: string, chat: ManagerChatPermissionMode | null | undefined): ManagerChatPermissionMode {
  return settings.policyUnavailable ? 'supervised' : effectivePermissionMode(chat, projectPolicy(settings, profile), settings.permissionMode);
}

/** A project key that is safe as an own property name. */
export function validProjectKey(value: unknown): value is string {
  return boundedText(value, 128) && value !== '__proto__' && value !== 'constructor' && value !== 'prototype';
}

/** Validates stored project policies. Null when `value` is not an object
 * keyed by valid project names: the policy is then unavailable. A malformed
 * entry, or an unknown mode in it, fails closed to a supervised ceiling. */
export function parseProjectPermissions(value: unknown): Record<string, ProjectPermissionPolicy> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const policies: Record<string, ProjectPermissionPolicy> = {};
  for (const [profile, raw] of Object.entries(value)) {
    if (!validProjectKey(profile)) return null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      policies[profile] = { ceiling: 'supervised' };
      continue;
    }
    const policy: ProjectPermissionPolicy = {};
    let unknown = false;
    for (const key of ['default', 'ceiling'] as const) {
      const stored = (raw as Record<string, unknown>)[key];
      if (stored === undefined || stored === null) continue;
      const mode = parsePermissionMode(stored);
      if (mode) policy[key] = mode;
      else unknown = true;
    }
    // Any unrecognised value caps the whole entry, whichever field it was.
    policies[profile] = unknown ? { default: 'supervised', ceiling: 'supervised' } : policy;
  }
  return policies;
}

function boundedId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
}

function boundedText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\0-\x1f\x7f]/.test(value);
}

export function validHelperRoute(value: unknown): value is HelperRoutePreference {
  if (!value || typeof value !== 'object') return false;
  const route = value as Partial<HelperRoutePreference>;
  return boundedText(route.profile, 128) && boundedId(route.sourceBackend)
    && (route.sourceBackendInstance === null || boundedId(route.sourceBackendInstance))
    && typeof route.enabled === 'boolean' && boundedId(route.backend)
    && (route.backendInstance === null || boundedId(route.backendInstance))
    && (route.model === null || boundedText(route.model, 256));
}

export function helperRouteFor(profile: string, backend: string, backendInstance: string | null): HelperRoutePreference | undefined {
  return readSettings().helperRoutes.find(route => route.profile === profile && route.sourceBackend === backend
    && route.sourceBackendInstance === backendInstance);
}

/** Marks that a settings file has existed here, so a later missing file
 * reads as a lost policy instead of a fresh install. */
function presenceMarker(): string {
  return `${settingsPath()}.present`;
}

export function writeSettings(settings: ManagerChatSettings): void {
  if (!existsSync(presenceMarker())) writeFileAtomic(presenceMarker(), 'A manager chat settings file has been written here; if it goes missing, every chat asks for each action.\n');
  writeFileAtomic(settingsPath(), JSON.stringify(settings, null, 2));
}

export function backendForProfile(profile: string): string {
  const settings = readSettings();
  return quotaRouteForProfile(profile)?.backend ?? settings.profileOverrides[profile] ?? settings.defaultBackend;
}

/** Select the backend for one project's interactive default conversation. */
export function setBackendForProfile(profile: string, backendId: string): void {
  const settings = readSettings();
  settings.profileOverrides[profile] = backendId;
  delete settings.quotaRoutes?.[profile];
  writeSettings(settings);
}

function modelOverrideKey(profile: string, backendId: string): string {
  return `${profile}:${backendId}`;
}

export function modelOverrideForProfile(profile: string, backendId: string): string | undefined {
  return readSettings().modelOverrides[modelOverrideKey(profile, backendId)];
}

export function setModelOverrideForProfile(profile: string, backendId: string, modelId: string | null): void {
  const settings = readSettings();
  if (modelId === null) delete settings.modelOverrides[modelOverrideKey(profile, backendId)];
  else settings.modelOverrides[modelOverrideKey(profile, backendId)] = modelId;
  delete settings.quotaRoutes?.[profile];
  writeSettings(settings);
}

export function reasoningEffortOverrideForProfile(profile: string, backendId: string): string | undefined {
  return readSettings().reasoningEffortOverrides[modelOverrideKey(profile, backendId)];
}

export function setReasoningEffortOverrideForProfile(profile: string, backendId: string, effortId: string | null): void {
  const settings = readSettings();
  if (effortId === null) delete settings.reasoningEffortOverrides[modelOverrideKey(profile, backendId)];
  else settings.reasoningEffortOverrides[modelOverrideKey(profile, backendId)] = effortId;
  delete settings.quotaRoutes?.[profile];
  writeSettings(settings);
}

/** A default conversation keeps its chosen account without changing operator preferences. */
export function quotaRouteForProfile(profile: string) {
  const settings = readSettings();
  const route = settings.quotaRoutes?.[profile];
  if (route?.original.resetAt != null && route.original.resetAt <= Date.now()) {
    delete settings.quotaRoutes?.[profile];
    writeSettings(settings);
    return undefined;
  }
  return route;
}
export function setQuotaRouteForProfile(profile: string, route: NonNullable<ManagerChatSettings['quotaRoutes']>[string]) {
  const settings = readSettings();
  settings.quotaRoutes = { ...settings.quotaRoutes, [profile]: route };
  writeSettings(settings);
}
