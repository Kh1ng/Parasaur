import { lstatSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { PERMISSION_MODES, permissionModeRank, type ManagerChatPermissionMode } from '@git-agent-harness/contracts';

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + path.sep);
}

const MAX_SYMLINK_HOPS = 40;

/** Where `target` physically lands, walked one component at a time from
 * the physical directory `from` the way the kernel does: a symlink is
 * followed before the next component, so `link/..` climbs from the link's
 * target, not from the link's own directory. Past the first missing
 * component the rest is new, so it is appended as-is; a `..` there, a
 * symlink loop, or an unreadable component returns null. POSIX paths only. */
function physicalPath(target: string, from: string, hops = { count: 0 }): string | null {
  let current = path.isAbsolute(target) ? path.sep : from;
  let missing = false;
  for (const part of target.split(path.sep)) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (missing) return null;
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    if (!missing) {
      let stat;
      try {
        stat = lstatSync(next);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      }
      if (!stat) {
        missing = true;
      } else if (stat.isSymbolicLink()) {
        if (++hops.count > MAX_SYMLINK_HOPS) return null;
        const linked = physicalPath(readlinkSync(next), current, hops);
        if (linked === null) return null;
        current = linked;
        continue;
      }
    }
    current = next;
  }
  return current;
}

/** Whether `target` (absolute, or relative to `cwd`) physically lands inside
 * `cwd`. Both are walked on the filesystem, so a symlinked cwd (macOS
 * /var -> /private/var) still matches, and neither a symlink nor a `..`
 * after one can escape. Anything that cannot be walked is outside. */
export function isInsideWorkingDirectory(target: string, cwd: string): boolean {
  return physicalRelative(target, cwd) !== null;
}

/** `target`'s physical path relative to the physical `cwd`, or null when it
 * lands outside or cannot be walked. */
function physicalRelative(target: string, cwd: string): string | null {
  const realCwd = physicalPath(cwd, path.sep);
  const realTarget = realCwd === null ? null : physicalPath(target, realCwd);
  return realCwd !== null && realTarget !== null && isInside(realTarget, realCwd) ? path.relative(realCwd, realTarget) : null;
}

/** Path components that hold git metadata or an agent's own settings, which
 * can carry hooks, allow rules, or programs to run. Never approved unasked. */
const PROTECTED_COMPONENTS = new Set(['.git', '.claude', '.codex', '.vibe', '.gemini', '.agy', '.agent', '.agents', '.mcp.json']);

/** Inside `worktree` and outside every protected component, compared
 * case-insensitively on the physical path (macOS volumes ignore case). */
function ordinaryInside(target: string, worktree: string): boolean {
  const relative = physicalRelative(target, worktree);
  return relative !== null && !relative.split(path.sep).some((part) => PROTECTED_COMPONENTS.has(part.toLowerCase()));
}

/** One backend permission request, as the adapters hand it to the manager. */
export interface PermissionAsk {
  title: string;
  options: { optionId: string; name: string; kind: string }[];
  locations: string[];
  /** ACP ToolKind ('read', 'edit', 'execute', ...) when the backend sent one. */
  kind?: string | null;
  /** The backend's raw tool input (ACP rawInput). Classified, never logged. */
  rawInput?: unknown;
}

/** File kinds Auto-accept edits may approve: their effect is confined to
 * the checked locations. Delete and move always ask, since a backend may
 * name its destination in a field this policy does not know. */
const PATH_KINDS = new Set(['read', 'edit', 'search']);
/** rawInput keys that name a file or directory the tool acts on. */
const PATH_KEYS = ['path', 'file_path', 'filePath', 'notebook_path', 'cwd', 'destination', 'target', 'old_path', 'new_path'];

/** One allow-listed program: its bare short flags (combinable), its exact
 * long flags, and flags that take a value matching a pattern (attached or
 * next word). Any other flag asks. Every other word is an operand and must
 * be an ordinary path inside the worktree. */
interface CommandRule { short?: string; long?: string[]; valued?: Record<string, RegExp> }
const COUNT = /^\+?\d{1,6}$/;
/** The 'auto' mode's whole command allow-list: read-only forms only. Not on
 * it: build and test runners (they run worktree code), `git add` (clean
 * filters, writes the external git directory), `git diff`/`show`/`log -p`
 * (external diff and textconv drivers), `git commit` (hooks), `find`, and
 * `tail -f`. */
