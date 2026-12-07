import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { ProfileSummary } from '@git-agent-harness/contracts';
import type { ManagerAdapter } from './managerChat/registry.js';
import { createWorkerChatRouter } from './workerChat.js';
import { workerChatConnection } from './remoteChat.js';
import { RegistryService } from './registryService.js';
import { createSession, getSession } from './managerChat/chatSessions.js';
import { COORDINATOR_SCHEMA_DIGEST } from './coordinatorIdentity.js';

test('remote agent runs only in the worker profile and streams permission, steering, cancellation and replies', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gah-worker-chat-'));
  const cwd = join(root, 'worker-checkout');
  mkdirSync(cwd);
  const profile: ProfileSummary = { ...JSON.parse(readFileSync(new URL('../tests/fixtures/gah/responses/profile-list.json', import.meta.url), 'utf8'))[0], name: 'demo', local_path: cwd, worktree_base: '' };
  assert.ok(profile.web_url);
  let calls = 0;
  let cancelled = 0;
  let steered = '';
  let entered!: () => void;
  let finishExecution!: () => Promise<void>;
  const running = new Promise<void>(resolve => { entered = resolve; });
  const adapter: ManagerAdapter = {
    id: 'claude', displayName: 'Claude', implemented: true,
    async runTurn({ key, profile: gahProfile }, input) {
      assert.equal(gahProfile, 'demo');
      if (key.startsWith('helper:')) {
        assert.equal(input.model, 'helper-model');
        assert.match(input.prompt, /Fix worker auth/);
        return { reply: 'Worker auth', model: 'helper-model', usage: null };
      }
      calls++;
      assert.equal(key, 'demo#test-session');
      assert.equal(input.cwd, cwd);
      if (input.prompt === 'wait') { entered(); return new Promise(resolve => { finishExecution = async () => {
        assert.equal(await input.requestPermission!({ title: 'Late permission', locations: [], options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] }), 'cancelled');
        resolve({ reply: '', model: null, usage: null });
      }; }); }
      input.onChunk('streamed ');
      input.onToolResult('read', 'worker file');
      const choice = await input.requestPermission!({ title: 'Read worker file?', locations: [], options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }] });
      assert.equal(choice, 'allow-once');
      return { reply: 'worker reply', model: null, usage: null };
    },
    listCommands: async () => [],
    listModels: async () => ({ models: [{ id: 'helper-model', name: 'Helper model', reasoningEfforts: [{ id: 'high', name: 'High' }] }], currentModelId: null, reasoningEfforts: [], currentReasoningEffortId: null, contextUsage: null }),
    setModel: async () => {}, setReasoningEffort: async () => {},
    steerTurn: async (_key, message) => { steered = message; return { outcome: 'injected' }; },
    cancelTurn: async () => { cancelled++; }
  };
  const app = express();
  app.use(express.json());
  app.use('/api/worker-chat', createWorkerChatRouter({ node: { role: 'worker', central_url: 'https://central.test' }, nodeId: 'worker', profiles: async () => [profile], adapter: () => adapter, sessions: { stateDir: join(root, 'worker-state') } }));
  const server = createServer(app);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const registry = new RegistryService(join(root, 'central-registry.json'));
  registry.registerNode({ node_id: 'worker', display_name: 'Worker', advertised_url: url, version: '0.1.0', schema_digest: COORDINATOR_SCHEMA_DIGEST, transport_mode: 'loopback', secret_ref: 'env:WORKER_CHAT_TEST_TOKEN', profiles: ['demo'] });
  const connection = workerChatConnection(registry, 'worker', 'demo', profile);
  const remote = connection.adapter('claude', 'test-session');
  const catalog = await remote.listModels({ key: 'demo#test-session', profile: 'demo' });
  assert.deepEqual(catalog.models[0].reasoningEfforts, [{ id: 'high', name: 'High' }]);
    const helper = await connection.request<import('./managerChat/helperTasks.js').HelperTaskResult>({
      action: 'helper-task', kind: 'chat_title', sourceBackend: 'claude', sourceBackendInstance: null,
      message: 'Fix worker auth', fallback: 'Fix worker auth',
      preference: { profile: 'demo', sourceBackend: 'claude', sourceBackendInstance: null, enabled: true,
        backend: 'claude', backendInstance: null, model: 'helper-model' }
    });
    assert.deepEqual(helper, {
      kind: 'chat_title', text: 'Worker auth', generated: true, backend: 'claude', backendInstance: null,
      requestedModel: 'helper-model', effectiveModel: 'helper-model', actualModel: 'helper-model',
      fallbackReason: null, usage: null, latencyMs: helper.latencyMs
    });
    const bad = await fetch(`${url}/api/worker-chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodeId: 'worker', action: 'run', profile: 'demo', repo: profile.repo, provider: profile.provider, origin: new URL(profile.web_url).origin, sessionId: 'bad-turn', backend: 'claude', prompt: 'bad' }) });
    assert.equal(bad.status, 400);
    assert.equal(getSession('demo', 'bad-turn', { stateDir: join(root, 'worker-state') }), null, 'invalid input must not create a workspace');
    const chunks: string[] = [];
    const result = await remote.runTurn({ key: 'central-conversation-key', profile: 'demo' }, {
      prompt: 'read', history: [], cwd: '/forbidden-central-path',
      onChunk: chunk => chunks.push(chunk), onToolResult: (name, text) => chunks.push(`${name}:${text}`),
      requestPermission: async request => { assert.equal(request.title, 'Read worker file?'); return 'allow-once'; }
    });
    assert.deepEqual(result, { reply: 'worker reply', model: null, usage: null });
    assert.deepEqual(chunks, ['streamed ', 'read:worker file']);
    assert.equal(calls, 1);
    const pending = remote.runTurn({ key: 'central-conversation-key', profile: 'demo' }, { prompt: 'wait', history: [], onChunk() {}, onToolResult() {} });
    const stopped = assert.rejects(pending);
    await running;
    await remote.steerTurn('central-conversation-key', 'use the other file');
    assert.equal(steered, 'use the other file');
    await remote.cancelTurn('central-conversation-key');
    await stopped;
    assert.equal(cancelled, 1);
    await assert.rejects(connection.request({ action: 'prepare', backend: 'claude', sessionId: 'test-session' }), /409/, 'Stop must not free a workspace while its process is still running');
    await finishExecution();
    await new Promise(resolve => setImmediate(resolve));
    await connection.request({ action: 'prepare', backend: 'claude', sessionId: 'test-session' });
    assert.throws(() => workerChatConnection(registry, 'worker', 'not-declared', profile), /not registered/);
    await assert.rejects(workerChatConnection(registry, 'worker', 'demo', { ...profile, web_url: 'https://other-gitlab.test/team/repo' }).request({ action: 'prepare', backend: 'claude', sessionId: 'test-session' }), /409/);
});

test('a worker opens a worktree-less PR chat in its checkout (#1276)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gah-worker-pr-chat-'));
  const cwd = join(root, 'checkout');
  mkdirSync(cwd);
  for (const args of [['init', '--quiet', '--initial-branch=main'], ['config', 'user.email', 'test@gah'], ['config', 'user.name', 'Test'], ['commit', '--quiet', '--allow-empty', '-m', 'initial']]) execFileSync('git', args, { cwd });
  const profile: ProfileSummary = { ...JSON.parse(readFileSync(new URL('../tests/fixtures/gah/responses/profile-list.json', import.meta.url), 'utf8'))[0], name: 'demo', local_path: cwd, worktree_base: join(root, 'worktrees') };
  const adapter = { id: 'claude' } as ManagerAdapter;
  const released: string[] = [];
  const app = express();
  app.use(express.json());
  app.use('/api/worker-chat', createWorkerChatRouter({ node: { role: 'worker', central_url: 'https://central.test' }, nodeId: 'worker', profiles: async () => [profile], adapter: () => adapter, release: async key => { released.push(key); }, sessions: { stateDir: join(root, 'state') } }));
  const server = createServer(app);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const create = (extra: Record<string, unknown>) => fetch(`http://127.0.0.1:${address.port}/api/worker-chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'create', profile: 'demo', backend: 'claude', nodeId: 'worker', repo: profile.repo, provider: profile.provider, origin: new URL(profile.web_url!).origin, ...extra })
  });

  const pr = await create({ sessionId: 'pr-session', branch: 'fix/worker', worktree: false });
  assert.equal(pr.status, 201);
  const session = await pr.json() as { branch: string; worktreePath: string | null };
  assert.deepEqual([session.branch, session.worktreePath], ['fix/worker', null]);
  assert.equal(execFileSync('git', ['branch', '--list', 'fix/worker'], { cwd, encoding: 'utf8' }), '', 'no branch is cut for a PR chat');

  assert.equal((await create({ sessionId: 'no-branch', worktree: false })).status, 400);
  assert.equal((await create({ sessionId: 'bad-flag', branch: 'fix/worker', worktree: 'no' })).status, 400);
  const blank = await create({ sessionId: 'blank-session' });
  assert.equal(blank.status, 201);
  assert.ok((await blank.json() as { worktreePath: string | null }).worktreePath?.startsWith(profile.worktree_base));
  const archived = await create({ action: 'archive', sessionId: 'blank-session' });
  assert.equal(archived.status, 200);
  assert.deepEqual(released, ['demo#blank-session']);
});

