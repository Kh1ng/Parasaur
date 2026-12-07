/**
 * Conversation rewind through the chat manager and the HTTP routes:
 * refusals, the append-only log, undo, failed log writes, and the guarantee
 * that files are never touched. The hermes adapter is replaced so no backend
 * process runs.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatSessionSummary } from '@git-agent-harness/contracts';
import { resolveAdapter } from './registry.js';
import {
  createChatSession,
  getSessionView,
  sendManagerChatMessage,
  setChatSessionStoreOptions,
  setSessionLogOptions
} from './ManagerChatManager.js';
import { ChatRewindError, rewindChatSession, undoChatRewind } from './chatRewind.js';
import { appendEvents, foldSession, readLog, seedOpeningMessage } from './sessionLog.js';
import { createServer } from '../server.js';

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
/** Fresh per test: the manager caches profile facts by name. */
let profile = '';
let profiles = 0;

interface Env {
  root: string;
  checkout: string;
  stateDir: string;
  session: ChatSessionSummary;
  worktree: string;
  /** Runs one turn whose backend writes `kept.txt`; resolves once it ends. */
  turn(text: string): Promise<void>;
  /** Starts a turn and resolves while it is still running. */
  startTurn(text: string): Promise<{ finish(): Promise<void> }>;
  userTexts(): string[];
}

function withSession(run: (env: Env) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'gah-chat-rewind-'));
    profile = `rewind-${process.pid}-${++profiles}`;
    const savedEnv = { ...process.env };
    const checkout = join(root, 'checkout');
    mkdirSync(checkout);
    git(checkout, 'init', '--quiet', '--initial-branch=main');
    git(checkout, 'config', 'user.email', 'test@gah');
    git(checkout, 'config', 'user.name', 'gah test');
    writeFileSync(join(checkout, '.gitignore'), '*.log\n');
    writeFileSync(join(checkout, 'kept.txt'), 'start\n');
    git(checkout, 'add', '.');
    git(checkout, 'commit', '--quiet', '-m', 'init');
    const profileList = join(root, 'profiles.json');
    writeFileSync(profileList, JSON.stringify([{
      name: profile, display_name: 'Rewind', provider: 'github', repo: 'owner/repo', repo_id: 'repo',
      local_path: checkout, worktree_base: join(root, 'worktrees'), web_url: 'https://github.com/owner/repo',
      max_parallel_workers: null, max_open_managed_mrs: 1, manager_wake_autonomy: null, validation_timeout_seconds: 300
    }]));
    const stateDir = join(root, 'chat');
    process.env.PARASAUR_BINARY = join(fixtures, 'gah', 'gah');
    process.env.PARASAUR_FIXTURE_PROFILE_LIST = profileList;
    process.env.PARASAUR_CHAT_STATE_DIR = stateDir;
    process.env.PARASAUR_GATEWAY_SETTINGS_PATH = join(root, 'gateway.json');
    process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = join(root, 'manager-chat.json');
    process.env.PARASAUR_COORDINATOR_IDENTITY_PATH = join(root, 'coordinator-identity.json');
    process.env.TDAI_GATEWAY_URL = 'http://127.0.0.1:1';
    setSessionLogOptions({ stateDir });
    setChatSessionStoreOptions({ stateDir });

    const hermes = resolveAdapter('hermes');
    const originalRunTurn = hermes.runTurn;
    let release: (() => void) | null = null;
    hermes.runTurn = async (_conversation, input) => {
      const text = input.prompt.split('\n').at(-1)!;
      writeFileSync(join(input.cwd!, 'kept.txt'), `${text}\n`);
      await new Promise<void>((done) => { release = done; });
      return { reply: `done ${text}`, model: null, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } as never };
    };
    try {
      const session = await createChatSession(profile, 'hermes', null, 'Rewind test');
      const startTurn = async (text: string) => {
        const turn = sendManagerChatMessage(profile, text, `req-${text}`, session.id);
        while (!release) await new Promise((wait) => setTimeout(wait, 5));
        return { finish: async () => { release!(); release = null; await turn; } };
      };
      await run({
        root, checkout, stateDir, session, worktree: session.worktreePath!, startTurn,
        turn: async (text) => (await startTurn(text)).finish(),
        userTexts: () => foldSession(profile, { stateDir, sessionId: session.id }).turns.filter((turn) => turn.role === 'user').map((turn) => turn.text)
      });
    } finally {
      hermes.runTurn = originalRunTurn;
      setSessionLogOptions({ stateDir: undefined });
      setChatSessionStoreOptions({ stateDir: undefined });
      process.env = savedEnv;
      rmSync(root, { recursive: true, force: true });
    }
  };
}

