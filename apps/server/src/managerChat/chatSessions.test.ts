import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import type { ProfileSummary } from '@git-agent-harness/contracts';
import {
  archiveSession,
  chatTitleFromText,
  chatKey,
  createSession,
  getSession,
  listSessions,
  profileStorage,
  resolveSessionCwd,
  restoreSession,
  sessionWorktreePath,
  setChatSessionStoreOptions,
  storeSession,
  touchSession,
  updateSession
} from './chatSessions.js';
import { readLog } from './sessionLog.js';

function initRepo(path: string): void {
  execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: path });
  execFileSync('git', ['config', 'user.email', 'test@gah'], { cwd: path });
  execFileSync('git', ['config', 'user.name', 'gah test'], { cwd: path });
  writeFileSync(join(path, 'README.md'), '# repo\n');
  execFileSync('git', ['add', '.'], { cwd: path });
  execFileSync('git', ['commit', '--quiet', '-m', 'init'], { cwd: path });
}

interface TestEnv {
  stateDir: string;
  checkout: string;
  worktreeBase: string;
  profileInfo: Pick<ProfileSummary, 'repo_id' | 'local_path' | 'worktree_base'>;
}

function withEnv(testFn: (env: TestEnv) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'gah-chat-sessions-'));
    const checkout = join(root, 'checkout');
    const worktreeBase = join(root, 'worktrees');
    const stateDir = join(root, 'state');
    execFileSync('mkdir', ['-p', checkout]);
    initRepo(checkout);
    setChatSessionStoreOptions({ stateDir });
    try {
      await testFn({ stateDir, checkout, worktreeBase, profileInfo: { repo_id: 'repo', local_path: checkout, worktree_base: worktreeBase } });
    } finally {
      setChatSessionStoreOptions({ stateDir: undefined });
      execFileSync('git', ['worktree', 'prune'], { cwd: checkout });
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('session worktree paths stay inside worktree_base', () => {
  const base = resolve(tmpdir(), 'chat-worktree-boundary');
  assert.equal(sessionWorktreePath(base, 'repo', 'a1b2c3d4'), join(base, 'gah-chat-repo-a1b2c3d4'));
  for (const invalid of ['../escape', '..\\escape', 'a1b2/../../escape', base, 'a1b2\n', 'a1b2\0', '']) {
    assert.throws(() => sessionWorktreePath(base, 'repo', invalid), /Invalid chat session identity/);
  }
  assert.throws(() => sessionWorktreePath(base, 'x/../../y', 'a1b2c3d4'), /must be inside worktree_base/);
});

test('createSession makes a worktree and branch under the prune-recognized names', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  assert.match(session.branch, /^gah\/chat\/repo-[0-9a-f]{8}$/);
  assert.ok(session.worktreePath && session.worktreePath.startsWith(env.worktreeBase));
  assert.ok(existsSync(session.worktreePath!), 'worktree materialized');
  const dirs = readdirSync(env.worktreeBase);
  assert.ok(dirs.some((d) => d.startsWith('gah-chat-repo-')), `worktree dir uses the gah-chat prefix: ${dirs.join()}`);
  const branches = execFileSync('git', ['branch', '--list', session.branch], { cwd: env.checkout, encoding: 'utf8' });
  assert.ok(branches.includes(session.branch), 'branch exists in the main checkout');
  assert.equal(listSessions('p')[0].id, session.id);
}));

test('named sessions get readable branches and first messages get compact titles', withEnv(async (env) => {
  const session = await createSession({
    profile: 'p',
    profileInfo: env.profileInfo,
    backend: 'hermes',
    title: 'Fix the Retry Loop!'
  });
  assert.match(session.branch, /^gah\/chat\/repo-fix-the-retry-loop-[0-9a-f]{8}$/);
  assert.equal(chatTitleFromText('  Fix   the retry loop\nwithout losing work  '), 'Fix the retry loop without losing work');
  assert.equal(chatTitleFromText(''), null);
  assert.equal(chatTitleFromText('x'.repeat(80)), `${'x'.repeat(63)}…`);
}));

test('createSession without a worktree_base still works (checkout mode)', withEnv(async (env) => {
  const session = await createSession({
    profile: 'p',
    profileInfo: { repo_id: 'repo', local_path: env.checkout, worktree_base: '' },
    backend: 'codex'
  });
  assert.equal(session.worktreePath, null);
  assert.ok(session.branch, 'branch still named for later promotion');
}));