test('worker picker and turn entry points preserve the explicit profile and full key', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gah-worker-explicit-profile-'));
  const fixture: ProfileSummary = JSON.parse(readFileSync(new URL('../tests/fixtures/gah/responses/profile-list.json', import.meta.url), 'utf8'))[0];
  const profiles = ['team#prod', 'work'].map(name => ({ ...fixture, name, local_path: root }));
  const seen: Array<{ key: string; profile: string }> = [];
  const adapter: ManagerAdapter = {
    id: 'openhands', displayName: 'OpenHands', implemented: true,
    async listModels(conversation) {
      seen.push(conversation);
      return { models: [], currentModelId: null, reasoningEfforts: [], currentReasoningEffortId: null, contextUsage: null };
    },
    async runTurn(conversation) { seen.push(conversation); return { reply: 'ok', model: null, usage: null }; },
    async listCommands() { return []; },
    async setModel() {}, async setReasoningEffort() {}, async cancelTurn() {},
    async steerTurn() { return { outcome: 'injected' }; }
  };
  const app = express();
  app.use(express.json());
  app.use('/api/worker-chat', createWorkerChatRouter({ node: { role: 'worker', central_url: 'https://central.test' }, nodeId: 'worker', profiles: async () => profiles, adapter: () => adapter, sessions: { stateDir: join(root, 'state') } }));
  const server = createServer(app);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  for (const body of [
    { action: 'models', profile: 'team#prod' },
    { action: 'models', profile: 'work', sessionId: 's1' },
    { action: 'run', profile: 'team#prod', requestId: 'turn-1', prompt: 'go', history: [] }
  ]) {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/worker-chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId: 'worker', backend: 'openhands', repo: fixture.repo, provider: fixture.provider, origin: new URL(fixture.web_url!).origin, ...body })
    });
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.deepEqual(seen, [
    { key: 'team#prod', profile: 'team#prod' },
    { key: 'work#s1', profile: 'work' },
    { key: 'team#prod', profile: 'team#prod' }
  ]);
});

