import assert from 'node:assert/strict';
import { test, describe } from 'node:test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitGitChanges, getBranchDiff, getGitReviewState, getGitStatusCached, getGitWorktreesCached, getReviewChangesForHelper, getReviewHelperPatch, getSelectedChangesForHelper, getSelectedChangesPatch, getWorktreeDiff, GitDiffClientError, parseWorktreeList } from './gitCache.js';

// AsyncTtlCache's own TTL/coalescing/isolation/failure behavior is covered
// by asyncTtlCache.test.ts. These tests focus on gitCache's own wrapper
// logic: status parsing, session-scoped keys, and the commit mutation.

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gah-gitcache-'));
  execFileSync('git', ['init', '--initial-branch=main', dir]);
  // Repo-local config, not `-c` flags on a single invocation: commitGitChanges
  // runs a plain `git commit` with no `-c` flags of its own, so the identity
  // must be persisted in .git/config or it fails with "Author identity
  // unknown" on any machine/CI runner without a global user.name/user.email.
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', dir, 'commit', '--allow-empty', '-m', 'initial']);
  return dir;
}

describe('git worktrees', () => {
  test('parses branches, detached heads and skips a bare entry', () => {
    const parsed = parseWorktreeList([
      'worktree /repo', 'HEAD aaa', 'branch refs/heads/main', '',
      'worktree /trees/gah-gah-1', 'HEAD bbb', 'branch refs/heads/gah/gah-1', '',
      'worktree /trees/detached', 'HEAD ccc', 'detached', '',
      'worktree /bare.git', 'bare', ''
    ].join('\n'));
    assert.deepEqual(parsed, [
      { path: '/repo', branch: 'main', head: 'aaa' },
      { path: '/trees/gah-gah-1', branch: 'gah/gah-1', head: 'bbb' },
      { path: '/trees/detached', branch: null, head: 'ccc' }
    ]);
  });

  test('lists linked worktrees with their own changed-file counts', async () => {
    const dir = realpathSync(initRepo());
    const linked = join(realpathSync(mkdtempSync(join(tmpdir(), 'gah-gitcache-trees-'))), 'gah-test-1');
    execFileSync('git', ['-C', dir, 'worktree', 'add', '-b', 'gah/test-1', linked]);
    writeFileSync(join(linked, 'new.txt'), 'x');

    const { worktrees } = await getGitWorktreesCached('gitcache-test-worktrees', dir);
    assert.deepEqual(
      worktrees.map(({ path, branch, main, changedFiles }) => ({ path, branch, main, changedFiles })),
      [
        { path: dir, branch: 'main', main: true, changedFiles: 0 },
        { path: linked, branch: 'gah/test-1', main: false, changedFiles: 1 }
      ]
    );
  });
});

describe('getGitStatusCached', () => {
  test('strips the upstream tracking suffix from the branch name', async () => {
    const originDir = mkdtempSync(join(tmpdir(), 'gah-gitcache-origin-'));
    execFileSync('git', ['init', '--bare', '--initial-branch=main', originDir]);
    const dir = initRepo();
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', originDir]);
    execFileSync('git', ['-C', dir, 'push', '-u', 'origin', 'main']);

    // `git status -b`'s header is `## main...origin/main`; the cached
    // result must report just `main`, not the raw tracking suffix.
    const status = await getGitStatusCached('gitcache-test-branch-suffix', dir);
    assert.equal(status.branch, 'main');
  });

  test('scopes the cache by session id so a session read is not served the profile-level entry', async () => {
    const dir = initRepo();
    const profile = 'gitcache-test-session-scope';

    const profileView = await getGitStatusCached(profile, dir);
    assert.equal(profileView.changes.length, 0);

    writeFileSync(join(dir, 'file.txt'), 'hello\n');
    const sessionView = await getGitStatusCached(profile, dir, 'session-1');
    assert.equal(sessionView.changes.length, 1);
  });
});

