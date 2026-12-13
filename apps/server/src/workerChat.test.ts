import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { ProfileSummary } from '@git-agent-harness/contracts';
import { resolveAdapter, type ManagerAdapter } from './managerChat/registry.js';
import { createWorkerChatRouter } from './workerChat.js';
import { workerChatConnection } from './remoteChat.js';
import { RegistryService } from './registryService.js';
import { getSession } from './managerChat/chatSessions.js';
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

test('scheduled dispatch requires a worker that supports it and stops on disconnect during setup', { timeout: 10_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'gah-worker-scheduled-'));
  const profile: ProfileSummary = {
    ...JSON.parse(readFileSync(new URL('../tests/fixtures/gah/responses/profile-list.json', import.meta.url), 'utf8'))[0],
    name: 'demo', local_path: root
  };
  let legacy = true;
  let legacyLaunches = 0;
  let entered!: () => void;
  let resume!: () => void;
  let closed!: () => void;
  let completed!: () => void;
  const setup = new Promise<void>(resolve => { entered = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  const disconnected = new Promise<void>(resolve => { closed = resolve; });
  const settled = new Promise<void>(resolve => { completed = resolve; });
  let dispatched = 0;
  const adapter: ManagerAdapter = {
    ...resolveAdapter('claude'),
    async runTurn() {
      dispatched++;
      return { reply: 'scheduled reply', model: null, usage: null };
    }
  };
  let holdConfirmation = false;
  let closeAfterConfirmation = false;
  let closeAdmission: (() => void) | undefined;
  let confirming!: () => void;
  let confirmationClosed!: () => void;
  const confirmation = new Promise<void>(resolve => { confirming = resolve; });
  const closedConfirmation = new Promise<void>(resolve => { confirmationClosed = resolve; });
  const app = express();
  app.use(express.json());
  app.use('/api/worker-chat', (req, res, next) => {
    if (holdConfirmation && req.body.action === 'start-scheduled') {
      res.once('close', confirmationClosed);
      confirming();
      if (closeAfterConfirmation) closeAdmission?.();
      return;
    }
    if (legacy) {
      // An intermediate version recognizes run-scheduled and launches
      // immediately. Only the new admission action is unknown to it.
      if (req.body.action === 'run-scheduled') legacyLaunches++;
      return void res.status(400).json({ error: 'Unknown worker chat action.' });
    }
    if (req.body.action === 'prepare-scheduled-turn') {
      res.once('close', () => closed());
      closeAdmission = () => res.destroy();
    }
    next();
  });
  app.use('/api/worker-chat', createWorkerChatRouter({
    node: { role: 'worker', central_url: 'https://central.test' }, nodeId: 'worker', profiles: async () => [profile],
    adapter: async (_backend, _profile, _instance, scheduled) => {
      if (!legacy) assert.equal(scheduled, true);
      entered();
      await release;
      completed();
      return adapter;
    }
  }));
  const server = createServer(app);
  t.after(async () => {
    resume();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const registry = new RegistryService(join(root, 'registry.json'));
  registry.registerNode({ node_id: 'worker', display_name: 'Worker', advertised_url: `http://127.0.0.1:${address.port}`, version: '0.1.0', schema_digest: COORDINATOR_SCHEMA_DIGEST, transport_mode: 'loopback', secret_ref: 'env:WORKER_CHAT_TEST_TOKEN', profiles: ['demo'] });
  const remote = workerChatConnection(registry, 'worker', 'demo', profile).adapter('claude', undefined, null, true);
  const send = () => remote.runTurn({ key: 'demo', profile: 'demo' }, { prompt: 'hello', history: [], onChunk() {}, onToolResult() {} });
  await assert.rejects(send(), /rejected scheduled chat/);
  assert.equal(legacyLaunches, 0);

  legacy = false;
  const turn = assert.rejects(send());
  await setup;
  const cancel = assert.rejects(remote.cancelTurn('demo'), /409/);
  await disconnected;
  resume();
  await settled;
  await new Promise<void>(resolve => setImmediate(resolve));
  await Promise.all([turn, cancel]);
  assert.equal(dispatched, 0);

  const requestId = 'confirm-scheduled-test';
  const ready = await fetch(`http://127.0.0.1:${address.port}/api/worker-chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nodeId: 'worker', action: 'prepare-scheduled-turn', profile: 'demo', repo: profile.repo,
      provider: profile.provider, origin: new URL(profile.web_url!).origin,
      backend: 'claude', requestId, prompt: 'hello', history: []
    })
  });
  assert.equal(ready.status, 200);
  assert.equal(dispatched, 0, 'a prepared stream must wait for central confirmation');
  await workerChatConnection(registry, 'worker', 'demo', profile).request({ action: 'start-scheduled', requestId });
  assert.match(await ready.text(), /scheduled reply/);
  assert.equal((await send()).reply, 'scheduled reply', 'central confirms a live scheduled request');
  assert.equal(dispatched, 2);

  holdConfirmation = true;
  const stopping = assert.rejects(send());
  await confirmation;
  await remote.cancelTurn('demo').catch(() => {});
  await Promise.all([stopping, closedConfirmation]);
  assert.equal(dispatched, 2, 'cancellation aborts an outstanding confirmation request');

  closeAfterConfirmation = true;
  await assert.rejects(send(), /terminated|disconnected/i);
  assert.equal(dispatched, 2, 'loss of the ready stream aborts an outstanding confirmation request');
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
