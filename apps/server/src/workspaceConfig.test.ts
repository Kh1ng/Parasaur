import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getWorkspaceHookPolicy,
  isSafeSharedPath,
  linkSharedPaths,
  loadRepoWorkspaceConfig,
  parseWorkspaceYaml,
  runWorkspaceHook,
  setWorkspaceHookPolicy
} from './workspaceConfig.js';
import { TerminalManager, terminalKey, type TerminalClient } from './terminals.js';

describe('Orca workspace config, shared symlinks, hook policies, and multi-tab terminals', () => {
  it('parses .parasaur/workspace.yaml and orca.yaml formats and filters unsafe shared paths', () => {
    const yaml = `
shared:
  - node_modules
  - .venv
  - ../.secret
  - .env
  - .git
  - certs/tls.key
setup:
  - npm ci --prefer-offline
  - npm run build:contracts
archive:
  - echo archiving
scripts:
  dev: npm run dev
  test: npm test
`;
    const parsed = parseWorkspaceYaml(yaml, '.parasaur/workspace.yaml');
    assert.deepEqual(parsed.shared, ['node_modules', '.venv']);
    assert.deepEqual(parsed.setup, ['npm ci --prefer-offline', 'npm run build:contracts']);
    assert.deepEqual(parsed.archive, ['echo archiving']);
    assert.deepEqual(parsed.scripts, [
      { name: 'dev', command: 'npm run dev' },
      { name: 'test', command: 'npm test' }
    ]);

    assert.equal(isSafeSharedPath('node_modules'), true);
    assert.equal(isSafeSharedPath('.env.local'), false);
    assert.equal(isSafeSharedPath('/etc/passwd'), false);
    assert.equal(isSafeSharedPath('../outside'), false);
    assert.equal(isSafeSharedPath('.ssh/id_rsa'), false);
  });

  it('prefers .parasaur/workspace.yaml and falls back to orca.yaml', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gah-ws-cfg-'));
    try {
      writeFileSync(join(dir, 'orca.yaml'), 'shared:\n  - .cache\nscripts:\n  - name: lint\n    command: npm run lint\n');
      const fallback = loadRepoWorkspaceConfig(dir);
      assert.equal(fallback.sourceFile, 'orca.yaml');
      assert.deepEqual(fallback.shared, ['.cache']);
      assert.deepEqual(fallback.scripts, [{ name: 'lint', command: 'npm run lint' }]);

      mkdirSync(join(dir, '.parasaur'), { recursive: true });
      writeFileSync(join(dir, '.parasaur', 'workspace.yaml'), 'shared:\n  - node_modules\n');
      const preferred = loadRepoWorkspaceConfig(dir);
      assert.equal(preferred.sourceFile, '.parasaur/workspace.yaml');
      assert.deepEqual(preferred.shared, ['node_modules']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('links safe shared paths without overwriting existing files or escaping main repo', () => {
    const root = mkdtempSync(join(tmpdir(), 'gah-ws-link-'));
    try {
      const repo = join(root, 'repo');
      const wt = join(root, 'wt');
      const outside = join(root, 'outside');
      mkdirSync(join(repo, 'node_modules'), { recursive: true });
      mkdirSync(wt, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'secret.txt'), 'secret');
      symlinkSync(outside, join(repo, 'escape-dir'));
      writeFileSync(join(wt, 'already.txt'), 'keep');
      writeFileSync(join(repo, 'already.txt'), 'repo');

      const linked = linkSharedPaths(repo, wt, ['node_modules', 'escape-dir', 'already.txt', '.env']);
      assert.deepEqual(linked, ['node_modules']);
      assert.equal(lstatSync(join(wt, 'node_modules')).isSymbolicLink(), true);
      assert.ok(readlinkSync(join(wt, 'node_modules')).endsWith('node_modules'));
      assert.equal(lstatSync(join(wt, 'already.txt')).isSymbolicLink(), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('persists per-project hook policy (default ask) and runs hooks without coordinator secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gah-ws-hook-'));
    const prevPolicyPath = process.env.PARASAUR_WORKSPACE_HOOKS_PATH;
    const prevToken = process.env.COORDINATOR_TOKEN;
    try {
      process.env.PARASAUR_WORKSPACE_HOOKS_PATH = join(dir, 'hooks.json');
      process.env.COORDINATOR_TOKEN = 'super-secret-token-value';
      assert.equal(getWorkspaceHookPolicy('demo'), 'ask');
      assert.equal(setWorkspaceHookPolicy('demo', 'run-by-default'), 'run-by-default');
      assert.equal(getWorkspaceHookPolicy('demo'), 'run-by-default');

      const res = await runWorkspaceHook('setup', dir, ['echo "tok=${COORDINATOR_TOKEN:-unset}"']);
      assert.equal(res.status, 'succeeded');
      assert.equal(res.exitCode, 0);
      assert.match(res.output, /tok=unset/);
      assert.equal(res.output.includes('super-secret-token-value'), false);
    } finally {
      if (prevPolicyPath === undefined) delete process.env.PARASAUR_WORKSPACE_HOOKS_PATH;
      else process.env.PARASAUR_WORKSPACE_HOOKS_PATH = prevPolicyPath;
      if (prevToken === undefined) delete process.env.COORDINATOR_TOKEN;
      else process.env.COORDINATOR_TOKEN = prevToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closes all terminal tabs for a session when closeKey is called on the base session key', async () => {
    const written: string[] = [];
    const manager = new TerminalManager({
      pty: {
        spawn: () => {
          let onExitCb: ((ev: { exitCode: number }) => void) | null = null;
          return {
            onData: () => undefined,
            onExit: (cb) => { onExitCb = cb; },
            write: (data) => { written.push(data); },
            resize: () => undefined,
            kill: () => { setTimeout(() => onExitCb?.({ exitCode: 0 }), 5); }
          };
        }
      }
    });
    const client: TerminalClient = { send: () => undefined, buffered: () => 0 };
    manager.open(terminalKey('demo', 's1'), '/tmp', 80, 24, client);
    manager.open(terminalKey('demo', 's1', 'script-dev'), '/tmp', 80, 24, client, 'npm run dev');
    manager.open(terminalKey('demo', 's2'), '/tmp', 80, 24, client);

    assert.equal(manager.countForSession('demo', 's1'), 2);
    assert.equal(manager.countForSession('demo', 's2'), 1);
    assert.deepEqual(written, ['npm run dev\r']);

    await manager.closeKey(terminalKey('demo', 's1'));
    assert.equal(manager.countForSession('demo', 's1'), 0);
    assert.equal(manager.countForSession('demo', 's2'), 1);
    await manager.closeAll();
  });
});