describe('commitGitChanges', () => {
  test('commits staged and unstaged changes and returns the new hash', async () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'file.txt'), 'hello\n');

    const result = await commitGitChanges('gitcache-test-commit', dir, 'add file');

    assert.match(result.hash, /^[0-9a-f]{40}$/);
    const subject = execFileSync('git', ['-C', dir, 'log', '-1', '--pretty=%s'], { encoding: 'utf8' }).trim();
    assert.equal(subject, 'add file');
  });

  test('rejects when there is nothing to commit', async () => {
    const dir = initRepo();
    await assert.rejects(commitGitChanges('gitcache-test-empty', dir, 'no-op'));
  });

  test('invalidates the cached status so the next read reflects the commit', async () => {
    const dir = initRepo();
    const profile = 'gitcache-test-invalidate';
    writeFileSync(join(dir, 'file.txt'), 'hello\n');

    const dirty = await getGitStatusCached(profile, dir);
    assert.equal(dirty.changes.length, 1);

    await commitGitChanges(profile, dir, 'add file');
    const after = await getGitStatusCached(profile, dir);
    assert.equal(after.changes.length, 0);
  });

  test('invalidates the session-scoped cached status after a session commit', async () => {
    const dir = initRepo();
    const profile = 'gitcache-test-session-invalidate';
    const sessionId = 'session-1';
    writeFileSync(join(dir, 'file.txt'), 'hello\n');

    const dirty = await getGitStatusCached(profile, dir, sessionId);
    assert.equal(dirty.changes.length, 1);

    await commitGitChanges(profile, dir, 'add file', sessionId);
    const after = await getGitStatusCached(profile, dir, sessionId);
    assert.equal(after.changes.length, 0);
  });

  test('commits selected files and preserves an unrelated staged file', async () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'selected.txt'), 'selected\n');
    writeFileSync(join(dir, 'later.txt'), 'later\n');
    execFileSync('git', ['-C', dir, 'add', 'later.txt']);

    await commitGitChanges('gitcache-test-partial', dir, 'selected only', undefined, ['selected.txt']);

    assert.equal(execFileSync('git', ['-C', dir, 'show', '--format=', '--name-only', 'HEAD'], { encoding: 'utf8' }).trim(), 'selected.txt');
    assert.equal(execFileSync('git', ['-C', dir, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim(), 'later.txt');

    await commitGitChanges('gitcache-test-partial', dir, 'later only', undefined, ['later.txt']);
    assert.deepEqual(
      execFileSync('git', ['-C', dir, 'log', '-2', '--pretty=%s'], { encoding: 'utf8' }).trim().split('\n'),
      ['later only', 'selected only']
    );
  });

  test('rejects paths that are not current worktree changes', async () => {
    const dir = initRepo();
    await assert.rejects(
      commitGitChanges('gitcache-test-path-guard', dir, 'bad path', undefined, ['../outside']),
      /current worktree changes/
    );
  });
  test('helper diff input contains only the selected changes', () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'selected.txt'), 'selected content\n');
    writeFileSync(join(dir, '.env'), 'SECRET=do-not-send\n');
    writeFileSync(join(dir, 'credentials.production.json'), '{"token":"do-not-send"}\n');
    writeFileSync(join(dir, 'useAuth.tsx'), 'export const useAuth = true;\n');
    writeFileSync(join(dir, 'oauth.ts'), 'export const oauth = true;\n');
    writeFileSync(join(dir, 'tokens.css'), '.tokens {}\n');
    const patch = getSelectedChangesPatch(dir, ['selected.txt']);
    assert.match(patch, /selected content/);
    assert.doesNotMatch(patch, /SECRET|\.env/);
    const selected = getSelectedChangesForHelper(dir, ['selected.txt', '.env', 'credentials.production.json', 'useAuth.tsx', 'oauth.ts', 'tokens.css']);
    assert.deepEqual(selected.files.map(file => file.path), ['oauth.ts', 'selected.txt', 'tokens.css', 'useAuth.tsx']);
    assert.deepEqual(selected.skippedFiles, ['.env', 'credentials.production.json']);
    assert.doesNotMatch(selected.patch, /SECRET|\.env/);
  });

  test('treats selected file names as literals', async () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'a1.ts'), 'leave local\n');
    writeFileSync(join(dir, 'a[1].ts'), 'commit this\n');

    await commitGitChanges('gitcache-test-literal-path', dir, 'literal path', undefined, ['a[1].ts']);

    assert.equal(execFileSync('git', ['-C', dir, 'show', '--format=', '--name-only', 'HEAD'], { encoding: 'utf8' }).trim(), 'a[1].ts');
    assert.match(execFileSync('git', ['-C', dir, 'status', '--short'], { encoding: 'utf8' }), /a1\.ts/);
  });
});

