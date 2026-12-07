/**
 * Rewind through the chat manager and the HTTP routes: refusals, the
 * append-only log, the recovery record, undo, and storage reclaim. The
 * hermes adapter is replaced so no backend process runs.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatSessionSummary } from '@git-agent-harness/contracts';
import { resolveAdapter } from './registry.js';
import {
  archiveChatSession,
  createChatSession,
  getSessionView,
  sendManagerChatMessage,
  setChatSessionStoreOptions,
  setSessionLogOptions
} from './ManagerChatManager.js';
import { ChatRewindError, previewChatRewind, previewChatUndo, rewindChatSession, undoChatRewind } from './chatRewind.js';
import { checkpointDir } from './chatSessions.js';
import { appendEvents, foldSession, readLog, seedOpeningMessage } from './sessionLog.js';
import { withWorktreeLock } from './chatCheckpoints.js';
import { createServer } from '../server.js';

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
/** Fresh per test: the manager caches profile facts by name. */
let profile = '';
let profiles = 0;

interface Env {
  root: string;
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
        root, stateDir, session, worktree: session.worktreePath!, startTurn,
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
const kept = (env: Env) => readFileSync(join(env.worktree, 'kept.txt'), 'utf8');
/** An undo (or redo) as the dialog does it: preview, then confirm its token. */
const undoWithPreview = async (env: Env, action: 'undo' | 'redo' = 'undo') =>
  undoChatRewind(profile, env.session.id, action, (await previewChatUndo(profile, env.session.id, action)).stateToken);
/** A files rewind as the dialog does it: preview, then confirm its token. */
const rewindFiles = async (env: Env, turn: number) =>
  rewindChatSession(profile, env.session.id, turn, true, (await previewChatRewind(profile, env.session.id, turn)).stateToken);

test('a rewind and its undo are refused while a turn runs', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  const running = await env.startTurn('second');
  await assert.rejects(rewindChatSession(profile, env.session.id, 1, true, 'a'.repeat(64)), code('chat_rewind_busy'));
  await assert.rejects(previewChatRewind(profile, env.session.id, 1), code('chat_rewind_busy'));
  await assert.rejects(undoChatRewind(profile, env.session.id, 'undo', null), code('chat_rewind_busy'));
  await running.finish();
  assert.deepEqual(env.userTexts(), ['first', 'second']);
}));

test('a files rewind restores the checkpoint, keeps the log append-only, and can be undone', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  assert.equal(kept(env), 'second\n');
  const before = readLog(profile, { stateDir: env.stateDir, sessionId: env.session.id });

  const preview = await previewChatRewind(profile, env.session.id, 2);
  assert.deepEqual(preview.fileChanges, [{ action: 'replace', path: 'kept.txt' }]);
  const result = await rewindChatSession(profile, env.session.id, 2, true, preview.stateToken);
  assert.equal(result.text, 'second');
  assert.match(result.notice, /new Hermes session seeded with the conversation up to here/);
  assert.equal(kept(env), 'first\n');
  assert.deepEqual(env.userTexts(), ['first']);

  const raw = readLog(profile, { stateDir: env.stateDir, sessionId: env.session.id });
  assert.deepEqual(raw.slice(0, before.length), before, 'the rewind only appends');
  assert.equal(raw.filter((event) => event.type === 'assistant/message').length, 2, 'usage of the hidden turn stays in the log');

  assert.deepEqual(await undoWithPreview(env), { filesRestored: true });
  assert.equal(kept(env), 'second\n');
  assert.deepEqual(env.userTexts(), ['first', 'second']);
  await assert.rejects(undoChatRewind(profile, env.session.id, 'undo', null), code('chat_rewind_nothing_to_undo'));
}));

