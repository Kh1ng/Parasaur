import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { grantAgentMemoryGateway } from './managerChat/childEnv.js';
import { INPUT_LIMIT, SCROLLBACK_LIMIT, TERMINAL_LIMIT, TerminalManager, invalidTerminalMessage, type TerminalClient, type TerminalMessage } from './terminals.js';

class Recorder implements TerminalClient {
  messages: TerminalMessage[] = [];
  backlog = 0;
  send(message: TerminalMessage) { this.messages.push(message); }
  buffered() { return this.backlog; }
  output() { return this.messages.flatMap((m) => m.type === 'terminal.output' ? [m.data] : []).join(''); }
  exited(terminalId: string) { return this.messages.find((m) => m.type === 'terminal.exited' && m.terminalId === terminalId); }
}

async function until(predicate: () => boolean, what: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const code = (expected: string) => (error: { code?: string }) => error.code === expected;
const posix = { skip: process.platform === 'win32' ? 'POSIX shell fixture' : false, timeout: 30_000 };
const sh = () => ({ file: '/bin/sh', args: [] });

function withDir(fn: (dir: string, manager: TerminalManager) => Promise<void>, options: ConstructorParameters<typeof TerminalManager>[0] = {}) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gah-terminal-'));
    const manager = new TerminalManager({ shell: sh, killGraceMs: 200, ...options });
    try { await fn(dir, manager); }
    finally {
      await manager.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('a terminal runs in its cwd, replays scrollback on reattach, and ends on close', posix, withDir(async (dir, manager) => {
  writeFileSync(join(dir, 'marker.txt'), 'inside-the-workspace\n');
  const first = new Recorder();
  const opened = manager.open('k', dir, 80, 24, first);
  assert.equal(opened.scrollback, '', 'a new shell has no scrollback');
  manager.input(opened.terminalId, 'cat marker.txt; stty size\n', first);
  await until(() => first.output().includes('inside-the-workspace') && /24 80/.test(first.output()), 'cwd and size');

  // The socket goes away; the shell does not. A new socket reattaches to the
  // same shell and gets its retained output back.
  manager.detach(first);
  const second = new Recorder();
  const again = manager.open('k', dir, 100, 30, second);
  assert.equal(again.terminalId, opened.terminalId);
  assert.match(again.scrollback, /inside-the-workspace/);

  manager.resize(again.terminalId, 120, 40, second);
  manager.input(again.terminalId, 'stty size\n', second);
  await until(() => /40 120/.test(second.output()), 'resize');
  assert.ok(!first.output().includes('40 120'), 'a detached client receives nothing');

  // Ids are not capabilities: a client that never opened it cannot drive it.
  assert.throws(() => manager.input(again.terminalId, 'id\n', first), code('TERMINAL_NOT_ATTACHED'));

  manager.close(again.terminalId, second);
  assert.deepEqual(second.exited(again.terminalId), { type: 'terminal.exited', terminalId: again.terminalId, exitCode: null });
  assert.throws(() => manager.input(again.terminalId, 'id\n', second), code('TERMINAL_NOT_ATTACHED'));
  assert.notEqual(manager.open('k', dir, 80, 24, second).terminalId, again.terminalId, 'a closed shell is not reused');
}));

test('the shell gets no forge, provider, SSH agent, gateway or coordinator secrets', posix, withDir(async (dir, manager) => {
  const secrets: Record<string, string> = {
    GITHUB_TOKEN: 'leak-github', GH_TOKEN: 'leak-gh', GITLAB_PAT: 'leak-gitlab', OPENAI_API_KEY: 'leak-openai',
    ANTHROPIC_API_KEY: 'leak-anthropic', CLAUDE_CODE_OAUTH_TOKEN: 'leak-oauth', SSH_AUTH_SOCK: '/tmp/leak-ssh-agent',
    TDAI_GATEWAY_URL: 'http://leak-gateway', TDAI_GATEWAY_API_KEY: 'leak-gateway-key', COORDINATOR_TOKEN: 'leak-coordinator',
    HTTPS_PROXY: 'http://user:leak-proxy@proxy'
  };
  const saved = { ...process.env };
  Object.assign(process.env, secrets);
  // A worker registers this grant for agents; it must not reach a shell.
  grantAgentMemoryGateway({ TDAI_GATEWAY_URL: secrets.TDAI_GATEWAY_URL, TDAI_GATEWAY_API_KEY: secrets.TDAI_GATEWAY_API_KEY });
  try {
    const client = new Recorder();
    const { terminalId } = manager.open('env', dir, 200, 24, client);
    manager.input(terminalId, 'env; echo ENV-DONE\n', client);
    await until(() => /^ENV-DONE/m.test(client.output()), 'env listing');
    assert.match(client.output(), /^PATH=/m, 'runtime variables still arrive');
    for (const [name, value] of Object.entries(secrets)) {
      assert.ok(!client.output().includes(value), `${name} leaked into the shell`);
    }
  } finally {
    grantAgentMemoryGateway({});
    process.env = saved;
  }
}));

test('a shell that ignores SIGHUP is killed and keeps its slot until it exits', posix, withDir(async (dir, manager) => {
  const client = new Recorder();
  const { terminalId } = manager.open('hup', dir, 80, 24, client);
  manager.input(terminalId, "trap '' HUP; echo PID=$$\n", client);
  await until(() => /PID=\d+/.test(client.output()), 'pid');
  const pid = Number(/PID=(\d+)/.exec(client.output())![1]);
  manager.close(terminalId, client);
  assert.equal(manager.count, 1, 'a shell still exiting counts against the cap');
  await until(() => manager.count === 0, 'SIGKILL escalation');
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the shell process is gone');
}));

test(`the ${TERMINAL_LIMIT}-shell cap refuses the next open`, posix, withDir(async (dir, manager) => {
  const client = new Recorder();
  for (let i = 0; i < TERMINAL_LIMIT; i++) manager.open(`cap-${i}`, dir, 80, 24, client);
  assert.throws(() => manager.open('one-too-many', dir, 80, 24, client), code('TERMINAL_LIMIT'));
}));

test('scrollback keeps only the newest output, up to the limit', posix, withDir(async (dir, manager) => {
  const client = new Recorder();
  const { terminalId } = manager.open('trim', dir, 80, 24, client);
  manager.input(terminalId, `head -c ${SCROLLBACK_LIMIT + 100_000} /dev/zero | tr '\\0' a; echo; echo TAIL-$((40+2))\n`, client);
  // The computed marker cannot match the echoed command line.
  await until(() => client.output().includes('TAIL-42'), 'flood');
  const replay = manager.open('trim', dir, 80, 24, new Recorder()).scrollback;
  assert.equal(replay.length, SCROLLBACK_LIMIT);
  assert.match(replay, /TAIL-42/);
}));

test('a slow socket pauses the shell until it drains', posix, withDir(async (dir, manager) => {
  const client = new Recorder();
  const { terminalId } = manager.open('slow', dir, 80, 24, client);
  client.backlog = 10 * 1024 * 1024;
  manager.input(terminalId, 'while :; do echo flood; done\n', client);
  await until(() => client.output().includes('flood'), 'first output');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const paused = client.output().length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  // The kernel PTY buffer may hand over what was already read; nothing more.
  assert.ok(client.output().length - paused < 64 * 1024, 'output kept flowing to a backed-up socket');
  client.backlog = 0;
  await until(() => client.output().length > paused + 64 * 1024, 'resume after drain');
}));

test('a shell with no client is killed after the idle period; shutdown refuses new shells', posix, withDir(async (dir, manager) => {
  const client = new Recorder();
  manager.open('idle', dir, 80, 24, client);
  manager.detach(client);
  await until(() => manager.count === 0, 'idle kill', 5_000);
  await manager.closeAll();
  assert.throws(() => manager.open('late', dir, 80, 24, client), code('TERMINAL_SHUTTING_DOWN'));
}, { idleMs: 100 }));

test('terminal messages are validated before any workspace lookup', () => {
  assert.equal(invalidTerminalMessage({ type: 'terminal.open', profile: 'p', sessionId: 's', cols: 80, rows: 24 }), null);
  assert.match(invalidTerminalMessage({ type: 'terminal.open', profile: 'p', cols: 80, rows: 24 })!, /sessionId/);
  assert.match(invalidTerminalMessage({ type: 'terminal.open', profile: 'p', sessionId: 's', cols: 0, rows: 24 })!, /size/);
  assert.match(invalidTerminalMessage({ type: 'terminal.input', terminalId: 't', data: 'x'.repeat(INPUT_LIMIT + 1) })!, /limited/);
  assert.match(invalidTerminalMessage({ type: 'terminal.resize', terminalId: '../x y', cols: 80, rows: 24 })!, /terminalId/);
});