test('reasoning effort persists on the session and updates in place', withEnv(async (env) => {
  const created = await createSession({
    profile: 'p',
    profileInfo: env.profileInfo,
    backend: 'codex',
    reasoningEffort: 'xhigh'
  });
  assert.equal(created.reasoningEffort, 'xhigh');
  assert.equal(getSession('p', created.id)?.reasoningEffort, 'xhigh');

  const cleared = updateSession('p', created.id, { reasoningEffort: null });
  assert.equal(cleared.reasoningEffort, null);

  const pinned = updateSession('p', created.id, { reasoningEffort: 'low' });
  assert.equal(pinned.reasoningEffort, 'low');
}));

test('editing a generated title clears its helper provenance', withEnv(async (env) => {
  const created = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'codex' });
  const suggested = updateSession('p', created.id, {
    title: 'Review helper routing',
    titleSuggestion: { backend: 'codex', backendInstance: 'work', effectiveModel: 'gpt-6-luna', actualModel: 'gpt-6-luna' }
  });
  assert.equal(suggested.titleSuggestion?.effectiveModel, 'gpt-6-luna');
  assert.equal(updateSession('p', created.id, { title: 'My title' }).titleSuggestion, undefined);
}));

test('named backend account survives a session-store restart', withEnv(async (env) => {
  const created = await createSession({
    profile: 'p', profileInfo: env.profileInfo, backend: 'codex', backendInstance: 'codex-work'
  });
  setChatSessionStoreOptions({ stateDir: undefined });
  setChatSessionStoreOptions({ stateDir: env.stateDir });
  assert.equal(getSession('p', created.id)?.backendInstance, 'codex-work');
}));

test('legacy indexes derive live/archive outcomes without a migration command', withEnv(async (env) => {
  const projectDir = join(env.stateDir, 'project-p');
  execFileSync('mkdir', ['-p', projectDir]);
  writeFileSync(join(projectDir, 'sessions.json'), JSON.stringify({ sessions: [{
    id: 'legacy', profile: 'p', worktreePath: null, branch: 'gah/chat/repo-legacy', backend: 'codex', model: null,
    title: null, createdAt: 1, lastActiveAt: 2, archivedAt: null
  }] }));
  const legacy = listSessions('p')[0];
  assert.equal(legacy.outcome, 'live');
  assert.equal(legacy.settledAt, null);
  assert.equal(legacy.settledReason, null);
}));

test('archiveSession saves dirty work and restoreSession rematerializes it idempotently', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  writeFileSync(join(session.worktreePath!, 'dirty.txt'), 'uncommitted work\n');
  const archived = await archiveSession('p', session.id, env.profileInfo);

  assert.ok(archived.archivedAt !== null, 'marked archived');
  assert.equal(archived.outcome, 'archived');
  assert.equal(archived.settledAt, null);
  assert.equal(archived.worktreePath, null);
  assert.ok(!existsSync(session.worktreePath!), 'worktree removed');
  const branches = execFileSync('git', ['branch', '--list', session.branch], { cwd: env.checkout, encoding: 'utf8' });
  assert.ok(branches.includes(session.branch), 'branch survives archive');

  const sessionDir = join(env.stateDir, 'project-p', `session-${session.id}`);
  const patches = readdirSync(sessionDir).filter((f) => f.endsWith('.patch'));
  assert.equal(patches.length, 1, 'exactly one patch');
  const patch = readFileSync(join(sessionDir, patches[0]), 'utf8');
  assert.match(patch, /dirty\.txt/, 'patch captures the uncommitted file');

  const restored = await restoreSession('p', session.id, env.profileInfo);
  assert.equal(restored.outcome, 'live');
  assert.equal(restored.archivedAt, null);
  assert.ok(restored.worktreePath && existsSync(restored.worktreePath));
  assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: restored.worktreePath!, encoding: 'utf8' }).trim(), session.branch);
  assert.equal(readFileSync(join(restored.worktreePath!, 'dirty.txt'), 'utf8'), 'uncommitted work\n');
  assert.equal((await restoreSession('p', session.id, env.profileInfo)).worktreePath, restored.worktreePath);
}));