test('sending a message after a rewind ends the undo, and turn and sequence numbers keep increasing', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  const highest = Math.max(...readLog(profile, { stateDir: env.stateDir, sessionId: env.session.id }).map((event) => event.seq));
  await rewindChatSession(profile, env.session.id, 2, false, null);
  await env.turn('second, edited');
  await assert.rejects(undoChatRewind(profile, env.session.id, 'undo', null), code('chat_rewind_nothing_to_undo'));
  assert.deepEqual(env.userTexts(), ['first', 'second, edited']);
  const events = readLog(profile, { stateDir: env.stateDir, sessionId: env.session.id });
  const replacement = events.find((event) => event.type === 'user/message' && event.text === 'second, edited')!;
  assert.equal(replacement.turn, 3, 'the replacement message gets a new turn number');
  assert.ok(replacement.seq > highest);
  // Its own checkpoint (files as they were before it: the conversation-only
  // rewind left 'second'), not the discarded turn 2's ('first').
  await rewindFiles(env, 3);
  assert.equal(kept(env), 'second\n');
  await assert.rejects(rewindChatSession(profile, env.session.id, 2, false, null), code('chat_rewind_not_found'), 'a hidden message cannot be targeted');
}));

test('a turn whose checkpoint fails still runs, and its files cannot be rewound', { timeout: 30_000 }, withSession(async (env) => {
  const store = checkpointDir(profile, env.session.id, { stateDir: env.stateDir });
  mkdirSync(dirname(store), { recursive: true });
  writeFileSync(store, 'not a repository');
  await env.turn('first');
  assert.equal(kept(env), 'first\n');
  const preview = await previewChatRewind(profile, env.session.id, 1);
  assert.equal(preview.fileChanges, null);
  assert.match(preview.filesUnavailable!, /No file checkpoint/);
  await assert.rejects(rewindChatSession(profile, env.session.id, 1, true, 'a'.repeat(64)), code('chat_rewind_no_checkpoint'));
  assert.equal(kept(env), 'first\n');
}));

test('a file ignored after the checkpoint survives a files rewind and its undo', { timeout: 30_000 }, withSession(async (env) => {
  writeFileSync(join(env.worktree, '.env.local'), 'OLD=1\n');
  await env.turn('first');
  writeFileSync(join(env.worktree, '.gitignore'), '*.log\n.env.local\n');
  writeFileSync(join(env.worktree, '.env.local'), 'NEW=real-secret\n');
  await rewindFiles(env, 1);
  assert.equal(readFileSync(join(env.worktree, '.env.local'), 'utf8'), 'OLD=1\n');
  await undoWithPreview(env);
  assert.equal(readFileSync(join(env.worktree, '.env.local'), 'utf8'), 'NEW=real-secret\n');
}));

test('a files rewind that fails part way changes neither the files nor the conversation', { timeout: 30_000, skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, withSession(async (env) => {
  mkdirSync(join(env.worktree, 'zz'));
  writeFileSync(join(env.worktree, 'zz', 'locked.txt'), 'z1\n');
  await env.turn('first');
  writeFileSync(join(env.worktree, 'zz', 'locked.txt'), 'z2\n');
  chmodSync(join(env.worktree, 'zz'), 0o555);
  try {
    await assert.rejects(rewindFiles(env, 1), code('chat_rewind_failed'));
  } finally {
    chmodSync(join(env.worktree, 'zz'), 0o755);
  }
  assert.equal(kept(env), 'first\n', 'the path restored before the failure was rolled back');
  assert.equal(readFileSync(join(env.worktree, 'zz', 'locked.txt'), 'utf8'), 'z2\n');
  assert.deepEqual(env.userTexts(), ['first']);
  await assert.rejects(undoChatRewind(profile, env.session.id, 'undo', null), code('chat_rewind_nothing_to_undo'), 'the cancelled rewind is not undoable');
}));

test('the opening message of a seeded chat cannot be rewound to', { timeout: 30_000 }, withSession(async (env) => {
  seedOpeningMessage(profile, 'Review pull request #7', { stateDir: env.stateDir, sessionId: env.session.id });
  await env.turn('first');
  await assert.rejects(rewindChatSession(profile, env.session.id, 1, false, null), code('chat_rewind_seed'));
  assert.equal(foldSession(profile, { stateDir: env.stateDir, sessionId: env.session.id }).turns[0].turn, undefined);
}));

test('reclaiming a session deletes its checkpoint store', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  const store = checkpointDir(profile, env.session.id, { stateDir: env.stateDir });
  assert.ok(existsSync(store));
  await archiveChatSession(profile, env.session.id);
  assert.equal(existsSync(store), false);
}));

