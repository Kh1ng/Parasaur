/**
 * Declarative workspace configuration (`.parasaur/workspace.yaml` with drop-in
 * `orca.yaml` fallback), safe shared dependency symlinks, per-project hook
 * execution policies, and bounded hook execution.
 */
import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  WORKSPACE_HOOK_POLICIES,
  type WorkspaceConfigSummary,
  type WorkspaceHookPolicy,
  type WorkspaceHookRunResult,
  type WorkspaceScript
} from '@git-agent-harness/contracts';
import { terminalEnv } from './terminals.js';

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_SHARED_PATHS = 32;
const MAX_HOOK_COMMANDS = 16;
const MAX_SCRIPTS = 24;
const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_HOOK_TIMEOUT_MS = 120_000;

const BLOCKED_SHARED_PATTERNS = [
  /^\.git(\/|$)/i,
  /(^|\/)\.env(\.|$)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)(\.|$)/i,
  /(^|\/)(credentials|secrets?)(\.|\/|$)/i,
  /(^|\/)\.(npmrc|netrc|pypirc|aws|ssh)(\/|$)/i
];

export interface ParsedWorkspaceConfig {
  sourceFile: string | null;
  shared: string[];
  setup: string[];
  archive: string[];
  scripts: WorkspaceScript[];
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Validates a relative `shared` path so it can never escape the repo or link secrets. */
export function isSafeSharedPath(rawPath: string): boolean {
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized || normalized.length > 256) return false;
  if (/[\x00-\x1f\x7f]/.test(normalized)) return false;
  if (isAbsolute(normalized) || normalized.startsWith('/') || normalized.startsWith('~')) return false;
  const parts = normalized.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  for (const pattern of BLOCKED_SHARED_PATTERNS) {
    if (pattern.test(normalized)) return false;
  }
  return true;
}

/**
 * Parses a bounded YAML subset covering Orca's `orca.yaml` and Parasaur's
 * `.parasaur/workspace.yaml`:
 * - `shared:` list of relative paths
 * - `setup:` string or list of shell commands
 * - `archive:` string or list of shell commands
 * - `scripts:` map (`name: command`) or list of `{ name, command }`
 */
export function parseWorkspaceYaml(content: string, sourceFile: string | null = null): ParsedWorkspaceConfig {
  const result: ParsedWorkspaceConfig = {
    sourceFile,
    shared: [],
    setup: [],
    archive: [],
    scripts: []
  };
  if (Buffer.byteLength(content, 'utf8') > MAX_CONFIG_BYTES) return result;

  type Section = 'shared' | 'setup' | 'archive' | 'scripts' | null;
  let section: Section = null;
  let pendingScriptName: string | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      pendingScriptName = null;
      const topMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!topMatch) {
        section = null;
        continue;
      }
      const key = topMatch[1].toLowerCase();
      const rest = topMatch[2].trim();
      if (key === 'shared' || key === 'setup' || key === 'archive' || key === 'scripts') {
        section = key;
        if (rest && rest !== '|' && rest !== '>') {
          const val = unquoteYaml(rest);
          if (key === 'setup' && val && result.setup.length < MAX_HOOK_COMMANDS) result.setup.push(val);
          else if (key === 'archive' && val && result.archive.length < MAX_HOOK_COMMANDS) result.archive.push(val);
          else if (key === 'shared' && isSafeSharedPath(val) && result.shared.length < MAX_SHARED_PATHS) result.shared.push(val);
        }
      } else {
        section = null;
      }
      continue;
    }

    if (!section) continue;

    if (section === 'shared') {
      const item = /^-\s+(.+)$/.exec(trimmed);
      if (item && result.shared.length < MAX_SHARED_PATHS) {
        const val = unquoteYaml(item[1]).replace(/\\/g, '/').replace(/\/+$/, '');
        if (isSafeSharedPath(val) && !result.shared.includes(val)) result.shared.push(val);
      }
    } else if (section === 'setup' || section === 'archive') {
      const target = section === 'setup' ? result.setup : result.archive;
      if (target.length >= MAX_HOOK_COMMANDS) continue;
      const item = /^-\s+(.+)$/.exec(trimmed);
      const val = unquoteYaml(item ? item[1] : trimmed);
      if (val) target.push(val);
    } else if (section === 'scripts') {
      if (result.scripts.length >= MAX_SCRIPTS) continue;
      const listName = /^-\s+name\s*:\s*(.+)$/i.exec(trimmed);
      if (listName) {
        pendingScriptName = unquoteYaml(listName[1]);
        continue;
      }
      const listCmd = /^command\s*:\s*(.+)$/i.exec(trimmed);
      if (listCmd && pendingScriptName) {
        const cmd = unquoteYaml(listCmd[1]);
        if (cmd) result.scripts.push({ name: pendingScriptName.slice(0, 64), command: cmd.slice(0, 512) });
        pendingScriptName = null;
        continue;
      }
      const mapEntry = /^([a-zA-Z0-9_.:/-]+)\s*:\s*(.+)$/.exec(trimmed);
      if (mapEntry && !trimmed.startsWith('-')) {
        const name = unquoteYaml(mapEntry[1]).slice(0, 64);
        const command = unquoteYaml(mapEntry[2]).slice(0, 512);
        if (name && command) result.scripts.push({ name, command });
      }
    }
  }
  return result;
}