test('getGitReviewState separates dirty files from the committed PR diff', async () => {
  const origin = mkdtempSync(join(tmpdir(), 'gah-gitreview-origin-'));
  execFileSync('git', ['init', '--bare', '--initial-branch=main', origin]);
  const dir = initRepo();
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
  execFileSync('git', ['-C', dir, 'push', '-u', 'origin', 'main']);
  execFileSync('git', ['-C', dir, 'switch', '-c', 'feature/review']);
  writeFileSync(join(dir, 'committed.txt'), 'in pr\n');
  writeFileSync(join(dir, '.env.production'), 'SECRET=do-not-send\n');
  execFileSync('git', ['-C', dir, 'add', 'committed.txt']);
  execFileSync('git', ['-C', dir, 'add', '.env.production']);
  execFileSync('git', ['-C', dir, 'commit', '-m', 'committed change']);
  writeFileSync(join(dir, 'local-only.txt'), 'not in pr\n');

  const review = await getGitReviewState(dir);

  assert.equal(review.base, 'main');
  assert.deepEqual(review.commits.map(commit => commit.subject), ['committed change']);
  assert.deepEqual(review.changedFiles, ['.env.production', 'committed.txt']);
  assert.deepEqual(review.files.map(file => file.path), ['local-only.txt']);
  assert.match(review.patch, /committed\.txt/);
  assert.doesNotMatch(review.patch, /local-only\.txt/);
  assert.doesNotMatch(review.patch, /SECRET/);
  assert.match(getReviewHelperPatch(dir), /committed\.txt/);
  assert.doesNotMatch(getReviewHelperPatch(dir), /SECRET|\.env/);
  assert.deepEqual(getReviewChangesForHelper(dir).skippedFiles, ['.env.production']);
});

