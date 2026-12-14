import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSession, forkSession, getSession, listSessions, updateSession } from './chatSessions.js';
import { appendEvents, foldSession } from './sessionLog.js';
import { parseGhPrChecksJson } from '../gitCache.js';

function initTempGitRepo(): { repoDir: string; worktreeBase: string; stateDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'gah-fork-test-'));
  const repoDir = join(root, 'repo');
  const worktreeBase = join(root, 'worktrees');
  const stateDir = join(root, 'state');
  execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), 'hello\n');
  execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return {
    repoDir,
    worktreeBase,
    stateDir,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

describe('Chat session fork, pin, compareGroupId, baseBranch, and PR checks parser', () => {
  it('forks a live session into a sibling worktree and copies transcript up to upToTurn', async () => {
    const { repoDir, worktreeBase, stateDir, cleanup } = initTempGitRepo();
    try {
      const profileInfo = { repo_id: 'demo', local_path: repoDir, worktree_base: worktreeBase };
      const source = await createSession({
        profile: 'demo',
        profileInfo,
        backend: 'codex',
        model: 'gpt-5.3-codex',
        title: 'Original chat',
        compareGroupId: 'cmp-1'
      }, { stateDir });

      assert.equal(source.compareGroupId, 'cmp-1');

      appendEvents('demo', [
        { type: 'turn/start', seq: 1, turn: 1, timestamp: 10 },
        { type: 'user/message', seq: 2, turn: 1, text: 'Turn one', source: 'prompt', timestamp: 11 },
        { type: 'assistant/message', seq: 3, turn: 1, text: 'Reply one', backend: 'codex', model: 'gpt-5.3-codex', usage: null, timestamp: 12 },
        { type: 'turn/end', seq: 4, turn: 1, reason: { kind: 'complete' }, timestamp: 13 },
        { type: 'turn/start', seq: 5, turn: 2, timestamp: 20 },
        { type: 'user/message', seq: 6, turn: 2, text: 'Turn two', source: 'prompt', timestamp: 21 },
        { type: 'assistant/message', seq: 7, turn: 2, text: 'Reply two', backend: 'codex', model: 'gpt-5.3-codex', usage: null, timestamp: 22 },
        { type: 'turn/end', seq: 8, turn: 2, reason: { kind: 'complete' }, timestamp: 23 }
      ], { stateDir, sessionId: source.id });

      const forked = await forkSession({
        profile: 'demo',
        sourceSessionId: source.id,
        profileInfo,
        upToTurn: 1
      }, { stateDir });

      assert.equal(forked.forkedFromSessionId, source.id);
      assert.equal(forked.title, 'Original chat (fork)');
      assert.ok(forked.worktreePath && forked.worktreePath !== source.worktreePath);

      const folded = foldSession('demo', { stateDir, sessionId: forked.id }, false);
      assert.equal(folded.turns.length, 2);
      assert.equal(folded.turns[0].text, 'Turn one');
      assert.equal(folded.turns[1].text, 'Reply one');

      // Pin & unpin persists on the session record.
      const pinned = updateSession('demo', forked.id, { pinned: true }, { stateDir });
      assert.equal(pinned.pinned, true);
      assert.equal(getSession('demo', forked.id, { stateDir })?.pinned, true);
      assert.equal(listSessions('demo', { stateDir }).length, 2);
    } finally {
      cleanup();
    }
  });

  it('creates a worktree from an explicit baseBranch and rejects flag-like baseBranch', async () => {
    const { repoDir, worktreeBase, stateDir, cleanup } = initTempGitRepo();
    try {
      execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'release/v1'], { stdio: 'ignore' });
      writeFileSync(join(repoDir, 'VERSION'), '1.0.0\n');
      execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
      execFileSync('git', ['-C', repoDir, 'commit', '-m', 'v1'], { stdio: 'ignore' });
      execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { stdio: 'ignore' });

      const profileInfo = { repo_id: 'demo', local_path: repoDir, worktree_base: worktreeBase };
      const session = await createSession({
        profile: 'demo',
        profileInfo,
        backend: 'codex',
        title: 'From release',
        baseBranch: 'release/v1'
      }, { stateDir });

      const logOut = execFileSync('git', ['-C', session.worktreePath!, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim();
      assert.equal(logOut, 'v1');

      await assert.rejects(
        () => createSession({ profile: 'demo', profileInfo, backend: 'codex', baseBranch: '--orphan' }, { stateDir }),
        /Invalid base branch/
      );
    } finally {
      cleanup();
    }
  });

  it('parses gh pr view statusCheckRollup into ChatPrChecksSummary', () => {
    const raw = JSON.stringify({
      number: 99,
      title: 'Add feature',
      url: 'https://github.com/Kh1ng/Parasaur/pull/99',
      headRefName: 'feat/test',
      statusCheckRollup: [
        { name: 'node', conclusion: 'SUCCESS', detailsUrl: 'https://example.com/1', workflowName: 'CI' },
        { name: 'e2e', conclusion: 'FAILURE', detailsUrl: 'https://example.com/2', workflowName: 'CI' },
        { name: 'rust', status: 'IN_PROGRESS', conclusion: '', detailsUrl: 'https://example.com/3', workflowName: 'CI' },
        { name: 'CodeQL', conclusion: 'NEUTRAL', detailsUrl: 'https://example.com/4' }
      ]
    });
    const summary = parseGhPrChecksJson(raw, 'feat/test');
    assert.equal(summary.prNumber, 99);
    assert.equal(summary.passed, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.pending, 1);
    assert.equal(summary.checks.length, 4);
    assert.equal(summary.checks[1].status, 'fail');
    assert.equal(summary.checks[3].status, 'skipped');
  });
});
