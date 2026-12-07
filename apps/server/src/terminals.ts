/** Integrated terminals: one PTY shell per chat session workspace on this
 * node, streamed to the owner sockets attached to it. The shell outlives its
 * sockets so a reconnecting client gets its retained output back; it ends on
 * close, archive of its session, idle timeout, or server shutdown. */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type * as pty from 'node-pty';
import type { ServerMessage } from '@git-agent-harness/contracts';
import { GAHError } from '@git-agent-harness/shared';

/** Retained output per terminal. ponytail: trimmed by characters, so a
 * replay can start mid escape sequence; xterm recovers on the next one. */
export const SCROLLBACK_LIMIT = 512 * 1024;
/** Each terminal is a live shell; cap them like other process-starting routes. */
export const TERMINAL_LIMIT = 16;
/** Large enough for any paste; bounds what one message can push into a PTY. */
export const INPUT_LIMIT = 64 * 1024;
/** Pause the PTY while any attached socket has this much unsent output. */
const BACKPRESSURE_HIGH = 1024 * 1024;
const BACKPRESSURE_LOW = 256 * 1024;

export type TerminalMessage = Extract<ServerMessage, { type: 'terminal.output' | 'terminal.exited' }>;
/** One attached socket. Identity is the object, so a socket attaches once. */
export interface TerminalClient {
  send(message: TerminalMessage): void;
  /** Bytes queued on the transport and not yet sent. */
  buffered(): number;
}

interface Terminal {
  id: string;
  key: string;
  pty: pty.IPty;
  chunks: string[];
  length: number;
  clients: Set<TerminalClient>;
  /** Set once a kill is sent; the slot stays taken until the process exits. */
  closing: boolean;
  paused: boolean;
  timers: { kill?: NodeJS.Timeout; idle?: NodeJS.Timeout; drain?: NodeJS.Timeout };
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

let ptyModule: typeof pty | null | undefined;
/** Loaded on first use and remembered: node-pty is optional, and a host
 * without its native addon (a Linux release runtime) loses only terminals. */
export function loadPty(): typeof pty | null {
  if (ptyModule === undefined) {
    try {
      ptyModule = createRequire(import.meta.url)('node-pty') as typeof pty;
      ensureSpawnHelperExecutable();
    } catch { ptyModule = null; }
  }
  return ptyModule;
}

/** node-pty 1.1.0 ships its macOS spawn-helper prebuild without the execute
 * bit, and every spawn then fails with posix_spawnp. Linux builds from source
 * and Windows has no helper, so this only touches the darwin prebuild. */
function ensureSpawnHelperExecutable(): void {
  if (process.platform !== 'darwin') return;
  try {
    const root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
    const helper = join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
    if (existsSync(helper) && (statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755);
  } catch { /* A read-only install surfaces as TERMINAL_SPAWN_FAILED. */ }
}

const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const size = (value: unknown) => Number.isInteger(value) && (value as number) > 0 && (value as number) <= 1000;

/** Shape check for every terminal.* message, before any workspace lookup. */
export function invalidTerminalMessage(message: Record<string, unknown>): string | null {
  switch (message.type) {
    case 'terminal.open':
      if (typeof message.profile !== 'string' || !ID.test(message.profile)) return 'profile is required';
      if (typeof message.sessionId !== 'string' || !ID.test(message.sessionId)) return 'sessionId is required';
      return size(message.cols) && size(message.rows) ? null : 'Terminal size must be 1-1000 columns and rows.';
    case 'terminal.input':
      if (typeof message.terminalId !== 'string' || !ID.test(message.terminalId)) return 'terminalId is required';
      if (typeof message.data !== 'string') return 'Terminal input must be text.';
      return message.data.length <= INPUT_LIMIT ? null : `Terminal input is limited to ${INPUT_LIMIT} characters per message.`;
    case 'terminal.resize':
      if (typeof message.terminalId !== 'string' || !ID.test(message.terminalId)) return 'terminalId is required';
      return size(message.cols) && size(message.rows) ? null : 'Terminal size must be 1-1000 columns and rows.';
    case 'terminal.close':
      return typeof message.terminalId === 'string' && ID.test(message.terminalId) ? null : 'terminalId is required';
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
    /** A shell with no attached socket for this long is killed. */
    idleMs?: number;
  } = {}) {}

  /** Live and still-exiting shells; this is what the cap counts. */
  get count(): number { return this.byId.size; }

  clientCount(terminalId: string): number { return this.byId.get(terminalId)?.clients.size ?? 0; }

  /** Attach to the workspace's shell, starting one in `cwd` if none runs. */
  open(key: string, cwd: string, cols: number, rows: number, client: TerminalClient): { terminalId: string; scrollback: string } {
    if (this.stopped) throw new GAHError('The server is shutting down.', 'TERMINAL_SHUTTING_DOWN');
    let terminal = this.byKey.get(key);
    if (!terminal) {
      if (this.byId.size >= TERMINAL_LIMIT) throw new GAHError('Too many terminals are open on this node. Close one first.', 'TERMINAL_LIMIT');
      const module = loadPty();
      if (!module) throw new GAHError('Terminals are unavailable on this node: node-pty is not installed.', 'TERMINAL_UNAVAILABLE');
      const { file, args } = (this.options.shell ?? defaultShell)();
      let process_: pty.IPty;
      try {
        process_ = module.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env: terminalEnv() });
      } catch {
        throw new GAHError('Could not start a shell on this node.', 'TERMINAL_SPAWN_FAILED');
      }
      let resolveExit!: () => void;
      const created: Terminal = {
        id: randomUUID(), key, pty: process_, chunks: [], length: 0, clients: new Set(),
        closing: false, paused: false, timers: {}, exited: new Promise((resolve) => { resolveExit = resolve; })
      };
      terminal = created;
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
    return { terminalId: terminal.id, scrollback: terminal.chunks.join('').slice(-SCROLLBACK_LIMIT) };
  }