/** Loads `.parasaur/workspace.yaml` (preferred) or `orca.yaml` (fallback) from `repoPath`. */
export function loadRepoWorkspaceConfig(repoPath: string): ParsedWorkspaceConfig {
  const candidates = ['.parasaur/workspace.yaml', '.parasaur/workspace.yml', 'orca.yaml', 'orca.yml'];
  for (const rel of candidates) {
    const full = join(repoPath, rel);
    if (!existsSync(full)) continue;
    try {
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) continue;
      return parseWorkspaceYaml(readFileSync(full, 'utf8'), rel);
    } catch {
      continue;
    }
  }
  return { sourceFile: null, shared: [], setup: [], archive: [], scripts: [] };
}

/**
 * Symlinks validated `shared` paths from `mainRepoPath` into `worktreePath`.
 * Never escapes `mainRepoPath`, never links sensitive paths, and never
 * overwrites an existing file/directory in the worktree.
 */
export function linkSharedPaths(mainRepoPath: string, worktreePath: string, sharedPaths: readonly string[]): string[] {
  if (sharedPaths.length === 0) return [];
  let realRepo: string;
  let realWorktree: string;
  try {
    realRepo = realpathSync(mainRepoPath);
    realWorktree = realpathSync(worktreePath);
  } catch {
    return [];
  }
  const linked: string[] = [];
  for (const raw of sharedPaths.slice(0, MAX_SHARED_PATHS)) {
    if (!isSafeSharedPath(raw)) continue;
    const normalized = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const sourceCandidate = resolve(realRepo, normalized);
    if (!existsSync(sourceCandidate)) continue;
    let realSource: string;
    try {
      realSource = realpathSync(sourceCandidate);
    } catch {
      continue;
    }
    const relFromRepo = relative(realRepo, realSource);
    if (!relFromRepo || relFromRepo.startsWith('..') || isAbsolute(relFromRepo)) continue;

    const target = resolve(realWorktree, normalized);
    const relFromWt = relative(realWorktree, target);
    if (!relFromWt || relFromWt.startsWith('..') || isAbsolute(relFromWt)) continue;
    if (existsSync(target)) continue;
    try {
      // Also check lstat in case of a dangling symlink already present
      lstatSync(target);
      continue;
    } catch {
      // Does not exist — safe to create.
    }
    try {
      mkdirSync(dirname(target), { recursive: true });
      const type = lstatSync(realSource).isDirectory() ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
      symlinkSync(realSource, target, type);
      linked.push(normalized);
    } catch {
      continue;
    }
  }
  return linked;
}

// Per-project hook policy store (owner-controlled, outside the repository).
function hookPolicyPath(): string {
  if (process.env.PARASAUR_WORKSPACE_HOOKS_PATH) return process.env.PARASAUR_WORKSPACE_HOOKS_PATH;
  const base = process.env.XDG_STATE_HOME
    ? resolve(process.env.XDG_STATE_HOME, 'gah')
    : process.env.HOME
      ? resolve(process.env.HOME, '.local', 'state', 'gah')
      : resolve(process.cwd(), 'config');
  return join(base, 'workspace-hooks.json');
}