describe('getWorktreeDiff', () => {
  test('includes tracked edits and untracked files, keyed to HEAD', async () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'tracked.txt'), 'original\n');
    execFileSync('git', ['-C', dir, 'add', 'tracked.txt']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add tracked']);
    writeFileSync(join(dir, 'tracked.txt'), 'changed\n');
    writeFileSync(join(dir, 'brand-new.txt'), 'new file\n');

    const { branch, patch, truncated, hiddenFiles } = await getWorktreeDiff(dir);

    assert.equal(branch, 'main');
    assert.match(patch, /diff --git a\/tracked\.txt b\/tracked\.txt/);
    assert.match(patch, /-original/);
    assert.match(patch, /\+changed/);
    assert.match(patch, /diff --git a\/brand-new\.txt b\/brand-new\.txt/);
    assert.match(patch, /\+new file/);
    assert.equal(truncated, false);
    assert.deepEqual(hiddenFiles, []);
  });

  test('joins file chunks without a phantom blank line between them', async () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    writeFileSync(join(dir, 'b.txt'), 'two\n');
    const { patch } = await getWorktreeDiff(dir);
    // Each chunk ends in a newline; joining must not insert another, which
    // the browser parser would read as a blank context row.
    assert.doesNotMatch(patch, /\n\ndiff --git/);
    assert.match(patch, /\+one\ndiff --git a\/b\.txt/);
  });

  for (const path of ['"README.md"', 'README.md\r', '"unmatched']) {
    test(`reads ${JSON.stringify(path)} literally`, async () => {
      const dir = initRepo();
      writeFileSync(join(dir, path), 'ordinary text\n');

      const { patch, truncated } = await getWorktreeDiff(dir);

      assert.match(patch, /\+ordinary text/);
      assert.equal(truncated, false);
    });
  }

  test('caps untracked files by size and count', async () => {
    const dir = initRepo();
    writeFileSync(join(dir, '0000'), 'x'.repeat(512 * 1024 + 1));
    for (let i = 0; i < 201; i++) {
      writeFileSync(join(dir, `file-${String(i).padStart(3, '0')}.txt`), 'ordinary text\n');
    }

    const { patch, truncated } = await getWorktreeDiff(dir);

    assert.equal(patch.match(/^diff --git /gm)?.length, 200);
    assert.doesNotMatch(patch, /a\/(0000|file-200\.txt)/);
    assert.equal(truncated, true);
  });

  test('an unreadable untracked file leaves the remaining diff available', { skip: process.getuid?.() === 0 }, async () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'unreadable.txt'), 'unreadable\n', { mode: 0 });
    writeFileSync(join(dir, 'normal.txt'), 'ordinary text\n');

    const { patch, truncated } = await getWorktreeDiff(dir);

    assert.match(patch, /\+ordinary text/);
    assert.doesNotMatch(patch, /unreadable/);
    assert.equal(truncated, true);
  });

  test('hides sensitive paths without reading them and lists them as hidden', async () => {
    const dir = initRepo();
    writeFileSync(join(dir, '.env.production'), 'SECRET=do-not-send\n');
    writeFileSync(join(dir, 'id_rsa'), 'PRIVATE KEY\n');
    writeFileSync(join(dir, 'normal.txt'), 'ok\n');

    const { patch, hiddenFiles } = await getWorktreeDiff(dir);

    assert.doesNotMatch(patch, /SECRET|PRIVATE KEY/);
    assert.doesNotMatch(patch, /\.env\.production|id_rsa/);
    assert.match(patch, /normal\.txt/);
    assert.deepEqual(hiddenFiles.sort(), ['.env.production', 'id_rsa']);
  });

  test('skips untracked symlinks to outside directories and files', async () => {
    const dir = initRepo();
    const outside = mkdtempSync(join(tmpdir(), 'gah-gitdiff-outside-'));
    writeFileSync(join(outside, 'null'), 'outside content\n');
    writeFileSync(join(outside, 'unreadable'), '', { mode: 0 });
    symlinkSync(outside, join(dir, 'link-dir'));
    symlinkSync(join(outside, 'unreadable'), join(dir, 'link-file'));
    writeFileSync(join(dir, 'real.txt'), 'inside\n');

    const { patch, truncated } = await getWorktreeDiff(dir);

    assert.doesNotMatch(patch, /outside content|link-dir|link-file/);
    assert.match(patch, /real\.txt/);
    assert.equal(truncated, true, 'the skipped non-regular entry is reported');
  });

  test('passes -w so whitespace-only changes are omitted', async () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'f.txt'), 'const a = 1;\n');
    execFileSync('git', ['-C', dir, 'add', 'f.txt']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add f']);
    writeFileSync(join(dir, 'f.txt'), 'const  a  =  1;\n');

    const plain = await getWorktreeDiff(dir);
    assert.match(plain.patch, /-const a = 1;/);
    const ws = await getWorktreeDiff(dir, { whitespace: true });
    assert.equal(ws.patch, '', 'whitespace-only change is hidden with -w');
  });

  test('is empty when the worktree is clean', async () => {
    const dir = initRepo();
    const { patch } = await getWorktreeDiff(dir);
    assert.equal(patch, '');
  });

  test('reports branch null on a detached HEAD and still diffs', async () => {
    const dir = initRepo();
    writeFileSync(join(dir, 'f.txt'), 'a\n');
    execFileSync('git', ['-C', dir, 'add', 'f.txt']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add f']);
    execFileSync('git', ['-C', dir, 'checkout', '--detach', 'HEAD']);
    writeFileSync(join(dir, 'f.txt'), 'b\n');
    const { branch, patch } = await getWorktreeDiff(dir);
    assert.equal(branch, null);
    assert.match(patch, /-a/);
    assert.match(patch, /\+b/);
  });
});