  private output(terminal: Terminal, data: string): void {
    // Whole chunks are dropped from the front; the replay is sliced to the limit.
    terminal.chunks.push(data);
    terminal.length += data.length;
    while (terminal.chunks.length > 1 && terminal.length - terminal.chunks[0].length >= SCROLLBACK_LIMIT) {
      terminal.length -= terminal.chunks.shift()!.length;
    }
    for (const c of terminal.clients) c.send({ type: 'terminal.output', terminalId: terminal.id, data });
    if (!terminal.paused && [...terminal.clients].some((c) => c.buffered() > BACKPRESSURE_HIGH)) {
      // A slow socket must not grow server memory: stop reading the PTY until it drains.
      terminal.paused = true;
      terminal.pty.pause();
      const drain = () => {
        if (terminal.closing || [...terminal.clients].every((c) => c.buffered() < BACKPRESSURE_LOW)) {
          terminal.paused = false;
          if (!terminal.closing) terminal.pty.resume();
          return;
        }
        terminal.timers.drain = setTimeout(drain, 50);
        terminal.timers.drain.unref?.();
      };
      drain();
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

  /** A closed socket stops receiving output; the shell keeps running until
   * it has had no client for idleMs. */
  detach(client: TerminalClient): void {
    for (const terminal of this.byId.values()) {
      if (!terminal.clients.delete(client) || terminal.clients.size > 0 || terminal.closing) continue;
      terminal.timers.idle = setTimeout(() => this.kill(terminal), this.options.idleMs ?? 30 * 60_000);
      terminal.timers.idle.unref?.();
    }
  }

  /** Kill the shell for a workspace key (archive). */
  closeKey(key: string): void {
    const terminal = this.byKey.get(key);
    if (terminal) this.kill(terminal);
  }

  /** Shutdown: refuse new shells and wait until every shell has exited. */
  closeAll(): Promise<void> {
    this.stopped = true;
    const all = [...this.byId.values()];
    for (const terminal of all) this.kill(terminal);
    return Promise.all(all.map((terminal) => terminal.exited)).then(() => undefined);
  }

  private kill(terminal: Terminal): void {
    if (terminal.closing) return;
    terminal.closing = true;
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

/** Workspace key: one shell per chat session. */
export function terminalKey(profile: string, sessionId: string): string {
  return JSON.stringify([profile, sessionId]);
}

export const terminals = new TerminalManager();