test('archive saves binary and untracked work privately and restores it byte-for-byte', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  const worktree = session.worktreePath!;
  writeFileSync(join(worktree, 'blob.bin'), Buffer.from([0, 1, 2, 3, 255, 254, 0, 10, 13]));
  execFileSync('git', ['add', 'blob.bin'], { cwd: worktree });
  execFileSync('git', ['commit', '--quiet', '-m', 'add blob'], { cwd: worktree });
  // Operator diff settings must not leak into the saved patch.
  execFileSync('git', ['config', 'diff.external', 'echo'], { cwd: env.checkout });
  execFileSync('git', ['config', 'diff.noprefix', 'true'], { cwd: env.checkout });
  const blob = Buffer.from([0, 9, 8, 7, 255, 0, 128, 10, 0, 1]);
  const untracked = Buffer.from('new file\r\nwith caf\xe9 bytes\n', 'latin1');
  writeFileSync(join(worktree, 'blob.bin'), blob);
  writeFileSync(join(worktree, 'notes.txt'), untracked);

  await archiveSession('p', session.id, env.profileInfo);
  assert.ok(!existsSync(worktree), 'worktree removed after a verified patch');
  const sessionDir = join(env.stateDir, 'project-p', `session-${session.id}`);
  const files = readdirSync(sessionDir);
  const patches = files.filter((f) => /^archive-\d+\.patch$/.test(f));
  assert.equal(patches.length, 1);
  assert.deepEqual(files.filter((f) => f.startsWith('.archive.')), [], 'no temporary files left behind');
  assert.equal(statSync(join(sessionDir, patches[0])).mode & 0o777, 0o600);
  assert.equal(statSync(sessionDir).mode & 0o777, 0o700);

  const restored = await restoreSession('p', session.id, env.profileInfo);
  assert.deepEqual(readFileSync(join(restored.worktreePath!, 'blob.bin')), blob);
  assert.deepEqual(readFileSync(join(restored.worktreePath!, 'notes.txt')), untracked);
}));

test('archive keeps the worktree when its patch would not restore onto the branch', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  const worktree = session.worktreePath!;
  // Work committed off the session branch: a patch against HEAD cannot
  // replay onto the branch tip that restore uses.
  execFileSync('git', ['checkout', '--quiet', '--detach'], { cwd: worktree });
  writeFileSync(join(worktree, 'README.md'), '# detached\n');
  execFileSync('git', ['commit', '--quiet', '-am', 'detached'], { cwd: worktree });
  writeFileSync(join(worktree, 'README.md'), '# detached and dirty\n');

  await assert.rejects(archiveSession('p', session.id, env.profileInfo), (error: Error & { code?: string }) => {
    assert.equal(error.code, 'chat_archive_unverified');
    return true;
  });
  assert.ok(existsSync(worktree), 'worktree kept');
  assert.equal(readFileSync(join(worktree, 'README.md'), 'utf8'), '# detached and dirty\n');
  const stored = getSession('p', session.id)!;
  assert.equal(stored.archivedAt, null);
  assert.equal(stored.worktreePath, worktree);
  const sessionDir = join(env.stateDir, 'project-p', `session-${session.id}`);
  assert.deepEqual(existsSync(sessionDir) ? readdirSync(sessionDir) : [], [], 'no patch or temporary files written');
}));

test('restoreSession degrades to checkout mode when the branch never existed', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  await archiveSession('p', session.id, env.profileInfo);
  // A session restored after its branch disappeared (pre-worktree-era
  // session, or a pruned branch) must not fail on `git worktree add` for a
  // branch that does not exist.
  execFileSync('git', ['branch', '-D', session.branch], { cwd: env.checkout });

  const restored = await restoreSession('p', session.id, env.profileInfo);
  assert.equal(restored.outcome, 'live');
  assert.equal(restored.archivedAt, null);
  assert.equal(restored.worktreePath, null, 'no worktree for a missing branch');
}));

test('restoreSession refuses to drop saved work when the branch is gone', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  writeFileSync(join(session.worktreePath!, 'dirty.txt'), 'uncommitted work\n');
  await archiveSession('p', session.id, env.profileInfo);
  execFileSync('git', ['branch', '-D', session.branch], { cwd: env.checkout });

  await assert.rejects(restoreSession('p', session.id, env.profileInfo), /saved work is in .*archive-\d+\.patch/);
}));

test('settled archive keeps the same patch and branch safety while recording a distinct outcome', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'codex' });
  writeFileSync(join(session.worktreePath!, 'delivered-but-local.txt'), 'recovery work\n');
  const settled = await archiveSession('p', session.id, env.profileInfo, undefined, { reason: 'merged' });

  assert.equal(settled.outcome, 'settled');
  assert.equal(settled.settledReason, 'merged');
  assert.ok(settled.settledAt !== null);
  assert.ok(!existsSync(session.worktreePath!));
  assert.ok(execFileSync('git', ['branch', '--list', session.branch], { cwd: env.checkout, encoding: 'utf8' }).includes(session.branch));
  const sessionDir = join(env.stateDir, 'project-p', `session-${session.id}`);
  assert.equal(readdirSync(sessionDir).filter((file) => file.endsWith('.patch')).length, 1);
  await assert.rejects(restoreSession('p', session.id, env.profileInfo), /settled/);
}));

