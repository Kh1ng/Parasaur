/**
 * Scheduled runs use the real chat path. The Claude adapter connects to the
 * fixture ACP agent, which asks for permission and can keep going after a
 * cancelled answer.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import type { ScheduledChatTask } from '@git-agent-harness/contracts';
import { archiveChatSession, cancelManagerChatTurn, createChatSession, respondManagerChatPermission, sendManagerChatMessage, updateChatSession } from './ManagerChatManager.js';
import { chatLogPath, loadLog } from './sessionLog.js';
import { chatSessionStoreOptions, getSession, storeSession } from './chatSessions.js';
import { scheduledChatDeps } from './scheduledChatRunner.js';
import { claudeSpawnSpec, createAcpBackend, hermesSpawnSpec } from './acpAdapter.js';
import { resolveAdapter } from './registry.js';
import { terminalKey, terminals } from '../terminals.js';
import { checkScheduledClaudePolicy } from './scheduledClaudePolicy.js';

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures');
const profile = 'scheduled-runner';
const otherProfile = 'scheduled-runner-other';
let stateDir = '';
let gateway: http.Server;
const savedEnv = { ...process.env };
const claude = resolveAdapter('claude');
const originalClaude = { ...claude };
const fixtureAcp = createAcpBackend('Claude', () => ({
  ...hermesSpawnSpec(), claudeSettingsSdk: join(stateDir, 'fixture-settings.mjs')
}));
const ask = 'ask permission {"kind":"edit","path":"README.md"}';

before(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'gah-scheduled-runner-'));
  writeFileSync(join(stateDir, 'fixture-settings.mjs'), 'export const resolveSettings = async () => ({ effective: {} });');
  const checkout = join(stateDir, 'checkout');
  execFileSync('mkdir', ['-p', checkout]);
  for (const args of [['init', '--quiet', '--initial-branch=main'], ['config', 'user.email', 'test@gah'], ['config', 'user.name', 'gah test']]) execFileSync('git', args, { cwd: checkout });
  writeFileSync(join(checkout, 'README.md'), '# repo\n');
  execFileSync('git', ['add', '.'], { cwd: checkout });
  execFileSync('git', ['commit', '--quiet', '-m', 'init'], { cwd: checkout });
  const entry = (name: string) => ({ name, display_name: name, provider: 'github', repo: 'owner/repo', repo_id: 'repo', local_path: checkout,
    worktree_base: join(stateDir, `worktrees-${name}`), web_url: 'https://github.com/owner/repo', max_parallel_workers: null,
    max_open_managed_mrs: 1, manager_wake_autonomy: null, validation_timeout_seconds: 300 });
  writeFileSync(join(stateDir, 'profiles.json'), JSON.stringify([entry(profile), entry(otherProfile)]));
  gateway = http.createServer((req, res) => {
    if (req.url === '/recall') res.end(JSON.stringify({ context: '', memory_count: 0, code: 0, message: 'ok' }));
    else if (req.url === '/capture') res.end(JSON.stringify({ l0_recorded: 1, scheduler_notified: false }));
    else if (req.url === '/session/end') res.end(JSON.stringify({ flushed: true }));
    else res.writeHead(404).end();
  });
  await new Promise<void>(done => gateway.listen(0, '127.0.0.1', done));
  Object.assign(process.env, {
    PATH: `${join(fixtures, 'hermes')}:${process.env.PATH}`,
    PARASAUR_BINARY: join(fixtures, 'gah', 'gah'),
    PARASAUR_FIXTURE_PROFILE_LIST: join(stateDir, 'profiles.json'),
    PARASAUR_CHAT_STATE_DIR: join(stateDir, 'chat'),
    PARASAUR_GATEWAY_SETTINGS_PATH: join(stateDir, 'gateway.json'),
    PARASAUR_MANAGER_CHAT_SETTINGS_PATH: join(stateDir, 'manager-chat.json'),
    TDAI_GATEWAY_URL: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`
  });
  Object.assign(claude, fixtureAcp);
  // The interactive mode is bypass: a person's turn here auto-approves.
  writeFileSync(join(stateDir, 'manager-chat.json'), JSON.stringify({ permissionMode: 'bypass' }));
});

after(async () => {
  fixtureAcp.dispose();
  Object.assign(claude, originalClaude);
  process.env = savedEnv;
  gateway.closeAllConnections();
  await new Promise<void>(done => gateway.close(() => done()));
  rmSync(stateDir, { recursive: true, force: true });
});

function task(input: Partial<ScheduledChatTask> = {}): ScheduledChatTask {
  return {
    name: 'Nightly', prompt: ask, profile, backend: 'claude', model: 'mock-default', nodeId: null,
    schedule: { kind: 'interval', every: 1, unit: 'hours' }, target: { kind: 'new' }, enabled: true,
    id: 'task-1', createdAt: '', updatedAt: '', nextRunAt: null, retryAt: null, suspendedReason: null, consecutiveFailures: 0, runs: [], chats: [],
    ...input
  };
}

const events = (sessionId: string) => (sessionId ? loadLog(profile, { sessionId }, false) : []);
const hooks = (signal = new AbortController().signal) => ({ onSession: () => undefined, signal });
const until = async (check: () => boolean) => { while (!check()) await new Promise(done => setTimeout(done, 20)); };

test('inspection, the runner and direct scheduled sends reject backends that bypass permission requests', async (t) => {
  const deps = scheduledChatDeps({ resolveProject: async () => { throw new Error('Unexpected project lookup'); } });
  const chat = await createChatSession(profile, 'claude', null, 'Unsafe backend test');
  for (const backend of ['agy', 'openhands']) {
    const input = task({ backend });
    const unavailable = { name: 'ScheduledChatTargetError', permanent: true, message: /permission/ };
    await assert.rejects(deps.inspect(input), unavailable);
    await assert.rejects(deps.run(input, hooks()), unavailable);
    const runTurn = t.mock.method(resolveAdapter(backend), 'runTurn', async () => ({ reply: 'unsafe', model: null, usage: null }));
    await assert.rejects(sendManagerChatMessage(profile, 'hello', undefined, chat.id, undefined, undefined, {
      scheduled: { backend, model: null, historyLimit: 40, permissionTimeoutMs: 200, signal: hooks().signal }
    }), /permission/);
    assert.equal(runTurn.mock.callCount(), 0);
  }
  assert.deepEqual(events(chat.id), []);
});

test('a scheduled quota handoff passes over AGY and OpenHands to a permission-aware backend', { timeout: 30_000 }, async (t) => {
  const chat = await createChatSession(profile, 'claude', null, 'Scheduled quota test');
  const previous = process.env.PARASAUR_FIXTURE_QUOTA_ROUTES;
  t.after(() => {
    if (previous === undefined) delete process.env.PARASAUR_FIXTURE_QUOTA_ROUTES;
    else process.env.PARASAUR_FIXTURE_QUOTA_ROUTES = previous;
  });
  process.env.PARASAUR_FIXTURE_QUOTA_ROUTES = '["agy","openhands","codex"]';
  t.mock.method(claude, 'runTurn', async () => { throw new Error("You've hit your usage limit."); });
  const agy = t.mock.method(resolveAdapter('agy'), 'runTurn', async () => { throw new Error('AGY quota exhausted'); });
  const openhands = t.mock.method(resolveAdapter('openhands'), 'runTurn', async () => ({ reply: 'unsafe', model: null, usage: null }));
  t.mock.method(resolveAdapter('codex'), 'runTurn', async () => ({ reply: 'safe', model: null, usage: null }));
  const { turn } = await sendManagerChatMessage(profile, 'hello', undefined, chat.id, undefined, undefined, {
    scheduled: { backend: 'claude', model: null, historyLimit: 40, permissionTimeoutMs: 200, signal: hooks().signal }
  });
  assert.equal(turn.backend, 'codex');
  assert.equal(agy.mock.callCount(), 0);
  assert.equal(openhands.mock.callCount(), 0);
});

test('aborting while model discovery is pending cancels the run', { timeout: 30_000 }, async (t) => {
  const controller = new AbortController();
  t.mock.method(claude, 'listModels', () => {
    setImmediate(() => controller.abort());
    return new Promise<never>(() => {});
  });
  assert.deepEqual(await scheduledChatDeps().run(task(), hooks(controller.signal)), { cancelled: true });
});

test('an unanswered permission request cancels the whole scheduled turn, even under global bypass', { timeout: 30_000 }, async () => {
  let sessionId = '';
  const result = await scheduledChatDeps({ permissionTimeoutMs: 200 }).run(task(), { onSession: id => { sessionId = id; }, signal: new AbortController().signal });
  assert.equal(result.cancelled, true);
  assert.match(result.reason ?? '', /unanswered/);
  const log = events(sessionId);
  assert.ok(log.some(event => event.type === 'permission/request'), 'the request waited for a person');
  assert.ok(log.some(event => event.type === 'permission/decision' && event.optionId === 'cancelled' && !event.autoApproved), 'the timeout is journaled as the decision');
  assert.ok(!log.some(event => event.type === 'assistant/message'), 'the provider did not finish the turn');
  assert.ok(log.some(event => event.type === 'turn/end' && event.reason.kind === 'cancelled'));
  assert.equal(result.chat?.title, 'Nightly');
});

test('scheduled permission approves only a single request', { timeout: 30_000 }, async t => {
  const chat = await createChatSession(profile, 'claude', null, 'One-time permission test');
  const once = { optionId: 'once', kind: 'allow_once', name: 'Allow once' };
  const always = { optionId: 'always', kind: 'allow_always', name: 'Always allow' };
  const runTurn: typeof claude.runTurn = async (_conversation, input) => {
    const first = input.requestPermission!({ title: 'Read README?', locations: [], options: [once, always] });
    const overlapping = input.requestPermission!({ title: 'Read another file?', locations: [], options: [once, always] });
    assert.deepEqual(await Promise.all([first, overlapping]), [once.optionId, 'cancelled']);
    return { reply: 'done', model: null, usage: null };
  };
  t.mock.method(claude, 'runTurn', runTurn);
  const result = await sendManagerChatMessage(profile, 'hello', undefined, chat.id, undefined, undefined, {
    onPermission: async event => {
      assert.equal(event.title, 'Read README?');
      assert.deepEqual(event.options, [once]);
      assert.equal(await respondManagerChatPermission(profile, chat.id, event.permissionId, always.optionId), false);
      assert.equal(await respondManagerChatPermission(profile, chat.id, event.permissionId, once.optionId), true);
    },
    scheduled: { backend: 'claude', model: null, historyLimit: 40, permissionTimeoutMs: 1_000, signal: hooks().signal }
  });
  assert.equal(result.cancelled, false);
});

test('a failed timeout journal write still cancels the scheduled turn', { timeout: 30_000 }, async t => {
  const chat = await createChatSession(profile, 'claude', null, 'Timeout journal test');
  const path = chatLogPath(profile, { sessionId: chat.id });
  const backup = path + '.test-backup';
  let moved = false;
  const restore = () => {
    if (!moved) return;
    rmSync(path, { recursive: true });
    renameSync(backup, path);
    moved = false;
  };
  t.after(restore);
  const logError = t.mock.method(console, 'error', (message: string) => {
    if (message === '[managerChat] could not record permission timeout:') restore();
  });
  const result = await sendManagerChatMessage(profile, ask, undefined, chat.id, undefined, undefined, {
    onPermission: async () => {
      renameSync(path, backup);
      mkdirSync(path);
      moved = true;
    },
    scheduled: { backend: 'claude', model: null, historyLimit: 40, permissionTimeoutMs: 300, signal: hooks().signal }
  });
  assert.equal(result.cancelled, true);
  assert.equal(logError.mock.callCount(), 1);
  assert.ok(events(chat.id).some(event => event.type === 'turn/end' && event.reason.kind === 'cancelled'));
});

test('scheduled Claude refuses settings that can override supervised permissions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gah-scheduled-claude-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  const cwd = join(root, 'project');
  mkdirSync(config);
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: config };
  const sdkPath = claudeSpawnSpec().claudeSettingsSdk!;
  const signal = new AbortController().signal;

  writeFileSync(join(config, 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash'] } }));
  await checkScheduledClaudePolicy(sdkPath, cwd, env, signal);

  writeFileSync(join(config, 'settings.json'), JSON.stringify({
    hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: 'true' }] }] }
  }));
  await assert.rejects(checkScheduledClaudePolicy(sdkPath, cwd, env, signal), /requires an approval policy/);

  // OS-managed files belong to the host. Substitute the SDK's returned
  // policy for this case so the test does not touch any host configuration.
  const managedSDK = join(root, 'managed.mjs');
  writeFileSync(managedSDK, 'export const resolveSettings = async () => ({ effective: { allowManagedPermissionRulesOnly: true } });');
  await assert.rejects(checkScheduledClaudePolicy(managedSDK, cwd, env, signal), /requires an approval policy/);
});

test('scheduled ACP conversations do not reuse the interactive provider session', { timeout: 30_000 }, async () => {
  const chat = await createChatSession(profile, 'claude', null, 'Separate provider sessions');
  await sendManagerChatMessage(profile, 'report provider session', undefined, chat.id);
  await sendManagerChatMessage(profile, 'report provider session', undefined, chat.id, undefined, undefined, {
    scheduled: { backend: 'claude', model: null, historyLimit: 40, permissionTimeoutMs: 200, signal: hooks().signal }
  });
  await sendManagerChatMessage(profile, 'report provider session', undefined, chat.id);
  const replies = events(chat.id).flatMap(event => event.type === 'assistant/message' ? [event.text] : []);
  assert.equal(replies.length, 3);
  assert.match(replies[0], /^\d+:mock-\d+$/);
  const scheduled = /^(\d+:mock-\d+):default:(.+)$/.exec(replies[1]);
  assert.ok(scheduled);
  assert.deepEqual(JSON.parse(scheduled[2]), { settings: { permissions: { ask: ['*'] }, disableAllHooks: true } });
  assert.match(replies[2], /^\d+:mock-\d+$/);
  const processes = replies.map(reply => reply.split(':', 1)[0]);
  assert.equal(new Set(processes).size, 3);
});

test('scheduled ACP dispatch refuses a model unavailable in the actual session', { timeout: 30_000 }, async () => {
  const chat = await createChatSession(profile, 'claude', null, 'Unavailable model test');
  await assert.rejects(sendManagerChatMessage(profile, 'hello', undefined, chat.id, undefined, undefined, {
    scheduled: { backend: 'claude', model: 'missing-model', historyLimit: 40, permissionTimeoutMs: 200, signal: hooks().signal }
  }), /scheduled model.*not available/i);
  assert.ok(!events(chat.id).some(event => event.type === 'assistant/message'));
});

test('a continued chat runs on the pinned backend whatever the chat was switched to', { timeout: 30_000 }, async () => {
  const chat = await createChatSession(profile, 'claude');
  // What any paired device can do through ordinary chat controls.
  updateChatSession(profile, chat.id, { backend: 'codex', model: 'injected-model' });
  const result = await scheduledChatDeps().run(task({ prompt: 'hello', model: 'mock-strong', target: { kind: 'session', sessionId: chat.id } }), hooks());
  assert.equal(result.cancelled, false);
  const reply = events(chat.id).filter(event => event.type === 'assistant/message').at(-1);
  assert.deepEqual(reply?.type === 'assistant/message' ? [reply.backend, reply.model] : null, ['claude', 'mock-strong']);
});

test('targets are checked at save and at run: project, node, model, reserved, foreign and archived chats', { timeout: 30_000 }, async () => {
  const deps = scheduledChatDeps();
  const permanent = { name: 'ScheduledChatTargetError', permanent: true };
  const chat = await createChatSession(profile, 'claude');
  assert.deepEqual(await deps.inspect(task({ target: { kind: 'session', sessionId: chat.id } })), { nodeId: null });
  await assert.rejects(deps.inspect(task({ target: { kind: 'session', sessionId: 'default' } })), permanent);
  await assert.rejects(deps.inspect(task({ profile: otherProfile, target: { kind: 'session', sessionId: chat.id } })), permanent);
  await assert.rejects(deps.inspect(task({ target: { kind: 'session', sessionId: chat.id }, nodeId: 'some-worker' })), permanent);
  await assert.rejects(deps.inspect(task({ profile: 'no-such-project' })), permanent);
  await assert.rejects(deps.inspect(task({ nodeId: 'ghost-node' })), permanent);
  await assert.rejects(deps.inspect(task({ model: 'no-such-model' })), permanent);
  await assert.rejects(deps.inspect(task({ model: null })), permanent);
  await archiveChatSession(profile, chat.id);
  await assert.rejects(deps.run(task({ prompt: 'hello', target: { kind: 'session', sessionId: chat.id } }), hooks()), permanent);
});

test('aborting a scheduled run stops its turn', { timeout: 30_000 }, async () => {
  const controller = new AbortController();
  let sessionId = '';
  const running = scheduledChatDeps({ permissionTimeoutMs: 60_000 }).run(task(), { onSession: id => { sessionId = id; }, signal: controller.signal });
  await until(() => events(sessionId).some(event => event.type === 'permission/request'));
  controller.abort();
  assert.equal((await running).cancelled, true);
});

test('a scheduled run aborted while queued behind another turn never reaches the provider', { timeout: 30_000 }, async () => {
  const chat = await createChatSession(profile, 'claude');
  const human = sendManagerChatMessage(profile, 'do a dangerous thing', 'human-turn', chat.id);
  await until(() => events(chat.id).some(event => event.type === 'permission/request'));
  const controller = new AbortController();
  const scheduled = scheduledChatDeps().run(task({ prompt: 'scheduled hello', target: { kind: 'session', sessionId: chat.id } }), hooks(controller.signal));
  await new Promise(done => setTimeout(done, 200));
  controller.abort();
  await cancelManagerChatTurn(profile, chat.id);
  await human;
  assert.equal((await scheduled).cancelled, true);
  assert.ok(!events(chat.id).some(event => event.type === 'user/message' && event.text.includes('scheduled hello')));
});

test('a queued scheduled run suspends if the chat moved while it waited', { timeout: 30_000 }, async () => {
  const chat = await createChatSession(profile, 'claude', null, 'Move while queued');
  const human = sendManagerChatMessage(profile, 'do a dangerous thing', 'human-turn', chat.id);
  await until(() => events(chat.id).some(event => event.type === 'permission/request'));
  const scheduled = sendManagerChatMessage(profile, 'scheduled hello', undefined, chat.id, undefined, undefined, {
    scheduled: { backend: 'claude', model: null, historyLimit: 40, permissionTimeoutMs: 200, expectedNodeId: chat.nodeId ?? null, signal: hooks().signal }
  });
  const refused = assert.rejects(scheduled, { name: 'ScheduledChatTargetError', permanent: true, message: /moved to another node/ });
  storeSession({ ...getSession(profile, chat.id, chatSessionStoreOptions)!, nodeId: 'new-worker' }, chatSessionStoreOptions);
  await cancelManagerChatTurn(profile, chat.id);
  await human;
  await refused;
  assert.equal(getSession(profile, chat.id, chatSessionStoreOptions)?.nodeId, 'new-worker');
  assert.ok(!events(chat.id).some(event => event.type === 'user/message' && event.text.includes('scheduled hello')));
});

test('a scheduled run blocked in a lookup still ends when aborted', { timeout: 30_000 }, async () => {
  const controller = new AbortController();
  const blocked = scheduledChatDeps({ resolveProject: () => new Promise(() => undefined) }).run(task(), hooks(controller.signal));
  setTimeout(() => controller.abort(), 20);
  assert.equal((await blocked).cancelled, true);
});

test('retention archives a chat only as its run left it; a renamed or used chat is the user\'s', { timeout: 30_000 }, async (t) => {
  const deps = scheduledChatDeps();
  const runOnce = async () => {
    let sessionId = '';
    const result = await deps.run(task({ prompt: 'hello' }), { onSession: id => { sessionId = id; }, signal: new AbortController().signal });
    return { sessionId, title: result.chat!.title, seq: result.chat!.seq };
  };
  const untouched = await runOnce();
  const renamed = await runOnce();
  const used = await runOnce();
  updateChatSession(profile, renamed.sessionId, { title: 'Mine now' });
  await sendManagerChatMessage(profile, 'a follow-up', 'user-turn', used.sessionId);
  const closeTerminal = t.mock.method(terminals, 'closeKey', async (_key: string) => {
    assert.throws(() => updateChatSession(profile, untouched.sessionId, { title: 'Late rename' }), /being archived/);
  });
  assert.equal(await deps.retire(profile, untouched), 'archived');
  assert.equal(await deps.retire(profile, renamed), 'kept');
  assert.equal(await deps.retire(profile, used), 'kept');
  assert.deepEqual(closeTerminal.mock.calls.map(call => call.arguments), [[terminalKey(profile, untouched.sessionId)]]);
  const archived = (id: string) => getSession(profile, id, chatSessionStoreOptions)?.archivedAt !== null;
  assert.deepEqual([archived(untouched.sessionId), archived(renamed.sessionId), archived(used.sessionId)], [true, false, false]);
});