function readHookPolicies(): Record<string, WorkspaceHookPolicy> {
  const path = hookPolicyPath();
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, WorkspaceHookPolicy> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && (WORKSPACE_HOOK_POLICIES as readonly string[]).includes(v)) {
        out[k] = v as WorkspaceHookPolicy;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function getWorkspaceHookPolicy(profile: string): WorkspaceHookPolicy {
  return readHookPolicies()[profile] ?? 'ask';
}

export function setWorkspaceHookPolicy(profile: string, policy: WorkspaceHookPolicy): WorkspaceHookPolicy {
  if (!(WORKSPACE_HOOK_POLICIES as readonly string[]).includes(policy)) {
    throw new Error(`Invalid workspace hook policy '${String(policy)}'`);
  }
  const path = hookPolicyPath();
  mkdirSync(dirname(path), { recursive: true });
  const current = readHookPolicies();
  current[profile] = policy;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return policy;
}

export function getWorkspaceConfigSummary(profile: string, repoPath: string): WorkspaceConfigSummary {
  const parsed = loadRepoWorkspaceConfig(repoPath);
  return {
    ...parsed,
    policy: getWorkspaceHookPolicy(profile)
  };
}

/**
 * Executes workspace lifecycle commands sequentially inside `cwd` under the
 * sanitized `terminalEnv()` (no coordinator tokens or provider secrets) with
 * bounded timeout and output capture.
 */
export async function runWorkspaceHook(
  kind: 'setup' | 'archive',
  cwd: string,
  commands: readonly string[],
  options: { timeoutMs?: number } = {}
): Promise<WorkspaceHookRunResult> {
  const ranAt = new Date().toISOString();
  if (commands.length === 0) {
    return { kind, status: 'skipped', exitCode: 0, output: '', ranAt };
  }
  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS, 300_000);
  const env = terminalEnv();
  const chunks: string[] = [];
  let totalBytes = 0;
  let truncated = false;

  const append = (text: string) => {
    if (truncated) return;
    const len = Buffer.byteLength(text, 'utf8');
    if (totalBytes + len > MAX_HOOK_OUTPUT_BYTES) {
      const remaining = Math.max(0, MAX_HOOK_OUTPUT_BYTES - totalBytes);
      chunks.push(Buffer.from(text, 'utf8').subarray(0, remaining).toString('utf8'));
      chunks.push('\n[output truncated]');
      totalBytes = MAX_HOOK_OUTPUT_BYTES;
      truncated = true;
    } else {
      chunks.push(text);
      totalBytes += len;
    }
  };

  for (const cmd of commands.slice(0, MAX_HOOK_COMMANDS)) {
    append(`$ ${cmd}\n`);
    const exitCode = await new Promise<number | null>((resolveExit) => {
      const shell = process.platform === 'win32' ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh';
      const args = process.platform === 'win32' ? ['/c', cmd] : ['-c', cmd];
      const child = spawn(shell, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let finished = false;
      const timer = setTimeout(() => {
        if (!finished) {
          append(`\n[hook timed out after ${timeoutMs}ms]\n`);
          child.kill('SIGKILL');
        }
      }, timeoutMs);
      timer.unref?.();
      child.stdout.on('data', (buf: Buffer) => append(buf.toString('utf8')));
      child.stderr.on('data', (buf: Buffer) => append(buf.toString('utf8')));
      child.once('error', (err) => {
        clearTimeout(timer);
        if (!finished) {
          finished = true;
          append(`Error: ${err.message}\n`);
          resolveExit(1);
        }
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (!finished) {
          finished = true;
          resolveExit(code);
        }
      });
    });
    if (exitCode !== 0) {
      return { kind, status: 'failed', exitCode, output: chunks.join(''), ranAt };
    }
  }
  return { kind, status: 'succeeded', exitCode: 0, output: chunks.join(''), ranAt };
}

export function workspaceDirSep(): string {
  return sep;
}