test('the rewind routes validate input and return stable codes', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  const server = http.createServer(createServer({}));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/manager-chat/sessions/rewind`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const sessionId = env.session.id;
  try {
    assert.equal((await post('', { profile, sessionId, turn: 1 })).status, 400, 'files is required');
    assert.equal((await post('', { profile, sessionId: '../x', turn: 1, files: false })).status, 400);
    assert.equal((await fetch(`${base}?profile=${profile}&sessionId=${sessionId}&turn=0`)).status, 400);
    const missing = await post('', { profile, sessionId, turn: 9, files: false });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { error: string }).error, 'chat_rewind_not_found');
    const preview = await fetch(`${base}?profile=${profile}&sessionId=${sessionId}&turn=1`);
    assert.equal(preview.status, 200);
    const running = await env.startTurn('second');
    assert.equal((await post('', { profile, sessionId, turn: 1, files: true })).status, 400, 'a files rewind needs the preview token');
    const busy = await post('', { profile, sessionId, turn: 1, files: true, stateToken: 'a'.repeat(64) });
    assert.equal(busy.status, 409);
    const body = await busy.json() as { error: string; message: string };
    assert.equal(body.error, 'chat_rewind_busy');
    assert.ok(!body.message.includes(env.root), 'no absolute paths in responses');
    await running.finish();
    const { stateToken } = await (await fetch(`${base}?profile=${profile}&sessionId=${sessionId}&turn=2`)).json() as { stateToken: string };
    const rewound = await post('', { profile, sessionId, turn: 2, files: true, stateToken });
    assert.equal(rewound.status, 200);
    assert.equal((await post('/undo', { profile, sessionId })).status, 409, 'an undo that changes files needs its preview token');
    const undoPreview = await (await fetch(`${base}/undo?profile=${profile}&sessionId=${sessionId}`)).json() as { stateToken: string };
    assert.equal((await post('/undo', { profile, sessionId, stateToken: undoPreview.stateToken })).status, 200);
    const again = await post('/undo', { profile, sessionId });
    assert.equal(again.status, 409);
    assert.equal((await again.json() as { error: string }).error, 'chat_rewind_nothing_to_undo');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}));

test('an undo whose log write fails leaves files and transcript consistent', { timeout: 30_000, skip: process.getuid?.() === 0 && 'root ignores file permissions' }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  await rewindFiles(env, 2);
  const log = join(env.stateDir, `project-${profile}`, `session-${env.session.id}`, 'session.jsonl');
  chmodSync(log, 0o444);
  try {
    await assert.rejects(undoWithPreview(env));
  } finally {
    chmodSync(log, 0o644);
  }
  assert.equal(kept(env), 'first\n', 'files stay rewound because the transcript does');
  assert.deepEqual(env.userTexts(), ['first']);
  await undoWithPreview(env);
  assert.equal(kept(env), 'second\n');
  assert.deepEqual(env.userTexts(), ['first', 'second']);
}));

test('a planning chat seeded before the seed flag cannot be rewound to its opening message', { timeout: 30_000 }, withSession(async (env) => {
  const opts = { stateDir: env.stateDir, sessionId: env.session.id };
  appendEvents(profile, [
    { type: 'turn/start', seq: 1, turn: 1, timestamp: 1000 },
    { type: 'user/message', seq: 2, turn: 1, text: 'Plan the release', source: 'prompt', timestamp: 1000 },
    { type: 'turn/end', seq: 3, turn: 1, reason: { kind: 'complete' }, timestamp: 1000 }
  ], opts);
  await env.turn('first');
  await assert.rejects(rewindChatSession(profile, env.session.id, 1, false, null), code('chat_rewind_seed'));
}));

test('a slow checkpoint delays the turn only briefly and that turn has no files rewind', { timeout: 30_000 }, withSession(async (env) => {
  process.env.PARASAUR_CHAT_CHECKPOINT_WAIT_MS = '300';
  let unblock!: () => void;
  const held = withWorktreeLock(env.worktree, () => new Promise<void>((done) => { unblock = done; }));
  const started = Date.now();
  await env.turn('first');
  assert.ok(Date.now() - started < 5_000, 'the turn did not wait for the checkpoint');
  unblock();
  await held;
  const turns = foldSession(profile, { stateDir: env.stateDir, sessionId: env.session.id }).turns;
  assert.ok(turns.some((turn) => turn.role === 'system' && /cannot be rewound/.test(turn.text)), 'the transcript says so');
  await assert.rejects(rewindChatSession(profile, env.session.id, 1, true, 'a'.repeat(64)), code('chat_rewind_no_checkpoint'));
}));

test('observed skills ignore turns hidden by a rewind', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  const opts = { stateDir: env.stateDir, sessionId: env.session.id };
  const events = readLog(profile, opts);
  const seq = Math.max(...events.map((event) => event.seq));
  appendEvents(profile, [
    { type: 'skills/applied', seq: seq + 1, turn: 1, backend: 'hermes', source: 'session', skills: [{ id: 'kept', version: '1' }], timestamp: 1 },
    { type: 'skills/applied', seq: seq + 2, turn: 2, backend: 'hermes', source: 'session', skills: [{ id: 'hidden', version: '1' }], timestamp: 2 }
  ], opts);
  await rewindChatSession(profile, env.session.id, 2, false, null);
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

test('undo previews what it replaces, can itself be reversed, and its controls come from the session view', { timeout: 30_000 }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  await rewindFiles(env, 2);
  writeFileSync(join(env.worktree, 'kept.txt'), 'hand edit after the rewind\n');
  assert.deepEqual(getSessionView(profile, env.session.id).rewind, { undo: true, redo: false });

  const preview = await previewChatUndo(profile, env.session.id, 'undo');
  assert.deepEqual(preview.fileChanges, [{ action: 'replace', path: 'kept.txt' }]);
  await assert.rejects(undoChatRewind(profile, env.session.id, 'undo', null), code('chat_rewind_stale'), 'an undo that changes files needs its preview');
  await undoChatRewind(profile, env.session.id, 'undo', preview.stateToken);
  assert.equal(kept(env), 'second\n');
  assert.deepEqual(env.userTexts(), ['first', 'second']);
  assert.deepEqual(getSessionView(profile, env.session.id).rewind, { undo: false, redo: true });

  await undoWithPreview(env, 'redo');
  assert.equal(kept(env), 'hand edit after the rewind\n', 'the edit the undo replaced is back');
  assert.deepEqual(env.userTexts(), ['first']);
  assert.deepEqual(getSessionView(profile, env.session.id).rewind, { undo: true, redo: false });
}));

test('failed undo attempts never evict the files from before the rewind', { timeout: 60_000, skip: process.getuid?.() === 0 && 'root ignores file permissions' }, withSession(async (env) => {
  await env.turn('first');
  await env.turn('second');
  await rewindFiles(env, 2);
  const log = join(env.stateDir, `project-${profile}`, `session-${env.session.id}`, 'session.jsonl');
  for (let attempt = 0; attempt < 11; attempt++) {
    writeFileSync(join(env.worktree, 'kept.txt'), `attempt ${attempt}\n`);
    const { stateToken } = await previewChatUndo(profile, env.session.id, 'undo');
    chmodSync(log, 0o444);
    try {
      await assert.rejects(undoChatRewind(profile, env.session.id, 'undo', stateToken));
    } finally {
      chmodSync(log, 0o644);
    }
  }
  await undoWithPreview(env);
  assert.equal(kept(env), 'second\n');
}));
