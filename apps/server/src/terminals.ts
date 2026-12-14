/** Integrated terminals: one PTY shell per chat session workspace on this
 * node, streamed to the owner sockets attached to it. The shell outlives its
 * sockets so a reconnecting client gets its retained output back; it ends on
 * close, archive of its session, idle timeout, or server shutdown. */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { ServerMessage } from '@git-agent-harness/contracts';
import { GAHError } from '@git-agent-harness/shared';

/** Retained output per terminal. ponytail: trimmed by characters, so a
 * replay can start mid escape sequence; xterm recovers on the next one. */
export const SCROLLBACK_LIMIT = 512 * 1024;
/** Each terminal is a live shell; cap them like other process-starting routes. */
export const TERMINAL_LIMIT = 16;
/** UTF-8 bytes per terminal.input message; large enough for any paste. */
export const INPUT_LIMIT = 64 * 1024;
/** A socket with this much unsent output is detached instead of queued
 * further; it reattaches and catches up from the scrollback. */
const SLOW_CLIENT_BYTES = 1024 * 1024;

/** The part of node-pty this module uses. Declared here, not imported:
 * node-pty is optional, and a host without it must still typecheck. */
interface Pty {
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}
interface PtyModule {
  spawn(file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }): Pty;
}

export type TerminalMessage = Extract<ServerMessage, { type: 'terminal.output' | 'terminal.exited' | 'terminal.detached' }>;
/** One attached socket. Identity is the object, so a socket attaches once. */
export interface TerminalClient {
  send(message: TerminalMessage): void;
  /** Bytes queued on the transport and not yet sent. */
  buffered(): number;
}

interface Terminal {
  id: string;
  key: string;
  pty: Pty;
  chunks: string[];
  length: number;
  clients: Set<TerminalClient>;
  /** Set once a kill is sent; the slot stays taken until the process exits. */
  closing: boolean;
  timers: { kill?: NodeJS.Timeout; idle?: NodeJS.Timeout };
  exited: Promise<void>;
}

/** Runtime and locale only. No forge or provider tokens, no SSH agent, no
 * proxy URLs (they can carry credentials), no gateway key: the agent
 * allow-list in childEnv.ts passes all of those and is not reused here. */
const ENV_NAMES = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'TZ', 'LANG', 'LANGUAGE',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERNAME', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES'
]);

export function terminalEnv(parent: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parent)) {
    const key = platform === 'win32' ? name.toUpperCase() : name;
    if (value !== undefined && (ENV_NAMES.has(key) || key.startsWith('LC_'))) env[name] = value;
  }
  return { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
}

function defaultShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: process.env.COMSPEC || 'cmd.exe', args: [] };
  return { file: process.env.SHELL || '/bin/sh', args: ['-l'] };
}

let ptyModule: { module: PtyModule } | { reason: string } | undefined;
/** Loaded on first use and remembered: node-pty is optional, and a host
 * without its native addon (a Linux release runtime) loses only terminals. */
export function loadPty(): PtyModule | null {
  ptyModule ??= (() => {
    let module: PtyModule;
    try { module = createRequire(import.meta.url)('node-pty') as PtyModule; }
    catch { return { reason: 'node-pty is not installed on this node' }; }
    const helper = ensureSpawnHelperExecutable();
    return helper ? { reason: helper } : { module };
  })();
  return 'module' in ptyModule ? ptyModule.module : null;
}

export function ptyUnavailableReason(): string | null {
  loadPty();
  return ptyModule && 'reason' in ptyModule ? ptyModule.reason : null;
}

/** node-pty 1.1.0 ships its macOS spawn-helper prebuild without the execute
 * bit, and every spawn then fails with posix_spawnp. Linux builds from source
 * and Windows has no helper, so this only touches the darwin prebuild.
 * Returns why terminals cannot work, or null. */