test('settled archive appends a session/settled event recording why (#1036)', withEnv(async (env) => {
  const merged = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'codex' });
  await archiveSession('p', merged.id, env.profileInfo, { stateDir: env.stateDir }, { reason: 'merged' }, {
    pullRequest: { id: '1049', url: 'https://github.com/owner/repo/pull/1049', sourceSha: 'abc123' }
  });

  const closed = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'codex' });
  await archiveSession('p', closed.id, env.profileInfo, { stateDir: env.stateDir }, { reason: 'closed' }, {
    issue: { number: 1036 }
  });

  const plain = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'codex' });
  await archiveSession('p', plain.id, env.profileInfo);

  const events = readLog('p', { stateDir: env.stateDir, sessionId: merged.id });
  const settledEvent = events.find((event) => event.type === 'session/settled');
  assert.ok(settledEvent, 'settled event in the log');
  assert.equal(settledEvent.reason, 'merged');
  assert.deepEqual(settledEvent.pullRequest, { id: '1049', url: 'https://github.com/owner/repo/pull/1049', sourceSha: 'abc123' });

  const closedEvents = readLog('p', { stateDir: env.stateDir, sessionId: closed.id });
  const closedEvent = closedEvents.find((event) => event.type === 'session/settled');
  assert.ok(closedEvent, 'closed settle records the issue');
  assert.deepEqual(closedEvent.issue, { number: 1036 });

  // A plain archive (no settlement) writes no settled event.
  const plainEvents = readLog('p', { stateDir: env.stateDir, sessionId: plain.id });
  assert.equal(plainEvents.find((event) => event.type === 'session/settled'), undefined);
}));

test('archiveSession of a clean worktree writes no patch', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  await archiveSession('p', session.id, env.profileInfo);
  const sessionDir = join(env.stateDir, 'project-p', `session-${session.id}`);
  assert.ok(!existsSync(sessionDir) || readdirSync(sessionDir).every((f) => !f.endsWith('.patch')));
}));

test('profileStorage measures per-session allocation and projected reclaim', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'codex' });
  writeFileSync(join(session.worktreePath!, 'storage.bin'), Buffer.alloc(8 * 1024));
  const storage = await profileStorage('p', 14, new Set([session.id]), undefined, session.lastActiveAt + 15 * 86_400_000);
  assert.equal(storage.sessions.length, 1);
  assert.ok((storage.sessions[0].worktreeBytes ?? -1) >= 8 * 1024);
  assert.equal(storage.sessions[0].projectedReclaimBytes, storage.sessions[0].worktreeBytes);
  assert.equal(storage.sessions[0].idle, true);
  assert.equal(storage.projectedReclaimBytes, storage.worktreeBytes);
}));

test('resolveSessionCwd rematerializes a reclaimed worktree from the branch', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  // Simulate `gah prune` reclaiming the idle clean worktree.
  execFileSync('git', ['worktree', 'remove', session.worktreePath!], { cwd: env.checkout });
  assert.ok(!existsSync(session.worktreePath!));

  const resolved = await resolveSessionCwd('p', session.id, env.profileInfo);
  assert.ok(resolved, 'session resolves after reclamation');
  assert.equal(resolved!.cwd, session.worktreePath);
  assert.ok(existsSync(session.worktreePath!), 'worktree rematerialized');

  // A committed branch change survives the round trip.
  writeFileSync(join(session.worktreePath!, 'kept.txt'), 'branch state\n');
  execFileSync('git', ['add', '.'], { cwd: session.worktreePath! });
  execFileSync('git', ['commit', '--quiet', '-m', 'work'], { cwd: session.worktreePath! });
  execFileSync('git', ['worktree', 'remove', session.worktreePath!], { cwd: env.checkout });
  const again = await resolveSessionCwd('p', session.id, env.profileInfo);
  assert.ok(existsSync(join(again!.cwd, 'kept.txt')), 'branch content restored');
}));

test('resolveSessionCwd rejects unknown and archived sessions', withEnv(async (env) => {
  assert.equal(await resolveSessionCwd('p', 'nope', env.profileInfo), null);
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  await archiveSession('p', session.id, env.profileInfo);
  assert.equal(await resolveSessionCwd('p', session.id, env.profileInfo), null);
}));