const code = (expected: string) => (error: unknown) => error instanceof ChatRewindError && error.code === expected;
const logPath = (env: Env) => join(env.stateDir, `project-${profile}`, `session-${env.session.id}`, 'session.jsonl');
const log = (env: Env) => readLog(profile, { stateDir: env.stateDir, sessionId: env.session.id });

/** Every byte of the worktree and of the repository's git directory. */
function fingerprint(env: Env): string {
  const hash = createHash('sha256');
  for (const root of [env.worktree, join(env.checkout, '.git')]) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true }).sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)))) {
      const path = join(entry.parentPath, entry.name);
      hash.update(path);
      if (entry.isFile()) hash.update(readFileSync(path));
    }
  }
  return hash.digest('hex');
}

test('a rewind and its undo are refused while a turn runs', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  const running = await env.startTurn('second');
  await assert.rejects(rewindChatSession(profile, env.session.id, 1), code('chat_rewind_busy'));
  await assert.rejects(undoChatRewind(profile, env.session.id), code('chat_rewind_busy'));
  await running.finish();
  assert.deepEqual(env.userTexts(), ['first', 'second']);
}));

test('a rewind and its undo leave the worktree and git state byte for byte unchanged', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  writeFileSync(join(env.worktree, 'untracked.txt'), 'mine\n');
  writeFileSync(join(env.worktree, 'debug.log'), 'ignored\n');
  git(env.worktree, 'add', 'untracked.txt');
  const before = fingerprint(env);

  const result = await rewindChatSession(profile, env.session.id, 2);
  assert.equal(fingerprint(env), before);
  assert.equal(result.text, 'second');
  assert.match(result.notice, /new Hermes session seeded with the conversation up to here/);
  assert.match(result.notice, /Files were left exactly as they are/);
  assert.deepEqual(env.userTexts(), ['first']);

  await undoChatRewind(profile, env.session.id);
  assert.equal(fingerprint(env), before);
  assert.deepEqual(env.userTexts(), ['first', 'second']);
}));

test('the log stays append-only, keeps usage, and turn and sequence numbers keep increasing', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  const before = log(env);
  const highest = Math.max(...before.map((event) => event.seq));
  await rewindChatSession(profile, env.session.id, 2);
  const after = log(env);
  assert.deepEqual(after.slice(0, before.length), before, 'the rewind only appends');
  assert.equal(after.filter((event) => event.type === 'assistant/message').length, 2, 'usage of the hidden turn stays in the log');

  await env.turn('second, edited');
  await assert.rejects(undoChatRewind(profile, env.session.id), code('chat_rewind_nothing_to_undo'), 'a new message ends the undo');
  assert.deepEqual(env.userTexts(), ['first', 'second, edited']);
  const replacement = log(env).find((event) => event.type === 'user/message' && event.text === 'second, edited')!;
  assert.equal(replacement.turn, 3, 'the replacement message gets a new turn number');
  assert.ok(replacement.seq > highest);
  await assert.rejects(rewindChatSession(profile, env.session.id, 2), code('chat_rewind_not_found'), 'a hidden message cannot be targeted');
}));

test('a failed log write leaves the transcript as it was, and the operation can be retried', { timeout: 30_000, skip: process.getuid?.() === 0 && 'root ignores file permissions' }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  chmodSync(logPath(env), 0o444);
  try {
    await assert.rejects(rewindChatSession(profile, env.session.id, 2), code('chat_rewind_failed'));
  } finally {
    chmodSync(logPath(env), 0o644);
  }
  assert.deepEqual(env.userTexts(), ['first', 'second']);
  assert.equal(getSessionView(profile, env.session.id).rewind?.undo, false);
  await rewindChatSession(profile, env.session.id, 2);
  assert.deepEqual(env.userTexts(), ['first']);

  chmodSync(logPath(env), 0o444);
  try {
    await assert.rejects(undoChatRewind(profile, env.session.id), code('chat_rewind_failed'));
  } finally {
    chmodSync(logPath(env), 0o644);
  }
  assert.deepEqual(env.userTexts(), ['first']);
  assert.equal(getSessionView(profile, env.session.id).rewind?.undo, true, 'the undo is still offered');
  await undoChatRewind(profile, env.session.id);
  assert.deepEqual(env.userTexts(), ['first', 'second']);
}));