function ensureSpawnHelperExecutable(): string | null {
  if (process.platform !== 'darwin') return null;
  try {
    const root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
    const helper = join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
    if (existsSync(helper) && (statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755);
    return null;
  } catch {
    return 'node-pty spawn-helper is not executable and the install is read-only';
  }
}

const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const size = (value: unknown) => Number.isInteger(value) && (value as number) > 0 && (value as number) <= 1000;
const terminalId = (message: Record<string, unknown>) => typeof message.terminalId === 'string' && ID.test(message.terminalId);

/** Shape check for every terminal.* message, before any workspace lookup. */
export function invalidTerminalMessage(message: Record<string, unknown>): string | null {
  switch (message.type) {
    case 'terminal.open':
      if (typeof message.profile !== 'string' || !ID.test(message.profile)) return 'profile is required';
      if (typeof message.sessionId !== 'string' || !ID.test(message.sessionId)) return 'sessionId is required';
      if (message.tabId !== undefined && (typeof message.tabId !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(message.tabId))) {
        return 'tabId must be 1-64 safe characters.';
      }
      if (message.initialCommand !== undefined && (typeof message.initialCommand !== 'string' || Buffer.byteLength(message.initialCommand, 'utf8') > 1024)) {
        return 'initialCommand must be text up to 1024 bytes.';
      }
      return size(message.cols) && size(message.rows) ? null : 'Terminal size must be 1-1000 columns and rows.';
    case 'terminal.input':
      if (!terminalId(message)) return 'terminalId is required';
      if (typeof message.data !== 'string') return 'Terminal input must be text.';
      return Buffer.byteLength(message.data, 'utf8') <= INPUT_LIMIT ? null : `Terminal input is limited to ${INPUT_LIMIT} bytes per message.`;
    case 'terminal.resize':
      if (!terminalId(message)) return 'terminalId is required';
      return size(message.cols) && size(message.rows) ? null : 'Terminal size must be 1-1000 columns and rows.';
    case 'terminal.close':
    case 'terminal.detach':
      return terminalId(message) ? null : 'terminalId is required';
    default:
      return 'Unknown terminal message.';
  }
}

export class TerminalManager {
  private byId = new Map<string, Terminal>();
  private byKey = new Map<string, Terminal>();
  private stopped = false;

  constructor(private options: {
    shell?: () => { file: string; args: string[] };
    /** SIGHUP first; SIGKILL if the shell is still alive after this. */
    killGraceMs?: number;
    /** After SIGKILL, how long to wait for the exit event before giving up. */
    exitDeadlineMs?: number;
    /** A shell with no attached socket for this long is killed. */
    idleMs?: number;
    /** Test seam; defaults to the optional node-pty addon. */
    pty?: PtyModule;
  } = {}) {}

  /** Live and still-exiting shells; this is what the cap counts. */
  get count(): number { return this.byId.size; }

  clientCount(terminalId: string): number { return this.byId.get(terminalId)?.clients.size ?? 0; }

  /** Attach to the workspace's shell, starting one in `cwd` if none runs. */
  open(key: string, cwd: string, cols: number, rows: number, client: TerminalClient, initialCommand?: string): { terminalId: string; scrollback: string } {
    if (this.stopped) throw new GAHError('The server is shutting down.', 'TERMINAL_SHUTTING_DOWN');
    let terminal = this.byKey.get(key);
    let spawnedFresh = false;
    if (!terminal) {
      if (this.byId.size >= TERMINAL_LIMIT) throw new GAHError('Too many terminals are open on this node. Close one first.', 'TERMINAL_LIMIT');
      const module = this.options.pty ?? loadPty();
      if (!module) throw new GAHError(`Terminals are unavailable: ${ptyUnavailableReason()}.`, 'TERMINAL_UNAVAILABLE');
      const { file, args } = (this.options.shell ?? defaultShell)();
      let process_: Pty;
      try {
        process_ = module.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env: terminalEnv() });
      } catch {
        throw new GAHError('Could not start a shell on this node.', 'TERMINAL_SPAWN_FAILED');
      }
      let resolveExit!: () => void;
      const created: Terminal = {
        id: randomUUID(), key, pty: process_, chunks: [], length: 0, clients: new Set(),
        closing: false, timers: {}, exited: new Promise((resolve) => { resolveExit = resolve; })
      };
      terminal = created;
      spawnedFresh = true;
      this.byId.set(created.id, created);
      this.byKey.set(key, created);
      process_.onData((data) => this.output(created, data));
      process_.onExit(({ exitCode }) => {
        for (const timer of Object.values(created.timers)) clearTimeout(timer);
        this.byId.delete(created.id);
        if (this.byKey.get(created.key) === created) this.byKey.delete(created.key);
        this.release(created, exitCode);
        resolveExit();
      });
    } else {
      terminal.pty.resize(cols, rows);
    }
    clearTimeout(terminal.timers.idle);
    terminal.clients.add(client);
    if (spawnedFresh && initialCommand && initialCommand.trim().length > 0) {
      terminal.pty.write(`${initialCommand.trim()}\r`);
    }
    return { terminalId: terminal.id, scrollback: terminal.chunks.join('').slice(-SCROLLBACK_LIMIT) };
  }

  /** Number of open (non-closing) terminals across all tabs for one chat session. */
  countForSession(profile: string, sessionId: string): number {
    const baseKey = terminalKey(profile, sessionId);
    let count = 0;
    for (const terminal of this.byId.values()) {
      if (!terminal.closing && matchesSessionKey(terminal.key, baseKey)) count += 1;
    }
    return count;
  }

  /** The PTY is never paused (a paused node-pty stream drops what the shell
   * wrote just before exiting). A socket that falls behind is detached
   * instead: its queue stops growing and healthy viewers are unaffected. */
  private output(terminal: Terminal, data: string): void {
    // Whole chunks are dropped from the front; the replay is sliced to the limit.
    terminal.chunks.push(data);
    terminal.length += data.length;
    while (terminal.chunks.length > 1 && terminal.length - terminal.chunks[0].length >= SCROLLBACK_LIMIT) {
      terminal.length -= terminal.chunks.shift()!.length;
    }
    for (const c of terminal.clients) {
      if (c.buffered() > SLOW_CLIENT_BYTES) {
        this.unsubscribe(terminal, c);
        c.send({ type: 'terminal.detached', terminalId: terminal.id, reason: 'slow' });
      } else {
        c.send({ type: 'terminal.output', terminalId: terminal.id, data });
      }
    }
  }

  /** Only an attached client may drive a terminal; ids are not capabilities. */
  private attached(terminalId: string, client: TerminalClient): Terminal {
    const terminal = this.byId.get(terminalId);
    if (!terminal || terminal.closing || !terminal.clients.has(client)) throw new GAHError('Terminal is not open on this connection.', 'TERMINAL_NOT_ATTACHED');
    return terminal;
  }

  input(terminalId: string, data: string, client: TerminalClient): void {
    this.attached(terminalId, client).pty.write(data);
  }

  resize(terminalId: string, cols: number, rows: number, client: TerminalClient): void {
    this.attached(terminalId, client).pty.resize(cols, rows);
  }

  close(terminalId: string, client: TerminalClient): void {
    this.kill(this.attached(terminalId, client));
  }

  /** The panel was hidden: stop streaming to this socket; the shell stays. */
  detachTerminal(terminalId: string, client: TerminalClient): void {
    const terminal = this.byId.get(terminalId);
    if (terminal) this.unsubscribe(terminal, client);
  }

  /** A closed socket stops receiving output from every shell. */
  detach(client: TerminalClient): void {
    for (const terminal of this.byId.values()) this.unsubscribe(terminal, client);
  }

  /** The last client gone starts the idle clock. */
  private unsubscribe(terminal: Terminal, client: TerminalClient): void {
    if (!terminal.clients.delete(client) || terminal.clients.size > 0 || terminal.closing) return;
    terminal.timers.idle = setTimeout(() => this.kill(terminal), this.options.idleMs ?? 30 * 60_000);
    terminal.timers.idle.unref?.();
  }

  /** Archive waits for every shell (all tabs) in the workspace, including shells
   * already closing. Reject if any outlives SIGKILL so the worktree stays in place. */
  async closeKey(key: string): Promise<void> {
    const matching = [...this.byId.values()].filter((terminal) => matchesSessionKey(terminal.key, key));
    for (const terminal of matching) this.kill(terminal);
    const exited = await Promise.all(matching.map((terminal) => this.exitedWithin(terminal)));
    if (exited.includes(false)) throw new GAHError('The session terminal did not exit; archive stopped.', 'TERMINAL_STILL_RUNNING');
  }

  /** Shutdown: refuse new shells and wait, bounded, for every shell to exit. */
  async closeAll(): Promise<void> {
    this.stopped = true;
    const all = [...this.byId.values()];
    for (const terminal of all) this.kill(terminal);
    const exited = await Promise.all(all.map((terminal) => this.exitedWithin(terminal)));
    const stuck = all.filter((_, index) => !exited[index]).length;
    if (stuck > 0) console.error(`[terminal] ${stuck} shell(s) did not report exit after SIGKILL; continuing shutdown`);
  }

  private exitedWithin(terminal: Terminal): Promise<boolean> {
    const deadline = (this.options.killGraceMs ?? 3_000) + (this.options.exitDeadlineMs ?? 2_000);
    return new Promise((resolve) => {
      // Not unref'd: a caller awaiting this must see it settle.
      const timer = setTimeout(() => resolve(false), deadline);
      void terminal.exited.then(() => { clearTimeout(timer); resolve(true); });
    });
  }

  private kill(terminal: Terminal): void {
    if (terminal.closing) return;
    terminal.closing = true;
    clearTimeout(terminal.timers.idle);
    // The key is free for a new shell now; the slot is freed on exit.
    if (this.byKey.get(terminal.key) === terminal) this.byKey.delete(terminal.key);
    this.release(terminal, null);
    const signal = (name?: string) => { try { terminal.pty.kill(process.platform === 'win32' ? undefined : name); } catch { /* already gone */ } };
    signal('SIGHUP');
    terminal.timers.kill = setTimeout(() => signal('SIGKILL'), this.options.killGraceMs ?? 3_000);
    terminal.timers.kill.unref?.();
  }

  /** Tell attached clients the shell is gone and drop them. */
  private release(terminal: Terminal, exitCode: number | null): void {
    for (const c of terminal.clients) c.send({ type: 'terminal.exited', terminalId: terminal.id, exitCode });
    terminal.clients.clear();
  }
}

function matchesSessionKey(terminalKeyValue: string, baseKey: string): boolean {
  if (terminalKeyValue === baseKey) return true;
  // Multi-tab keys encode `[profile, sessionId, tabId]` where baseKey is `[profile, sessionId]`.
  return baseKey.endsWith(']') && terminalKeyValue.startsWith(`${baseKey.slice(0, -1)},`);
}

/** Workspace key: default tab stays `[profile, sessionId]`; extra tabs append `tabId`. */
export function terminalKey(profile: string, sessionId: string, tabId?: string): string {
  return tabId && tabId !== 'main'
    ? JSON.stringify([profile, sessionId, tabId])
    : JSON.stringify([profile, sessionId]);
}

export const terminals = new TerminalManager();