describe('getBranchDiff', () => {
  test('returns the committed branch diff against the default base', async () => {
    const origin = mkdtempSync(join(tmpdir(), 'gah-gitdiff-origin-'));
    execFileSync('git', ['init', '--bare', '--initial-branch=main', origin]);
    const dir = initRepo();
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
    execFileSync('git', ['-C', dir, 'push', '-u', 'origin', 'main']);
    execFileSync('git', ['-C', dir, 'switch', '-c', 'feature/diff']);
    writeFileSync(join(dir, 'committed.txt'), 'in branch\n');
    execFileSync('git', ['-C', dir, 'add', 'committed.txt']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'branch change']);
    writeFileSync(join(dir, 'dirty.txt'), 'uncommitted\n');

    const { branch, base, patch } = await getBranchDiff(dir);

    assert.equal(branch, 'feature/diff');
    assert.equal(base, 'main');
    assert.match(patch, /diff --git a\/committed\.txt b\/committed\.txt/);
    assert.match(patch, /\+in branch/);
    assert.doesNotMatch(patch, /dirty\.txt/);
  });

  test('rejects a detached HEAD', async () => {
    const dir = initRepo();
    execFileSync('git', ['-C', dir, 'checkout', '--detach', 'HEAD']);
    await assert.rejects(getBranchDiff(dir), /A named branch is required/);
  });

  test('rejects an invalid base name as a client error', async () => {
    const dir = initRepo();
    await assert.rejects(getBranchDiff(dir, '--upload-pack=x'), /Invalid base branch/);
  });

  test('unavailable base names with apostrophes are typed client errors, not 500s', async () => {
    const dir = initRepo();
    await assert.rejects(getBranchDiff(dir, "don't"), (error: unknown) => {
      assert.ok(error instanceof GitDiffClientError, 'typed client error');
      assert.match((error as Error).message, /unavailable locally/);
      return true;
    });
  });

  test('hides committed sensitive files in base mode, including both rename endpoints', async () => {
    const origin = mkdtempSync(join(tmpdir(), 'gah-gitdiff-secret-origin-'));
    execFileSync('git', ['init', '--bare', '--initial-branch=main', origin]);
    const dir = initRepo();
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
    execFileSync('git', ['-C', dir, 'push', '-u', 'origin', 'main']);
    execFileSync('git', ['-C', dir, 'switch', '-c', 'feature/secrets']);
    writeFileSync(join(dir, '.env.production'), 'SECRET=do-not-send\n');
    writeFileSync(join(dir, 'normal.txt'), 'ok\n');
    execFileSync('git', ['-C', dir, 'add', '.env.production', 'normal.txt']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add files']);
    // Rename a normal file onto a sensitive name: both endpoints must be filtered.
    execFileSync('git', ['-C', dir, 'mv', 'normal.txt', '.env']);
    writeFileSync(join(dir, '.env.production'), 'SECRET=rotated\n');
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'rotate and rename']);

    const { patch, hiddenFiles } = await getBranchDiff(dir);
    assert.doesNotMatch(patch, /SECRET/);
    assert.doesNotMatch(patch, /\.env/);
    assert.ok(hiddenFiles.includes('.env.production'), 'committed env file listed as hidden');
    assert.ok(hiddenFiles.includes('.env'), 'rename target endpoint filtered');
  });

  test('a patch over the byte cap is reported truncated, never partially returned', async () => {
    const origin = mkdtempSync(join(tmpdir(), 'gah-gitdiff-envelope-origin-'));
    execFileSync('git', ['init', '--bare', '--initial-branch=main', origin]);
    const dir = initRepo();
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
    execFileSync('git', ['-C', dir, 'push', '-u', 'origin', 'main']);
    execFileSync('git', ['-C', dir, 'switch', '-c', 'feature/envelope']);
    writeFileSync(join(dir, 'heavy.txt'), 'x'.repeat(100) + '\n');
    execFileSync('git', ['-C', dir, 'add', 'heavy.txt']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'add heavy']);
    writeFileSync(join(dir, 'heavy.txt'), 'x'.repeat(100) + '\\'.repeat(2_100_000) + '\n');
    execFileSync('git', ['-C', dir, 'add', 'heavy.txt']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'heavy change']);

    const { patch, truncated } = await getBranchDiff(dir);
    assert.equal(truncated, true);
    assert.equal(patch, '', 'an oversized patch is dropped whole');
  });

  test('an expired request deadline aborts the diff instead of running every git call', async () => {
    const dir = realpathSync(initRepo());
    writeFileSync(join(dir, 'a.txt'), 'hello\n');
    execFileSync('git', ['-C', dir, 'add', 'a.txt']);
    const started = Date.now();
    await assert.rejects(
      () => getWorktreeDiff(dir, { deadline: Date.now() - 1 }),
      /timed out|failed/i
    );
    // Bounded: the whole call returns in well under the route deadline instead
    // of running the full diff pipeline.
    assert.ok(Date.now() - started < 5000, 'deadline abort must be fast');
  });

  test('a normal-sized patch is not marked truncated', async () => {
    const origin = mkdtempSync(join(tmpdir(), 'gah-gitdiff-envelope-ok-origin-'));
    execFileSync('git', ['init', '--bare', '--initial-branch=main', origin]);
    const dir = initRepo();
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
    execFileSync('git', ['-C', dir, 'push', '-u', 'origin', 'main']);
    execFileSync('git', ['-C', dir, 'switch', '-c', 'feature/small']);
    writeFileSync(join(dir, 'small.txt'), 'tiny\n');
    execFileSync('git', ['-C', dir, 'add', 'small.txt']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'small']);
    const ok = await getBranchDiff(dir);
    assert.equal(ok.truncated, false);
    assert.match(ok.patch, /small\.txt/);
  });
});