test('the undo control comes from the session view', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  assert.deepEqual(getSessionView(profile, env.session.id).rewind, { undo: false });
  await rewindChatSession(profile, env.session.id, 2);
  // A reload reads the same view.
  assert.deepEqual(getSessionView(profile, env.session.id).rewind, { undo: true });
  await undoChatRewind(profile, env.session.id);
  assert.deepEqual(getSessionView(profile, env.session.id).rewind, { undo: false });
}));

test('the opening message of a seeded chat cannot be rewound to', { timeout: 30_000 }, withSession(async (env) => {
  seedOpeningMessage(profile, 'Review pull request #7', { stateDir: env.stateDir, sessionId: env.session.id });
  await env.turn('first');
  await assert.rejects(rewindChatSession(profile, env.session.id, 1), code('chat_rewind_seed'));
  assert.equal(foldSession(profile, { stateDir: env.stateDir, sessionId: env.session.id }).turns[0].turn, undefined);
}));

test('a planning chat seeded before the seed flag cannot be rewound to its opening message', { timeout: 30_000 }, withSession(async (env) => {
  appendEvents(profile, [
    { type: 'turn/start', seq: 1, turn: 1, timestamp: 1000 },
    { type: 'user/message', seq: 2, turn: 1, text: 'Plan the release', source: 'prompt', timestamp: 1000 },
    { type: 'turn/end', seq: 3, turn: 1, reason: { kind: 'complete' }, timestamp: 1000 }
  ], { stateDir: env.stateDir, sessionId: env.session.id });
  await env.turn('first');
  await assert.rejects(rewindChatSession(profile, env.session.id, 1), code('chat_rewind_seed'));
}));

test('observed skills ignore turns hidden by a rewind', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  const opts = { stateDir: env.stateDir, sessionId: env.session.id };
  const seq = Math.max(...log(env).map((event) => event.seq));
  appendEvents(profile, [
    { type: 'skills/applied', seq: seq + 1, turn: 1, backend: 'hermes', source: 'session', skills: [{ id: 'kept', version: '1' }], timestamp: 1 },
    { type: 'skills/applied', seq: seq + 2, turn: 2, backend: 'hermes', source: 'session', skills: [{ id: 'hidden', version: '1' }], timestamp: 2 }
  ], opts);
  await rewindChatSession(profile, env.session.id, 2);
  const server = http.createServer(createServer({}));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/skills/bindings?profile=${profile}&backend=hermes&sessionId=${env.session.id}`;
    const body = await (await fetch(url)).json() as { observedSkills: { id: string }[] | null };
    assert.deepEqual(body.observedSkills?.map((skill) => skill.id), ['kept']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}));

test('the rewind routes validate input and return stable codes', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  const server = http.createServer(createServer({}));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/manager-chat/sessions/rewind`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const sessionId = env.session.id;
  try {
    assert.equal((await post('', { profile, sessionId })).status, 400, 'turn is required');
    assert.equal((await post('', { profile, sessionId: '../x', turn: 1 })).status, 400);
    assert.equal((await post('', { profile, sessionId, turn: 0 })).status, 400);
    const missing = await post('', { profile, sessionId, turn: 9 });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { error: string }).error, 'chat_rewind_not_found');
    const running = await env.startTurn('third');
    const busy = await post('', { profile, sessionId, turn: 2 });
    assert.equal(busy.status, 409);
    const body = await busy.json() as { error: string; message: string };
    assert.equal(body.error, 'chat_rewind_busy');
    assert.ok(!body.message.includes(env.root), 'no absolute paths in responses');
    await running.finish();
    const rewound = await post('', { profile, sessionId, turn: 2 });
    assert.equal(rewound.status, 200);
    assert.equal((await rewound.json() as { text: string }).text, 'second');
    assert.equal((await post('/undo', { profile, sessionId })).status, 200);
    const again = await post('/undo', { profile, sessionId });
    assert.equal(again.status, 409);
    assert.equal((await again.json() as { error: string }).error, 'chat_rewind_nothing_to_undo');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}));