test('touchSession updates lastActiveAt only for live sessions', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  const before = getSession('p', session.id)!.lastActiveAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  touchSession('p', session.id);
  assert.ok(getSession('p', session.id)!.lastActiveAt > before, 'activity recorded');
  touchSession('p', 'missing'); // must not throw
}));

test('chatKey keeps the bare profile for the default session', () => {
  assert.equal(chatKey('p'), 'p');
  assert.equal(chatKey('p', 'default'), 'p');
  assert.equal(chatKey('p', 'abc123'), 'p#abc123');
  assert.equal(chatKey('team#prod'), 'team#prod');
  assert.equal(chatKey('team#prod', 's1'), 'team#prod#s1');
});

test('createSession stores the pinned model; updateSession switches backend/model in place', withEnv(async (env) => {
  const session = await createSession({
    profile: 'p',
    profileInfo: env.profileInfo,
    backend: 'hermes',
    model: 'mock-strong'
  });
  assert.equal(session.model, 'mock-strong');

  // Switching model/backend never touches the worktree or the branch.
  const switched = updateSession('p', session.id, { backend: 'codex', model: null });
  assert.equal(switched.backend, 'codex');
  assert.equal(switched.model, null);
  assert.equal(switched.worktreePath, session.worktreePath);
  assert.equal(switched.branch, session.branch);

  // Unknown or archived sessions refuse updates loudly.
  assert.throws(() => updateSession('p', 'missing', { backend: 'codex' }), /No chat session/);
  await archiveSession('p', session.id, env.profileInfo);
  assert.throws(() => updateSession('p', session.id, { backend: 'hermes' }), /archived/);
}));

 test('remote workspace allocation stays unknown even when its path exists on central', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  storeSession({ ...session, remoteWorkspace: true, nodeId: 'worker' });
  const storage = await profileStorage('p', 14, new Set([session.id]));
  assert.equal(storage.sessions[0].worktreeBytes, null);
  assert.equal(storage.worktreeBytes, null);
  assert.equal(storage.projectedReclaimBytes, null);
}));

test('server-managed git commits never contain staged attachment copies', withEnv(async (env) => {
  // A real bare origin, so publishWorkspace's handoff push runs for real.
  const root = dirname(env.stateDir);
  const bare = join(root, 'origin.git');
  execFileSync('git', ['init', '--quiet', '--bare', bare]);
  execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: env.checkout });
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  // Dirty work AND a staged attachment copy in the session's linked
  // worktree -- the normal case for a chat with attachments.
  writeFileSync(join(session.worktreePath!, 'dirty.txt'), 'uncommitted work\n');
  execFileSync('mkdir', ['-p', join(session.worktreePath!, '.gah', 'attachments', 'conv-stale')]);
  writeFileSync(join(session.worktreePath!, '.gah', 'attachments', 'conv-stale', 'deadbeefdeadbeef'), 'ATTACHMENT BYTES\n');

  const { publishWorkspace } = await import('./chatSessions.js');
  const published = await publishWorkspace('p', session.id, env.profileInfo);
  const committed = execFileSync('git', ['ls-tree', '-r', '--name-only', published.commit], { cwd: env.checkout, encoding: 'utf8' });
  assert.ok(committed.includes('dirty.txt'), 'the dirty work rides the handoff commit');
  assert.ok(!committed.includes('.gah'), 'staged attachment bytes never enter a server-managed commit');
}));

test('archive patches save dirty work without staged attachment copies', withEnv(async (env) => {
  const session = await createSession({ profile: 'p', profileInfo: env.profileInfo, backend: 'hermes' });
  writeFileSync(join(session.worktreePath!, 'dirty.txt'), 'uncommitted work\n');
  execFileSync('mkdir', ['-p', join(session.worktreePath!, '.gah', 'attachments', 'conv-stale')]);
  writeFileSync(join(session.worktreePath!, '.gah', 'attachments', 'conv-stale', 'deadbeefdeadbeef'), 'ATTACHMENT BYTES\n');

  await archiveSession('p', session.id, env.profileInfo);
  const sessionDir = join(env.stateDir, 'project-p', `session-${session.id}`);
  const patches = readdirSync(sessionDir).filter((name) => name.startsWith('archive-') && name.endsWith('.patch'));
  assert.equal(patches.length, 1, 'one archive patch was saved');
  const patch = readFileSync(join(sessionDir, patches[0]), 'utf8');
  assert.ok(patch.includes('dirty.txt'), 'the dirty work is preserved');
  assert.ok(!patch.includes('ATTACHMENT BYTES'), 'staged attachment bytes never enter the archive patch');
  assert.ok(!patch.includes('.gah'), 'the staging tree never appears in the archive patch');
}));