describe('protected content never appears under another name', () => {
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args]);
  const lines = (tag: string) => Array.from({ length: 12 }, (_, i) => `${tag} line ${i + 1}`).join('\n') + '\n';
  // Sources committed on the base: protected files (one moved away, one
  // left unchanged) and a visible file that moves onto a protected name.
  const seed = (dir: string) => {
    writeFileSync(join(dir, '.env.source'), lines('SECRET_SOURCE'));
    writeFileSync(join(dir, '.env.keep'), lines('SECRET_KEEP'));
    writeFileSync(join(dir, 'visible-old.txt'), lines('SECRET_TARGET'));
    writeFileSync(join(dir, 'plain.txt'), 'plain\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'seed on base');
  };
  const edit = (dir: string) => writeFileSync(join(dir, 'plain.txt'), 'plain edited\n');
  const scenarios: [string, (dir: string) => void][] = [
    ['an unstaged move in both directions', (dir) => {
      renameSync(join(dir, '.env.source'), join(dir, 'visible-new.txt'));
      renameSync(join(dir, 'visible-old.txt'), join(dir, '.env.target'));
    }],
    ['a staged move in both directions', (dir) => {
      git(dir, 'mv', '.env.source', 'visible-new.txt');
      git(dir, 'mv', 'visible-old.txt', '.env.target');
    }],
    ['an exact copy of an unchanged protected file', (dir) => copyFileSync(join(dir, '.env.keep'), join(dir, 'copy.txt'))],
    ['a staged, edited copy of an unchanged protected file', (dir) => {
      writeFileSync(join(dir, 'copy.txt'), `${lines('SECRET_KEEP')}one more line\n`);
      git(dir, 'add', 'copy.txt');
    }]
  ];
  const check = ({ patch }: { patch: string }) => {
    assert.doesNotMatch(patch, /SECRET_/);
    assert.match(patch, /\+plain edited/);
  };

  for (const [name, change] of scenarios) {
    test(`worktree mode: ${name}`, async () => {
      const dir = initRepo();
      seed(dir);
      change(dir);
      edit(dir);
      check(await getWorktreeDiff(dir));
    });

    test(`base mode: ${name}, committed`, async () => {
      const origin = mkdtempSync(join(tmpdir(), 'gah-gitdiff-protected-origin-'));
      execFileSync('git', ['init', '--bare', '--initial-branch=main', origin]);
      const dir = initRepo();
      seed(dir);
      git(dir, 'remote', 'add', 'origin', origin);
      git(dir, 'push', '-u', 'origin', 'main');
      git(dir, 'switch', '-c', 'feature/protected');
      change(dir);
      edit(dir);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'change');
      const result = await getBranchDiff(dir);
      check(result);
      assert.ok(result.hiddenFiles.length > 0, 'withheld entries are listed');
    });
  }
});

