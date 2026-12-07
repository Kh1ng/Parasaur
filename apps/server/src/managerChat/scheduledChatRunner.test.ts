/**
 * Scheduled runs through the real chat path: the fixture `hermes` ACP agent
 * asks for permission and keeps going after a cancelled answer, as a real
 * provider may. Nothing here substitutes the runner.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import type { ScheduledChatTask, ScheduledChatTaskInput } from '@git-agent-harness/contracts';
import { archiveChatSession, createChatSession, sendManagerChatMessage, updateChatSession } from './ManagerChatManager.js';
import { loadLog } from './sessionLog.js';
import { scheduledChatDeps } from './scheduledChatRunner.js';
import { ScheduledChatTargetError } from '../scheduledChatTasks.js';

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures');
const profile = 'scheduled-runner';
const otherProfile = 'scheduled-runner-other';
let stateDir = '';
let gateway: http.Server;
const savedEnv = { ...process.env };
const ask = 'ask permission {"kind":"edit","path":"README.md"}';

before(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'gah-scheduled-runner-'));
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
  // The interactive mode is bypass: a person's turn here auto-approves.
  writeFileSync(join(stateDir, 'manager-chat.json'), JSON.stringify({ permissionMode: 'bypass' }));
});

after(async () => {
  process.env = savedEnv;
  gateway.closeAllConnections();
  await new Promise<void>(done => gateway.close(() => done()));
  rmSync(stateDir, { recursive: true, force: true });
});

function task(input: Partial<ScheduledChatTaskInput> & Partial<ScheduledChatTask> = {}): ScheduledChatTask {
  return {
    name: 'Nightly', prompt: ask, profile, backend: 'hermes', model: null, nodeId: null,
    schedule: { kind: 'interval', every: 1, unit: 'hours' }, target: { kind: 'new' }, enabled: true, allowUnattendedTools: false,
    id: 'task-1', createdAt: '', updatedAt: '', nextRunAt: null, suspendedReason: null, consecutiveFailures: 0, runs: [], chats: [], chatSeq: null,
    ...input
  };
}

const events = (sessionId: string) => (sessionId ? loadLog(profile, { sessionId }, false) : []);

test('an unanswered permission request cancels the whole scheduled turn, even under global bypass', { timeout: 30_000 }, async () => {
  let sessionId = '';
  const result = await scheduledChatDeps({ permissionTimeoutMs: 200 }).run(task(), { onSession: id => { sessionId = id; }, signal: new AbortController().signal });
  assert.equal(result.cancelled, true);
  assert.match(result.reason ?? '', /unanswered/);
  const log = events(sessionId);
  assert.ok(log.some(event => event.type === 'permission/request'), 'the request waited for a person');
  assert.ok(!log.some(event => event.type === 'permission/decision' && event.autoApproved), 'nothing was auto-approved');
  assert.ok(!log.some(event => event.type === 'assistant/message'), 'the provider did not finish the turn');
  assert.ok(log.some(event => event.type === 'turn/end' && event.reason.kind === 'cancelled'));
});

test('a task that allows unattended tool use gets the global mode, as a person would', { timeout: 30_000 }, async () => {
  let sessionId = '';
  const result = await scheduledChatDeps({ permissionTimeoutMs: 10_000 }).run(task({ allowUnattendedTools: true }), { onSession: id => { sessionId = id; }, signal: new AbortController().signal });
  assert.equal(result.cancelled, false);
  assert.ok(events(sessionId).some(event => event.type === 'permission/decision' && event.autoApproved));
});

test('a continued chat runs on the pinned backend whatever the chat was switched to', { timeout: 30_000 }, async () => {
  const chat = await createChatSession(profile, 'hermes');
  // What any paired device can do through ordinary chat controls.
  updateChatSession(profile, chat.id, { backend: 'codex', model: 'injected-model' });
  const pinned = task({ prompt: 'hello', target: { kind: 'session', sessionId: chat.id } });
  const result = await scheduledChatDeps().run(pinned, { onSession: () => undefined, signal: new AbortController().signal });
  assert.equal(result.cancelled, false);
  const reply = events(chat.id).filter(event => event.type === 'assistant/message').at(-1);
  assert.equal(reply?.type === 'assistant/message' ? reply.backend : null, 'hermes');
});

test('targets are checked at save and at run: reserved, archived, foreign and moved chats', { timeout: 30_000 }, async () => {
  const deps = scheduledChatDeps();
  const permanent = { name: 'ScheduledChatTargetError', permanent: true };
  const chat = await createChatSession(profile, 'hermes');
  const inspected = await deps.inspect(task({ target: { kind: 'session', sessionId: chat.id } }));
  assert.equal(inspected.nodeId, null);
  await assert.rejects(deps.inspect(task({ target: { kind: 'session', sessionId: 'default' } })), permanent);
  await assert.rejects(deps.inspect(task({ profile: otherProfile, target: { kind: 'session', sessionId: chat.id } })), permanent);
  await assert.rejects(deps.inspect(task({ target: { kind: 'session', sessionId: chat.id }, nodeId: 'some-worker' })), permanent);
  await assert.rejects(deps.inspect(task({ profile: 'no-such-project' })), permanent);
  // A foreign write since the last run refuses unattended tool use.
  const armed = task({ prompt: 'hello', allowUnattendedTools: true, target: { kind: 'session', sessionId: chat.id }, chatSeq: inspected.chatSeq });
  await sendManagerChatMessage(profile, 'note from someone else', 'device-turn', chat.id);
  await assert.rejects(deps.run(armed, { onSession: () => undefined, signal: new AbortController().signal }), (error: unknown) =>
    error instanceof ScheduledChatTargetError && error.permanent && /wrote to this chat/.test(error.message));
  await archiveChatSession(profile, chat.id);
  await assert.rejects(deps.run(task({ prompt: 'hello', target: { kind: 'session', sessionId: chat.id } }), { onSession: () => undefined, signal: new AbortController().signal }), permanent);
});

test('aborting a scheduled run stops its turn', { timeout: 30_000 }, async () => {
  const controller = new AbortController();
  let sessionId = '';
  const running = scheduledChatDeps({ permissionTimeoutMs: 60_000 }).run(task(), { onSession: id => { sessionId = id; }, signal: controller.signal });
  while (!events(sessionId).some(event => event.type === 'permission/request')) await new Promise(done => setTimeout(done, 20));
  controller.abort();
  assert.equal((await running).cancelled, true);
});
