import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CHECKPOINT_MAX_FILE_BYTES,
  CheckpointBlockedError,
  CheckpointRestoreError,
  CheckpointStaleError,
  checkpointGit,
  checkpointStoreWasReset,
  prepareRestore,
  previewRestore,
  recordTurnCheckpoint,
  turnCheckpoint,
  type CheckpointStore
} from './chatCheckpoints.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

/** A repository with a session worktree and an empty checkpoint store. */
function fixture(): { root: string; checkout: string; worktree: string; store: CheckpointStore } {
  const root = mkdtempSync(join(tmpdir(), 'gah-chat-checkpoint-'));
  const checkout = join(root, 'checkout');
  mkdirSync(checkout);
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
  return { root, checkout, worktree, store: { dir: join(root, 'state', 'checkpoints.git'), worktree } };
}

async function restore(store: CheckpointStore, ref: string): Promise<string> {
  const prepared = await prepareRestore(store, ref);
  await prepared.apply();
  return prepared.safetyRef;
}

const read = (path: string) => readFileSync(path, 'utf8');

test('a checkpoint captures untracked files and leaves the user repository untouched', async () => {
  const { root, checkout, worktree, store } = fixture();
  try {
    writeFileSync(join(worktree, 'kept.txt'), 'stashed\n');
    git(worktree, 'stash', 'push', '--quiet', '-m', 'mine');
    writeFileSync(join(worktree, 'kept.txt'), 'staged\n');
    git(worktree, 'add', 'kept.txt');
    writeFileSync(join(worktree, 'kept.txt'), 'unstaged\n');
    writeFileSync(join(worktree, 'new.txt'), 'untracked\n');
    writeFileSync(join(worktree, 'debug.log'), 'ignored\n');
    const state = () => [
      git(worktree, 'rev-parse', 'HEAD'), git(worktree, 'symbolic-ref', 'HEAD'), git(worktree, 'ls-files', '--stage'),
      git(worktree, 'diff', '--cached', '--name-status'), git(worktree, 'stash', 'list', '--format=%H'),
      git(checkout, 'for-each-ref'), git(checkout, 'count-objects')
    ];
    const before = state();

    await recordTurnCheckpoint(store, 3);

    assert.deepEqual(state(), before, 'branch, index, stash, refs and objects of the user repository are unchanged');
    const ref = await turnCheckpoint(store, 3);
    assert.ok(ref);
    const show = (path: string) => git(worktree, '--git-dir', store.dir, 'show', `${ref}:${path}`);
    assert.equal(show('new.txt'), 'untracked');
    assert.equal(show('kept.txt'), 'unstaged');
    assert.throws(() => show('debug.log'), 'ignored files stay out');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a files rewind restores exactly, in raw bytes and modes, and can be undone', async () => {
  const { root, worktree, store } = fixture();
  try {
    writeFileSync(join(worktree, '.gitattributes'), '* text eol=lf\n');
    writeFileSync(join(worktree, 'crlf.txt'), 'a\r\nb\r\n');
    writeFileSync(join(worktree, 'secret.key'), 'key\n', { mode: 0o600 });
    chmodSync(join(worktree, 'secret.key'), 0o600);
    writeFileSync(join(worktree, 'draft.txt'), 'before the turn\n');
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;

    // What an agent's turn might do.
    writeFileSync(join(worktree, 'kept.txt'), 'edited\n');
    writeFileSync(join(worktree, 'crlf.txt'), 'changed\r\n');
    rmSync(join(worktree, 'gone.txt'));
    rmSync(join(worktree, 'draft.txt'));
    rmSync(join(worktree, 'secret.key'));
    mkdirSync(join(worktree, 'src'));
    writeFileSync(join(worktree, 'src', 'added.ts'), 'export {}\n');
    writeFileSync(join(worktree, 'build.log'), 'ignored\n');
    const preview = await previewRestore(store, ref);
    assert.deepEqual(preview.changes.map((change) => `${change.action} ${change.path}`).sort(), [
      'create draft.txt', 'create gone.txt', 'create secret.key', 'delete src/added.ts', 'replace crlf.txt', 'replace kept.txt'
    ]);

    const safetyRef = await restore(store, ref);

    assert.equal(read(join(worktree, 'kept.txt')), 'one\n');
    assert.equal(read(join(worktree, 'draft.txt')), 'before the turn\n');
    assert.equal(read(join(worktree, 'crlf.txt')), 'a\r\nb\r\n', 'raw bytes, not normalized');
    assert.equal(statSync(join(worktree, 'secret.key')).mode & 0o777, 0o600);
    assert.equal(existsSync(join(worktree, 'src', 'added.ts')), false);
    assert.equal(read(join(worktree, 'build.log')), 'ignored\n', 'ignored files not in the way are left alone');
    assert.deepEqual((await previewRestore(store, ref)).changes, []);

    await restore(store, safetyRef);
    assert.equal(read(join(worktree, 'kept.txt')), 'edited\n');
    assert.equal(read(join(worktree, 'crlf.txt')), 'changed\r\n');
    assert.equal(read(join(worktree, 'src', 'added.ts')), 'export {}\n');
    assert.equal(existsSync(join(worktree, 'gone.txt')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a file ignored after the checkpoint is saved before a rewind overwrites it', async () => {
  const { root, worktree, store } = fixture();
  try {
    writeFileSync(join(worktree, '.env.local'), 'OLD=1\n');
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    writeFileSync(join(worktree, '.gitignore'), '*.log\n.env.local\n');
    writeFileSync(join(worktree, '.env.local'), 'NEW=real-secret\n');

    const safetyRef = await restore(store, ref);
    assert.equal(read(join(worktree, '.env.local')), 'OLD=1\n');

    await restore(store, safetyRef);
    assert.equal(read(join(worktree, '.env.local')), 'NEW=real-secret\n', 'the undo puts the newer content back');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a restore that fails part way is rolled back', { skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, async () => {
  const { root, worktree, store } = fixture();
  try {
    mkdirSync(join(worktree, 'zz'));
    writeFileSync(join(worktree, 'a.txt'), 'a1\n');
    writeFileSync(join(worktree, 'zz', 'locked.txt'), 'z1\n');
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    writeFileSync(join(worktree, 'a.txt'), 'a2\n');
    writeFileSync(join(worktree, 'zz', 'locked.txt'), 'z2\n');
    writeFileSync(join(worktree, 'b.txt'), 'b2\n');
    const prepared = await prepareRestore(store, ref);
    chmodSync(join(worktree, 'zz'), 0o555);
    try {
      await assert.rejects(prepared.apply(), (error: unknown) => error instanceof CheckpointRestoreError && error.rolledBack);
    } finally {
      chmodSync(join(worktree, 'zz'), 0o755);
    }
    assert.equal(read(join(worktree, 'a.txt')), 'a2\n', 'the path restored before the failure is put back');
    assert.equal(read(join(worktree, 'zz', 'locked.txt')), 'z2\n');
    assert.equal(read(join(worktree, 'b.txt')), 'b2\n');
    // Rolled back, so nothing needs the safety checkpoint any more.
    assert.throws(() => git(worktree, '--git-dir', store.dir, 'rev-parse', '--verify', prepared.safetyRef));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('nested repositories and large files are reported as not covered, and a rewind will not overwrite them', async () => {
  const { root, worktree, store } = fixture();
  try {
    mkdirSync(join(worktree, 'empty-repo'));
    git(join(worktree, 'empty-repo'), 'init', '--quiet');
    writeFileSync(join(worktree, 'big.bin'), Buffer.alloc(CHECKPOINT_MAX_FILE_BYTES + 1));
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    assert.deepEqual((await previewRestore(store, ref)).notCovered.sort(), ['big.bin', 'empty-repo/']);

    // A path the checkpoint holds, now in the way as a file over the limit.
    writeFileSync(join(worktree, 'gone.txt'), Buffer.alloc(0));
    await recordTurnCheckpoint(store, 2);
    const small = (await turnCheckpoint(store, 2))!;
    writeFileSync(join(worktree, '.gitignore'), '*.log\ngone.txt\n');
    writeFileSync(join(worktree, 'gone.txt'), Buffer.alloc(CHECKPOINT_MAX_FILE_BYTES + 1));
    assert.deepEqual((await previewRestore(store, small)).blocked, ['gone.txt']);
    await assert.rejects(prepareRestore(store, small), CheckpointBlockedError);
    assert.equal(statSync(join(worktree, 'gone.txt')).size, CHECKPOINT_MAX_FILE_BYTES + 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a restore is refused when the files changed after the preview', async () => {
  const { root, worktree, store } = fixture();
  try {
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    writeFileSync(join(worktree, 'kept.txt'), 'agent\n');
    const { stateToken } = await previewRestore(store, ref);
    writeFileSync(join(worktree, 'kept.txt'), 'edited in the editor\n');
    await assert.rejects(prepareRestore(store, ref, stateToken), CheckpointStaleError);
    assert.equal(read(join(worktree, 'kept.txt')), 'edited in the editor\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('turn checkpoints are capped, and recording a turn drops checkpoints of that turn and later', async () => {
  const { root, store } = fixture();
  try {
    for (let turn = 1; turn <= 52; turn++) await recordTurnCheckpoint(store, turn);
    assert.equal(await turnCheckpoint(store, 2), null);
    assert.ok(await turnCheckpoint(store, 3));
    assert.ok(await turnCheckpoint(store, 52));
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(recordTurnCheckpoint(store, 40, abort.signal));
    assert.equal(await turnCheckpoint(store, 40), null, 'a turn whose snapshot failed has no checkpoint');
    assert.equal(await turnCheckpoint(store, 52), null);
    assert.ok(await turnCheckpoint(store, 39));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rollback never follows a symlink out of the worktree', { skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, async () => {
  const { root, worktree, store } = fixture();
  const outside = join(root, 'outside');
  try {
    mkdirSync(join(worktree, 'a'));
    writeFileSync(join(worktree, 'a', 'keep'), 'checkpoint\n');
    mkdirSync(join(worktree, 'zz'));
    writeFileSync(join(worktree, 'zz', 'locked'), 'z1\n');
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'not yours\n');
    rmSync(join(worktree, 'a'), { recursive: true });
    symlinkSync(outside, join(worktree, 'a'));
    writeFileSync(join(worktree, 'zz', 'locked'), 'z2\n');
    const prepared = await prepareRestore(store, ref);
    chmodSync(join(worktree, 'zz'), 0o555);
    try {
      await assert.rejects(prepared.apply(), (error: unknown) => error instanceof CheckpointRestoreError && error.rolledBack);
    } finally {
      chmodSync(join(worktree, 'zz'), 0o755);
    }
    assert.equal(read(join(outside, 'keep')), 'not yours\n', 'the file outside the worktree is untouched');
    assert.ok(lstatSync(join(worktree, 'a')).isSymbolicLink(), 'the symlink is back');
    assert.equal(read(join(worktree, 'zz', 'locked')), 'z2\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkpoints survive garbage collection in the user repository', async () => {
  const { root, checkout, worktree, store } = fixture();
  try {
    writeFileSync(join(worktree, 'only-here.txt'), 'committed then rewritten away\n');
    git(worktree, 'add', 'only-here.txt');
    git(worktree, 'commit', '--quiet', '-m', 'temporary');
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    git(worktree, 'reset', '--quiet', '--hard', 'HEAD~1');
    git(checkout, 'reflog', 'expire', '--expire=now', '--all');
    git(checkout, 'gc', '--quiet', '--prune=now');

    await restore(store, ref);
    assert.equal(read(join(worktree, 'only-here.txt')), 'committed then rewritten away\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a mode-only change is previewed and rewound', async () => {
  const { root, worktree, store } = fixture();
  try {
    writeFileSync(join(worktree, 'secret.key'), 'key\n');
    chmodSync(join(worktree, 'secret.key'), 0o600);
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    chmodSync(join(worktree, 'secret.key'), 0o644);
    assert.deepEqual((await previewRestore(store, ref)).changes, [{ action: 'replace', path: 'secret.key' }]);
    await restore(store, ref);
    assert.equal(statSync(join(worktree, 'secret.key')).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('paths excluded at the checkpoint stay listed as not covered after they are gone', async () => {
  const { root, worktree, store } = fixture();
  try {
    writeFileSync(join(worktree, 'big.bin'), Buffer.alloc(CHECKPOINT_MAX_FILE_BYTES + 1));
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    rmSync(join(worktree, 'big.bin'));
    assert.deepEqual((await previewRestore(store, ref)).notCovered, ['big.bin']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git stdin errors reject the call instead of crashing the process', async () => {
  const { root, store } = fixture();
  const crashes: unknown[] = [];
  const onCrash = (error: unknown) => crashes.push(error);
  process.on('uncaughtException', onCrash);
  try {
    // `git version` never reads stdin, so a large input hits a closed pipe.
    for (let attempt = 0; attempt < 5; attempt++) {
      await checkpointGit(store, ['version'], { input: 'x'.repeat(8 * 1024 * 1024) }).catch(() => undefined);
    }
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(checkpointGit(store, ['hash-object', '--stdin'], { input: 'x', signal: abort.signal }));
    await new Promise((settle) => setTimeout(settle, 50));
    assert.deepEqual(crashes, []);
  } finally {
    process.off('uncaughtException', onCrash);
    rmSync(root, { recursive: true, force: true });
  }
});

test('when git refuses the restore, rollback leaves edits made meanwhile alone', async () => {
  const { root, worktree, store } = fixture();
  try {
    writeFileSync(join(worktree, 'new.txt'), 'checkpoint\n');
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    writeFileSync(join(worktree, 'kept.txt'), 'agent\n');
    rmSync(join(worktree, 'new.txt'));
    const prepared = await prepareRestore(store, ref);
    // Saved by the user after the safety snapshot, before the restore.
    await new Promise((settle) => setTimeout(settle, 20));
    writeFileSync(join(worktree, 'kept.txt'), 'user edit on a restored path\n');
    writeFileSync(join(worktree, 'gone.txt'), 'user edit elsewhere\n');
    writeFileSync(join(worktree, 'new.txt'), 'user created\n');
    await assert.rejects(prepared.apply(), (error: unknown) => error instanceof CheckpointRestoreError && error.rolledBack);
    assert.equal(read(join(worktree, 'kept.txt')), 'user edit on a restored path\n');
    assert.equal(read(join(worktree, 'gone.txt')), 'user edit elsewhere\n');
    assert.equal(read(join(worktree, 'new.txt')), 'user created\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a partial restore reverts only what it wrote', { skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, async () => {
  const { root, worktree, store } = fixture();
  try {
    mkdirSync(join(worktree, 'zz'));
    writeFileSync(join(worktree, 'zz', 'locked.txt'), 'z1\n');
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    writeFileSync(join(worktree, 'kept.txt'), 'agent\n');
    writeFileSync(join(worktree, 'zz', 'locked.txt'), 'z2\n');
    const prepared = await prepareRestore(store, ref);
    writeFileSync(join(worktree, 'gone.txt'), 'edited meanwhile\n');
    chmodSync(join(worktree, 'zz'), 0o555);
    try {
      await assert.rejects(prepared.apply(), (error: unknown) => error instanceof CheckpointRestoreError && error.rolledBack);
    } finally {
      chmodSync(join(worktree, 'zz'), 0o755);
    }
    assert.equal(read(join(worktree, 'kept.txt')), 'agent\n', 'the path the restore wrote is reverted');
    assert.equal(read(join(worktree, 'gone.txt')), 'edited meanwhile\n', 'a path the restore never wrote keeps its edit');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('safety checkpoints an undo still needs are never evicted, and identical retries reuse one', async () => {
  const { root, worktree, store } = fixture();
  try {
    await recordTurnCheckpoint(store, 1);
    const ref = (await turnCheckpoint(store, 1))!;
    writeFileSync(join(worktree, 'kept.txt'), 'before the rewind\n');
    const first = await prepareRestore(store, ref);
    const retry = await prepareRestore(store, ref, null, [first.safetyRef]);
    assert.equal(retry.safetyRef, first.safetyRef, 'the same state reuses its safety checkpoint');
    for (let attempt = 0; attempt < 12; attempt++) {
      writeFileSync(join(worktree, 'kept.txt'), `attempt ${attempt}\n`);
      await prepareRestore(store, ref, null, [first.safetyRef]);
    }
    await restore(store, first.safetyRef);
    assert.equal(read(join(worktree, 'kept.txt')), 'before the rewind\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the byte budget never prunes the checkpoint being restored', async () => {
  const { root, worktree, store } = fixture();
  const saved = process.env.PARASAUR_CHAT_CHECKPOINT_BUDGET_BYTES;
  try {
    writeFileSync(join(worktree, 'kept.txt'), 'turn one\n');
    await recordTurnCheckpoint(store, 1);
    writeFileSync(join(worktree, 'kept.txt'), 'turn two\n');
    await recordTurnCheckpoint(store, 2);
    const ref = (await turnCheckpoint(store, 1))!;
    writeFileSync(join(worktree, 'kept.txt'), 'now\n');
    process.env.PARASAUR_CHAT_CHECKPOINT_BUDGET_BYTES = '1';
    await restore(store, ref);
    assert.equal(read(join(worktree, 'kept.txt')), 'turn one\n');
  } finally {
    if (saved === undefined) delete process.env.PARASAUR_CHAT_CHECKPOINT_BUDGET_BYTES;
    else process.env.PARASAUR_CHAT_CHECKPOINT_BUDGET_BYTES = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a preview token only confirms the target it was made for', async () => {
  const { root, worktree, store } = fixture();
  try {
    await recordTurnCheckpoint(store, 1);
    writeFileSync(join(worktree, 'kept.txt'), 'two\n');
    await recordTurnCheckpoint(store, 2);
    writeFileSync(join(worktree, 'kept.txt'), 'now\n');
    const { stateToken } = await previewRestore(store, (await turnCheckpoint(store, 2))!);
    await assert.rejects(prepareRestore(store, (await turnCheckpoint(store, 1))!, stateToken), CheckpointStaleError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a store that already lost borrowed objects is reset instead of failing every turn', async () => {
  const { root, worktree, store } = fixture();
  try {
    await recordTurnCheckpoint(store, 1);
    // What a store from the borrowing build looks like after the user's gc:
    // an alternates file and a checkpoint whose objects are gone.
    const objects = join(store.dir, 'objects');
    const blob = git(worktree, '--git-dir', store.dir, 'rev-parse', `${(await turnCheckpoint(store, 1))!}:kept.txt`);
    rmSync(join(objects, blob.slice(0, 2), blob.slice(2)));
    mkdirSync(join(root, 'empty-objects'));
    writeFileSync(join(objects, 'info', 'alternates'), `${join(root, 'empty-objects')}\n`);

    await recordTurnCheckpoint(store, 2);
    assert.equal(await turnCheckpoint(store, 1), null);
    assert.ok(await turnCheckpoint(store, 2));
    assert.equal(checkpointStoreWasReset(store), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