test('worker git-diff action serves both modes, rejects unknown modes, and reports worktree-less sessions read-only', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gah-worker-gitdiff-router-'));
  const cwd = join(root, 'checkout');
  mkdirSync(cwd);
  execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd });
  execFileSync('git', ['-C', cwd, 'config', 'user.email', 't@t']);
  execFileSync('git', ['-C', cwd, 'config', 'user.name', 't']);
  writeFileSync(join(cwd, 'base.txt'), 'base\n');
  execFileSync('git', ['-C', cwd, 'add', '.']);
  execFileSync('git', ['-C', cwd, 'commit', '--quiet', '-m', 'init']);
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', origin]);
  execFileSync('git', ['-C', cwd, 'push', '-q', '-u', 'origin', 'main']);
  execFileSync('git', ['-C', cwd, 'switch', '-q', '-c', 'feat/diff']);
  writeFileSync(join(cwd, 'committed.txt'), 'in branch\n');
  execFileSync('git', ['-C', cwd, 'add', 'committed.txt']);
  execFileSync('git', ['-C', cwd, 'commit', '--quiet', '-m', 'branch change']);
  writeFileSync(join(cwd, 'dirty.txt'), 'uncommitted\n');
  writeFileSync(join(cwd, '.env.local'), 'SECRET=1\n');

  const profile: ProfileSummary = { ...JSON.parse(readFileSync(new URL('../tests/fixtures/gah/responses/profile-list.json', import.meta.url), 'utf8'))[0], name: 'demo', local_path: cwd, worktree_base: '' };
  assert.ok(profile.web_url);
  const app = express();
  app.use(express.json());
  app.use('/api/worker-chat', createWorkerChatRouter({ node: { role: 'worker', central_url: 'https://central.test' }, nodeId: 'worker', profiles: async () => [profile], adapter: () => { throw new Error('no turns in this test'); }, sessions: { stateDir: join(root, 'state') } }));
  const server = createServer(app);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const post = (body: Record<string, unknown>) => fetch(`${url}/api/worker-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: 'worker', profile: 'demo', repo: profile.repo, provider: profile.provider, origin: new URL(profile.web_url!).origin, ...body })
  });

  const worktree = await post({ action: 'git-diff', mode: 'worktree' });
  assert.equal(worktree.status, 200);
  const worktreeBody = await worktree.json() as { mode: string; branch: string; patch: string; truncated: boolean; hiddenFiles: string[] };
  assert.equal(worktreeBody.mode, 'worktree');
  assert.equal(worktreeBody.branch, 'feat/diff');
  assert.match(worktreeBody.patch, /dirty\.txt/);
  assert.doesNotMatch(worktreeBody.patch, /SECRET/);
  assert.deepEqual(worktreeBody.hiddenFiles, ['.env.local']);

  const base = await post({ action: 'git-diff', mode: 'base' });
  assert.equal(base.status, 200);
  const baseBody = await base.json() as { mode: string; base: string; patch: string };
  assert.equal(baseBody.mode, 'base');
  assert.equal(baseBody.base, 'main');
  assert.match(baseBody.patch, /committed\.txt/);
  assert.doesNotMatch(baseBody.patch, /dirty\.txt/);

  // Unknown modes are rejected, never treated as 'worktree'.
  const badMode = await post({ action: 'git-diff', mode: 'everything' });
  assert.equal(badMode.status, 400);

  // A worktree-less (read-only) session reports readOnly instead of erroring.
  const session = await createSession({ profile: 'demo', profileInfo: { repo_id: 'repo', local_path: cwd, worktree_base: '' }, backend: 'claude', worktree: false }, { stateDir: join(root, 'state') });
  assert.equal(session.worktreePath, null);
  const readOnly = await post({ action: 'git-diff', mode: 'worktree', sessionId: session.id });
  assert.equal(readOnly.status, 200);
  assert.deepEqual(await readOnly.json(), { mode: 'worktree', branch: session.branch, base: null, patch: '', readOnly: true });

  // An unknown session is a 404, not the profile checkout.
  const unknown = await post({ action: 'git-diff', mode: 'worktree', sessionId: 'does-not-exist' });
  assert.equal(unknown.status, 404);

  // An invalid base is a client error, not a 500.
  const badBase = await post({ action: 'git-diff', mode: 'base', base: '--upload-pack=x' });
  assert.equal(badBase.status, 400);
});
