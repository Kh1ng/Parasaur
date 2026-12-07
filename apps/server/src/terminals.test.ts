import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TerminalManager, type TerminalClient, type TerminalMessage } from './terminals.js';

class Recorder implements TerminalClient {
  messages: TerminalMessage[] = [];
  send(message: TerminalMessage) { this.messages.push(message); }
  output() { return this.messages.flatMap((m) => m.type === 'terminal.output' ? [m.data] : []).join(''); }
  async waitFor(predicate: () => boolean, what: string) {
    const deadline = Date.now() + 10_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; output: ${JSON.stringify(this.output())}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

const posix = { skip: process.platform === 'win32' ? 'POSIX shell fixture' : false, timeout: 20_000 };

test('a terminal runs in its cwd, replays scrollback on reattach, and ends on close', posix, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-terminal-'));
  writeFileSync(join(dir, 'marker.txt'), 'inside-the-workspace\n');
  const manager = new TerminalManager(() => ({ file: '/bin/sh', args: [] }));
  try {
    const first = new Recorder();
    const opened = manager.open('k', dir, 80, 24, first);
    assert.equal(opened.scrollback, '', 'a new shell has no scrollback');
    manager.input(opened.terminalId, 'cat marker.txt; stty size\n', first);
    await first.waitFor(() => first.output().includes('inside-the-workspace') && /24 80/.test(first.output()), 'cwd and size');

    // The socket goes away; the shell does not. A new socket reattaches to the
    // same shell and gets its retained output back.
    manager.detach(first);
    const second = new Recorder();
    const again = manager.open('k', dir, 100, 30, second);
    assert.equal(again.terminalId, opened.terminalId);
    assert.match(again.scrollback, /inside-the-workspace/);

    // Reattach resizes to the new client; resize applies to the live PTY.
    manager.resize(again.terminalId, 120, 40, second);
    manager.input(again.terminalId, 'stty size\n', second);
    await second.waitFor(() => /40 120/.test(second.output()), 'resize');
    assert.ok(!first.output().includes('40 120'), 'a detached client receives nothing');

    // Ids are not capabilities: a client that never opened it cannot drive it.
    assert.throws(() => manager.input(again.terminalId, 'id\n', first), (error: { code?: string }) => error.code === 'TERMINAL_NOT_ATTACHED');
    assert.throws(() => manager.resize(again.terminalId, 0, 24, second), (error: { code?: string }) => error.code === 'INVALID_TERMINAL_SIZE');

    manager.close(again.terminalId, second);
    assert.deepEqual(second.messages.at(-1), { type: 'terminal.exited', terminalId: again.terminalId, exitCode: null });
    assert.throws(() => manager.input(again.terminalId, 'id\n', second), (error: { code?: string }) => error.code === 'TERMINAL_NOT_ATTACHED');
    assert.notEqual(manager.open('k', dir, 80, 24, second).terminalId, again.terminalId, 'a closed shell is not reused');
  } finally {
    manager.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive and shutdown kill their shells; a shell that exits is forgotten', posix, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-terminal-'));
  const manager = new TerminalManager(() => ({ file: '/bin/sh', args: [] }));
  try {
    const client = new Recorder();
    const a = manager.open('a', dir, 80, 24, client);
    const b = manager.open('b', dir, 80, 24, client);
    manager.closeKey('a');
    assert.ok(client.messages.some((m) => m.type === 'terminal.exited' && m.terminalId === a.terminalId));
    assert.ok(!client.messages.some((m) => m.type === 'terminal.exited' && m.terminalId === b.terminalId), 'other workspaces keep their shell');
    manager.closeAll();
    assert.ok(client.messages.some((m) => m.type === 'terminal.exited' && m.terminalId === b.terminalId));

    const c = manager.open('c', dir, 80, 24, client);
    manager.input(c.terminalId, 'exit 3\n', client);
    await client.waitFor(() => client.messages.some((m) => m.type === 'terminal.exited' && m.terminalId === c.terminalId), 'exit');
    assert.deepEqual(client.messages.at(-1), { type: 'terminal.exited', terminalId: c.terminalId, exitCode: 3 });
  } finally {
    manager.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