test('a timed-out diff kills the whole git process group', { skip: process.platform === 'win32' }, async () => {
  const bin = mkdtempSync(join(tmpdir(), 'gah-fake-git-'));
  const pidFile = join(bin, 'child.pid');
  // A git double that leaves a background descendant and then hangs.
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nsleep 30\n`, { mode: 0o755 });
  const repo = initRepo();
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  try {
    const started = Date.now();
    await assert.rejects(getWorktreeDiff(repo, { deadline: Date.now() + 300 }));
    assert.ok(Date.now() - started < 5000, 'returns at the deadline');
  } finally {
    process.env.PATH = savedPath;
  }
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  let alive = true;
  for (let i = 0; i < 50 && alive; i += 1) {
    try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 20)); } catch { alive = false; }
  }
  assert.equal(alive, false, 'the background descendant was killed');
});

test('a diff read runs no external diff or text converter and never rewrites the index', async () => {
  const dir = initRepo();
  const marker = join(dir, '.git', 'hook-ran');
  const hook = join(dir, '.git', 'hook.sh');
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\necho CONVERTED\n`, { mode: 0o755 });
  execFileSync('git', ['-C', dir, 'config', 'diff.external', hook]);
  execFileSync('git', ['-C', dir, 'config', 'diff.conv.textconv', hook]);
  writeFileSync(join(dir, '.gitattributes'), '*.txt diff=conv\n');
  writeFileSync(join(dir, 'a.txt'), 'old\n');
  writeFileSync(join(dir, 'same.txt'), 'same\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-m', 'seed']);
  writeFileSync(join(dir, 'a.txt'), 'new\n');
  writeFileSync(join(dir, 'b.txt'), 'untracked\n');
  // A stale stat entry that a locking `git diff` would refresh and rewrite.
  utimesSync(join(dir, 'same.txt'), new Date(), new Date(Date.now() + 60_000));
  const index = join(dir, '.git', 'index');
  const before = statSync(index);

  const { patch } = await getWorktreeDiff(dir);
  assert.match(patch, /-old\n\+new/);
  assert.match(patch, /\+untracked/);
  assert.doesNotMatch(patch, /CONVERTED/);
  assert.throws(() => statSync(marker), 'neither hook ran');
  const after = statSync(index);
  assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs], 'the index was not rewritten');
});
