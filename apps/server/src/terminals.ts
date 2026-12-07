/** Integrated terminals: one PTY shell per chat workspace on this node,
 * streamed to the sockets attached to it. The shell outlives its sockets
 * so a reconnecting client gets its retained output back; it ends on
 * close, archive of its session, or server shutdown. */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type * as pty from 'node-pty';
import type { ServerMessage } from '@git-agent-harness/contracts';
import { GAHError } from '@git-agent-harness/shared';
import { agentChildEnv } from './managerChat/childEnv.js';

/** Retained output per terminal. ponytail: trimmed by characters, so a
 * replay can start mid escape sequence; xterm recovers on the next one. */
const SCROLLBACK_LIMIT = 512 * 1024;
/** Each terminal is a live shell; cap them like other process-starting routes. */
const TERMINAL_LIMIT = 16;

export type TerminalMessage = Extract<ServerMessage, { type: 'terminal.output' | 'terminal.exited' }>;
/** One attached socket. Identity is the object, so a socket attaches once. */
export interface TerminalClient { send(message: TerminalMessage): void }

interface Terminal {
  id: string;
  key: string;
  pty: pty.IPty;
  scrollback: string;
  clients: Set<TerminalClient>;
}

function defaultShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: process.env.COMSPEC || 'cmd.exe', args: [] };
  return { file: process.env.SHELL || '/bin/sh', args: ['-l'] };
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
  } catch { /* A read-only install surfaces as the spawn error below. */ }
}

/** Loaded on first use: a host whose native build failed loses only terminals. */
function loadPty(): typeof pty {
  try { return createRequire(import.meta.url)('node-pty') as typeof pty; }
  catch { throw new GAHError('Terminals are unavailable on this node: node-pty did not install.', 'TERMINAL_UNAVAILABLE'); }
}

function validSize(cols: unknown, rows: unknown): cols is number {
  return Number.isInteger(cols) && Number.isInteger(rows) && (cols as number) > 0 && (rows as number) > 0 && (cols as number) <= 1000 && (rows as number) <= 1000;
}

export class TerminalManager {
  private byId = new Map<string, Terminal>();
  private byKey = new Map<string, Terminal>();

  constructor(private shell = defaultShell) {}

  /** Attach to the workspace's shell, starting one in `cwd` if none runs. */
  open(key: string, cwd: string, cols: number, rows: number, client: TerminalClient): { terminalId: string; scrollback: string } {
    if (!validSize(cols, rows)) throw new GAHError('Terminal size must be 1-1000 columns and rows.', 'INVALID_TERMINAL_SIZE');
    let terminal = this.byKey.get(key);
    const scrollback = terminal?.scrollback ?? '';
    if (!terminal) {
      if (this.byId.size >= TERMINAL_LIMIT) throw new GAHError('Too many terminals are open on this node. Close one first.', 'TERMINAL_LIMIT');
      const { spawn } = loadPty();
      ensureSpawnHelperExecutable();
      const { file, args } = this.shell();
      let process_: pty.IPty;
      try {
        // The shell gets the agent allow-list, never the server's control-plane secrets.
        process_ = spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env: agentChildEnv({ TERM: 'xterm-256color' }) });
      } catch {
        throw new GAHError('Could not start a shell on this node.', 'TERMINAL_SPAWN_FAILED');
      }
      const created: Terminal = { id: randomUUID(), key, pty: process_, scrollback: '', clients: new Set() };
      terminal = created;
      this.byId.set(created.id, created);
      this.byKey.set(key, created);
      process_.onData((data) => {
        created.scrollback = (created.scrollback + data).slice(-SCROLLBACK_LIMIT);
        for (const c of created.clients) c.send({ type: 'terminal.output', terminalId: created.id, data });
      });
      process_.onExit(({ exitCode }) => this.forget(created, exitCode));
    } else {
      terminal.pty.resize(cols, rows);
    }
    terminal.clients.add(client);
    return { terminalId: terminal.id, scrollback };
  }

  /** Only an attached client may drive a terminal; ids are not capabilities. */
  private attached(terminalId: string, client: TerminalClient): Terminal {
    const terminal = this.byId.get(terminalId);
    if (!terminal || !terminal.clients.has(client)) throw new GAHError('Terminal is not open on this connection.', 'TERMINAL_NOT_ATTACHED');
    return terminal;
  }

  input(terminalId: string, data: string, client: TerminalClient): void {
    if (typeof data !== 'string') throw new GAHError('Terminal input must be text.', 'INVALID_TERMINAL_INPUT');
    this.attached(terminalId, client).pty.write(data);
  }

  resize(terminalId: string, cols: number, rows: number, client: TerminalClient): void {
    if (!validSize(cols, rows)) throw new GAHError('Terminal size must be 1-1000 columns and rows.', 'INVALID_TERMINAL_SIZE');
    this.attached(terminalId, client).pty.resize(cols, rows);
  }

  close(terminalId: string, client: TerminalClient): void {
    this.kill(this.attached(terminalId, client));
  }

  /** A closed socket stops receiving output; the shell keeps running. */
  detach(client: TerminalClient): void {
    for (const terminal of this.byId.values()) terminal.clients.delete(client);
  }

  /** Kill the shell for a workspace key (archive). */
  closeKey(key: string): void {
    const terminal = this.byKey.get(key);
    if (terminal) this.kill(terminal);
  }

  closeAll(): void {
    for (const terminal of [...this.byId.values()]) this.kill(terminal);
  }

  private kill(terminal: Terminal): void {
    // Forget first: onExit fires later (or never, once the process exits).
    this.forget(terminal, null);
    try { terminal.pty.kill(); } catch { /* already gone */ }
  }

  private forget(terminal: Terminal, exitCode: number | null): void {
    if (this.byId.get(terminal.id) !== terminal) return;
    this.byId.delete(terminal.id);
    this.byKey.delete(terminal.key);
    for (const c of terminal.clients) c.send({ type: 'terminal.exited', terminalId: terminal.id, exitCode });
    terminal.clients.clear();
  }
}

/** Workspace key: one shell per chat session, or per project checkout. */
export function terminalKey(profile: string, sessionId?: string): string {
  return JSON.stringify([profile, sessionId ?? null]);
}

export const terminals = new TerminalManager();