const SAFE_COMMANDS: Record<string, CommandRule> = {
  ls: { short: 'laAhR1trSdF' },
  cat: { short: 'nbsAE' },
  head: { short: 'q', valued: { '-n': COUNT, '-c': COUNT } },
  tail: { short: 'q', valued: { '-n': COUNT, '-c': COUNT } },
  wc: { short: 'lwcm' },
  pwd: {},
  echo: { short: 'n' },
  grep: { short: 'rRnilvwcHhIEFsoqxL', valued: { '-m': COUNT, '-A': COUNT, '-B': COUNT, '-C': COUNT } },
  rg: { short: 'nliIwvcFSsH', long: ['--files', '--hidden', '--fixed-strings', '--ignore-case', '--line-number', '--count', '--files-with-matches', '--no-heading'], valued: { '-m': COUNT, '-A': COUNT, '-B': COUNT, '-C': COUNT } },
  diff: { short: 'uqrNwbB' }
};
/** git subcommands that read without running a configured driver, by flag.
 * They still read the owner's own git config (core.fsmonitor), which the
 * agent cannot reach: every path under .git asks. */
const SAFE_GIT: Record<string, CommandRule> = {
  status: { short: 'sb', long: ['--short', '--porcelain', '--branch'] },
  log: { long: ['--oneline', '--name-only', '--name-status', '--decorate', '--no-color'], valued: { '-n': COUNT, '--max-count': COUNT } },
  'ls-files': { short: 'mdoc', long: ['--others', '--modified', '--cached', '--exclude-standard'] },
  'rev-parse': { long: ['--show-toplevel', '--abbrev-ref', '--short', '--verify'] }
};
const SHELLS = new Set(['sh', 'bash', 'zsh']);
const MAX_COMMAND_CHARS = 4096;
const MAX_ARGS = 64;

/** Who asked for something: the owner, or anyone else (a paired device, a
 * GitLab identity, a trusted-LAN browser, a Telegram chat operator). */
export type PermissionActor = { kind: 'owner' } | { kind: 'device'; id: string };

/** A permission answer a non-owner may give: it covers this one request.
 * Anything else (allow_always, a backend mode switch) persists. */
export function oneTimeAnswer(kind: string | undefined): boolean {
  return kind === 'allow_once' || kind === 'reject_once';
}

/** A stored or requested mode; legacy 'ask'/'bypass' map to their
 * successors. Null for anything else, which callers treat fail-closed. */
export function parsePermissionMode(value: unknown): ManagerChatPermissionMode | null {
  if (value === 'ask') return 'supervised';
  // The old bypass still asked for pushes, network, anything outside the
  // worktree, and chats without one: Auto keeps that. Full access is only
  // ever an explicit owner choice.
  if (value === 'bypass') return 'auto';
  return (PERMISSION_MODES as readonly unknown[]).includes(value) ? value as ManagerChatPermissionMode : null;
}

/** Who may move a chat from `before` to `after`. Only the owner (the
 * principal that may set the global default) may raise a chat's mode or
 * pin it at its inherited level; anyone else may only lower it; nobody may
 * exceed the project ceiling. */
export function authorizeModeChange(
  principal: PermissionActor['kind'],
  before: ManagerChatPermissionMode,
  after: ManagerChatPermissionMode,
  ceiling: ManagerChatPermissionMode
): 'ok' | 'owner_required' | 'above_ceiling' {
  if (permissionModeRank(after) > permissionModeRank(ceiling)) return 'above_ceiling';
  if (principal !== 'owner' && permissionModeRank(after) >= permissionModeRank(before)) return 'owner_required';
  return 'ok';
}

/**
 * The option a permission mode picks without asking, or null to ask the
 * human. Only allow_once is ever chosen. Below full access, nothing runs
 * unasked without a session worktree or on Windows (the path walker is
 * POSIX only), and every location, path argument, and command operand must
 * physically resolve inside the worktree, outside .git and agent settings.
 * Anything unclassifiable asks.
 */
