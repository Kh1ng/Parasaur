import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changesSince, dropCheckpoints, recordTurnCheckpoint, restoreCheckpoint, turnCheckpoint } from './chatCheckpoints.js';
import { resolveAdapter } from './registry.js';
import {
  ChatRewindBusyError,
  archiveChatSession,
  createChatSession,
  previewChatRewind,
  rewindChatSession,
  sendManagerChatMessage,
  setChatSessionStoreOptions,
  setSessionLogOptions,
  undoChatRewind
} from './ManagerChatManager.js';
import { foldSession } from './sessionLog.js';

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

function repoWithWorktree(root: string): { checkout: string; worktree: string } {
  const checkout = join(root, 'checkout');
  mkdirSync(checkout, { recursive: true });
  git(checkout, 'init', '--quiet', '--initial-branch=main');
  git(checkout, 'config', 'user.email', 'test@gah');
  git(checkout, 'config', 'user.name', 'gah test');
  writeFileSync(join(checkout, '.gitignore'), '*.log\n');
  writeFileSync(join(checkout, 'kept.txt'), 'one\n');
  writeFileSync(join(checkout, 'gone.txt'), 'two\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '--quiet', '-m', 'init');
  const worktree = join(root, 'worktree');
  git(checkout, 'worktree', 'add', '--quiet', '-b', 'gah/chat/repo-s1', worktree);
  return { checkout, worktree };
}

/** Everything a checkpoint must not move: branch tip, index, stash. */
function repoState(worktree: string) {
  return {
    head: git(worktree, 'rev-parse', 'HEAD'),
    branch: git(worktree, 'symbolic-ref', 'HEAD'),
    index: git(worktree, 'ls-files', '--stage'),
    staged: git(worktree, 'diff', '--cached', '--name-status'),
    stash: git(worktree, 'stash', 'list', '--format=%H')
  };
}

test('a checkpoint captures untracked files and leaves branch, index and stash untouched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gah-chat-checkpoint-'));
  try {
    const { worktree } = repoWithWorktree(root);
    writeFileSync(join(worktree, 'kept.txt'), 'stashed\n');
    git(worktree, 'stash', 'push', '--quiet', '-m', 'mine');
    writeFileSync(join(worktree, 'kept.txt'), 'staged\n');
    git(worktree, 'add', 'kept.txt');
    writeFileSync(join(worktree, 'kept.txt'), 'unstaged\n');
    writeFileSync(join(worktree, 'new.txt'), 'untracked\n');
    writeFileSync(join(worktree, 'debug.log'), 'ignored\n');
    const before = repoState(worktree);

    const commit = await recordTurnCheckpoint(worktree, 's1', 3);

    assert.deepEqual(repoState(worktree), before);
    assert.equal(await turnCheckpoint(worktree, 's1', 3), commit);
    assert.equal(git(worktree, 'show', `${commit}:new.txt`), 'untracked');
    assert.equal(git(worktree, 'show', `${commit}:kept.txt`), 'unstaged');
    assert.throws(() => git(worktree, 'cat-file', '-e', `${commit}:debug.log`), 'ignored files stay out');
    assert.deepEqual(await changesSince(worktree, commit), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('restoring a checkpoint is exact and can itself be undone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gah-chat-checkpoint-'));
  try {
    const { checkout, worktree } = repoWithWorktree(root);
    writeFileSync(join(worktree, 'draft.txt'), 'before the turn\n');
    const commit = await recordTurnCheckpoint(worktree, 's1', 1);

    // What an agent's turn might do.
    writeFileSync(join(worktree, 'kept.txt'), 'edited\n');
    rmSync(join(worktree, 'gone.txt'));
    rmSync(join(worktree, 'draft.txt'));
    mkdirSync(join(worktree, 'src'));
    writeFileSync(join(worktree, 'src', 'added.ts'), 'export {}\n');
    writeFileSync(join(worktree, 'build.log'), 'ignored\n');
    assert.deepEqual((await changesSince(worktree, commit)).sort(), ['A\tsrc/added.ts', 'D\tdraft.txt', 'D\tgone.txt', 'M\tkept.txt']);
    const head = git(worktree, 'rev-parse', 'HEAD');

    const undoRef = await restoreCheckpoint(worktree, 's1', commit);

    assert.deepEqual(await changesSince(worktree, commit), []);
    assert.equal(readFileSync(join(worktree, 'kept.txt'), 'utf8'), 'one\n');
    assert.equal(readFileSync(join(worktree, 'draft.txt'), 'utf8'), 'before the turn\n');
    assert.equal(existsSync(join(worktree, 'src', 'added.ts')), false);
    assert.equal(existsSync(join(worktree, 'build.log')), true, 'ignored files are left alone');
    assert.equal(git(worktree, 'rev-parse', 'HEAD'), head);

    await restoreCheckpoint(worktree, 's1', undoRef);
    assert.equal(readFileSync(join(worktree, 'kept.txt'), 'utf8'), 'edited\n');
    assert.equal(readFileSync(join(worktree, 'src', 'added.ts'), 'utf8'), 'export {}\n');
    assert.equal(existsSync(join(worktree, 'gone.txt')), false);

    await dropCheckpoints(checkout, 's1');
    assert.equal(git(checkout, 'for-each-ref', 'refs/gah/chat-checkpoints/'), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('turn checkpoints are capped per session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gah-chat-checkpoint-'));
  try {
    const { worktree } = repoWithWorktree(root);
    for (let turn = 1; turn <= 52; turn++) await recordTurnCheckpoint(worktree, 's1', turn);
    const refs = git(worktree, 'for-each-ref', '--format=%(refname)', 'refs/gah/chat-checkpoints/s1/').split('\n');
    assert.equal(refs.length, 50);
    assert.equal(await turnCheckpoint(worktree, 's1', 2), null);
    assert.ok(await turnCheckpoint(worktree, 's1', 3));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('chat rewind restores files and conversation, is undoable, and is refused mid-turn', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'gah-chat-rewind-'));
  const savedEnv = { ...process.env };
  const { checkout } = repoWithWorktree(root);
  const profile = 'rewind-e2e';
  const profileList = join(root, 'profiles.json');
  writeFileSync(profileList, JSON.stringify([{
    name: profile, display_name: 'Rewind', provider: 'github', repo: 'owner/repo', repo_id: 'repo',
    local_path: checkout, worktree_base: join(root, 'worktrees'), web_url: 'https://github.com/owner/repo',
    max_parallel_workers: null, max_open_managed_mrs: 1, manager_wake_autonomy: null, validation_timeout_seconds: 300
  }]));
  process.env.PARASAUR_BINARY = join(fixtures, 'gah', 'gah');
  process.env.PARASAUR_FIXTURE_PROFILE_LIST = profileList;
  process.env.PARASAUR_GATEWAY_SETTINGS_PATH = join(root, 'gateway.json');
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = join(root, 'manager-chat.json');
  process.env.TDAI_GATEWAY_URL = 'http://127.0.0.1:1';
  setSessionLogOptions({ stateDir: join(root, 'chat') });
  setChatSessionStoreOptions({ stateDir: join(root, 'chat') });

  const hermes = resolveAdapter('hermes');
  const originalRunTurn = hermes.runTurn;
  let release: (() => void) | null = null;
  hermes.runTurn = async (_conversation, input) => {
    writeFileSync(join(input.cwd!, 'kept.txt'), `${input.prompt.split('\n').at(-1)}\n`);
    await new Promise<void>((done) => { release = done; });
    return { reply: 'done', model: null, usage: null };
  };
  /** Resolves once the backend is mid-turn, with the turn's own promise. */
  const startTurn = async (sessionId: string, text: string) => {
    const turn = sendManagerChatMessage(profile, text, `req-${text}`, sessionId);
    while (!release) await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    return { turn };
  };

  try {
    const session = await createChatSession(profile, 'hermes', null, 'Rewind test');
    const worktree = session.worktreePath!;

    const { turn: first } = await startTurn(session.id, 'first');
    await assert.rejects(rewindChatSession(profile, session.id, 1, true), ChatRewindBusyError);
    await assert.rejects(previewChatRewind(profile, session.id, 1), ChatRewindBusyError);
    release!(); release = null;
    await first;
    const { turn: second } = await startTurn(session.id, 'second');
    release!(); release = null;
    await second;
    assert.equal(readFileSync(join(worktree, 'kept.txt'), 'utf8'), 'second\n');

    const preview = await previewChatRewind(profile, session.id, 2);
    assert.deepEqual(preview.fileChanges, ['M\tkept.txt']);
    assert.equal(preview.laterMessages > 0, true);

    const result = await rewindChatSession(profile, session.id, 2, true);
    assert.equal(result.text, 'second');
    assert.equal(result.filesRestored, true);
    assert.match(result.notice, /new Hermes session seeded with the conversation up to here/);
    assert.equal(readFileSync(join(worktree, 'kept.txt'), 'utf8'), 'first\n');
    const rewound = foldSession(profile, { stateDir: join(root, 'chat'), sessionId: session.id }).turns;
    assert.deepEqual(rewound.filter((turn) => turn.role === 'user').map((turn) => turn.text), ['first']);

    assert.deepEqual(await undoChatRewind(profile, session.id), { filesRestored: true });
    assert.equal(readFileSync(join(worktree, 'kept.txt'), 'utf8'), 'second\n');
    const restored = foldSession(profile, { stateDir: join(root, 'chat'), sessionId: session.id }).turns;
    assert.deepEqual(restored.filter((turn) => turn.role === 'user').map((turn) => turn.text), ['first', 'second']);
    await assert.rejects(undoChatRewind(profile, session.id), /no rewind to undo/);

    await archiveChatSession(profile, session.id);
    assert.equal(git(checkout, 'for-each-ref', `refs/gah/chat-checkpoints/${session.id}/`), '', 'reclaim drops checkpoints');
  } finally {
    hermes.runTurn = originalRunTurn;
    setSessionLogOptions({ stateDir: undefined });
    setChatSessionStoreOptions({ stateDir: undefined });
    process.env = savedEnv;
    rmSync(root, { recursive: true, force: true });
  }
});