export function autoApprovedOption(mode: ManagerChatPermissionMode, request: PermissionAsk, worktree: string | undefined, platform: NodeJS.Platform = process.platform): string | null {
  const allow = request.options.find((option) => option.kind === 'allow_once');
  if (!allow) return null;
  if (mode === 'full-access') return allow.optionId;
  if ((mode !== 'auto-edits' && mode !== 'auto') || platform === 'win32' || !worktree || !path.isAbsolute(worktree)) return null;
  const inside = (target: string) => target.length <= 1024 && ordinaryInside(target, worktree);
  if (!request.locations.every(inside)) return null;
  const input = request.rawInput && typeof request.rawInput === 'object' ? request.rawInput as Record<string, unknown> : {};
  for (const key of PATH_KEYS) {
    const value = input[key];
    if (value !== undefined && (typeof value !== 'string' || !inside(value))) return null;
  }
  if (request.kind && PATH_KINDS.has(request.kind)) return request.locations.length > 0 ? allow.optionId : null;
  if (mode === 'auto' && request.kind === 'execute') {
    const argv = commandArgv(input.command);
    return argv && safeCommand(argv, inside) ? allow.optionId : null;
  }
  return null;
}

/** argv for a command given as a string or an argv array; an argv of
 * `sh -c <script>` is unwrapped once. Null when it cannot be split safely. */
function commandArgv(command: unknown): string[] | null {
  if (typeof command === 'string') return splitCommand(command);
  if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === 'string')) return null;
  const [program, flag, script, ...rest] = command as string[];
  if (SHELLS.has(path.basename(program)) && (flag === '-c' || flag === '-lc') && script !== undefined && rest.length === 0) {
    return splitCommand(script);
  }
  return command as string[];
}

/** Splits one simple command on blanks, with plain single or double quotes.
 * Null for anything a shell would treat specially (chaining, pipes,
 * redirection, substitution, globbing, escapes). */
function splitCommand(script: string): string[] | null {
  const argv: string[] = [];
  let current: string | null = null;
  let quote: string | null = null;
  for (const char of script) {
    if (quote) {
      if (char === quote) quote = null;
      else if (quote === '"' && /[$`\\!]/.test(char)) return null;
      else current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      current ??= '';
    } else if (char === ' ' || char === '\t') {
      if (current !== null) argv.push(current);
      current = null;
    } else if (/[;&|<>()$`\\*?[\]{}~!#\n\r]/.test(char)) {
      return null;
    } else {
      current = (current ?? '') + char;
    }
  }
  if (quote) return null;
  if (current !== null) argv.push(current);
  return argv.length > 0 ? argv : null;
}

/** Deny by default: a bare allow-listed program, only its listed flags, and
 * operands that are ordinary paths inside the worktree. */
function safeCommand(argv: string[], inside: (target: string) => boolean): boolean {
  if (argv.length > MAX_ARGS || argv.join(' ').length > MAX_COMMAND_CHARS) return false;
  const [program, ...args] = argv;
  if (program === 'git') {
    const rule = Object.hasOwn(SAFE_GIT, args[0] ?? '') ? SAFE_GIT[args[0]] : undefined;
    // Pathspec magic (`:(top)`, `:!x`) is not a plain path.
    return !!rule && args.slice(1).every((arg) => !arg.startsWith(':')) && argsAllowed(rule, args.slice(1), inside);
  }
  const rule = Object.hasOwn(SAFE_COMMANDS, program) ? SAFE_COMMANDS[program] : undefined;
  return !!rule && argsAllowed(rule, args, inside);
}

function argsAllowed(rule: CommandRule, args: string[], inside: (target: string) => boolean): boolean {
  let operandsOnly = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (operandsOnly || !arg.startsWith('-') || arg === '-') {
      if (!inside(arg)) return false;
      continue;
    }
    if (arg === '--') { operandsOnly = true; continue; }
    if (rule.long?.includes(arg)) continue;
    const valued = Object.entries(rule.valued ?? {}).find(([flag]) => arg === flag || (arg.startsWith(flag) && !flag.startsWith('--')) || arg.startsWith(`${flag}=`));
    if (valued) {
      const [flag, pattern] = valued;
      const value = arg === flag ? args[++index] : arg.slice(flag.length).replace(/^=/, '');
      if (value === undefined || !pattern.test(value)) return false;
      continue;
    }
    if (arg.startsWith('--') || ![...arg.slice(1)].every((letter) => rule.short?.includes(letter))) return false;
  }
  return true;
}
