/**
 * Chat checkpoints: a snapshot of a session worktree before each user turn,
 * so a rewind can put the files back.
 *
 * A checkpoint is a commit object under refs/gah/chat-checkpoints/<session>/,
 * built from a scratch index (GIT_INDEX_FILE), so the session branch, its
 * index and the stash never move. It holds tracked and untracked files and
 * honours .gitignore. This is unrelated to src/dispatch/checkpoints.rs.
 */

import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Most checkpoints kept per session and kind; the oldest go first. */
export const CHECKPOINT_LIMITS = { turn: 50, rewind: 10 } as const;
type CheckpointKind = keyof typeof CHECKPOINT_LIMITS;

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Parasaur', GIT_AUTHOR_EMAIL: 'parasaur@localhost',
  GIT_COMMITTER_NAME: 'Parasaur', GIT_COMMITTER_EMAIL: 'parasaur@localhost'
};

function refPrefix(sessionId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throw new Error('Invalid chat session identity');
  return `refs/gah/chat-checkpoints/${sessionId}/`;
}

export function checkpointRef(sessionId: string, kind: CheckpointKind, n: number): string {
  return `${refPrefix(sessionId)}${kind}-${n}`;
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, env: env ?? process.env, maxBuffer: 32 * 1024 * 1024 });
  return stdout.trim();
}

/** Runs `use` with a scratch index that holds the worktree's current state. */
async function withSnapshot<T>(worktree: string, use: (tree: string, head: string | null, env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'gah-chat-checkpoint-'));
  const env = { ...process.env, ...IDENTITY, GIT_INDEX_FILE: join(dir, 'index') };
  try {
    const head = await git(worktree, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => null);
    // Start from the real index so unchanged files are not rehashed, then
    // stage everything into the copy; the real index is never written.
    const realIndex = await git(worktree, ['rev-parse', '--git-path', 'index']);
    const realIndexPath = isAbsolute(realIndex) ? realIndex : join(worktree, realIndex);
    if (existsSync(realIndexPath)) copyFileSync(realIndexPath, env.GIT_INDEX_FILE);
    else if (head) await git(worktree, ['read-tree', head], env);
    await git(worktree, ['add', '-A'], env);
    return await use(await git(worktree, ['write-tree'], env), head, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function commitTree(worktree: string, tree: string, head: string | null, message: string, env: NodeJS.ProcessEnv): Promise<string> {
  return git(worktree, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', message], env);
}

async function prune(worktree: string, sessionId: string, kind: CheckpointKind): Promise<void> {
  const refs = (await git(worktree, ['for-each-ref', '--format=%(refname)', refPrefix(sessionId)])).split('\n')
    .map((ref) => ({ ref, n: Number(ref.slice(refPrefix(sessionId).length).match(new RegExp(`^${kind}-(\\d+)$`))?.[1]) }))
    .filter(({ n }) => Number.isFinite(n))
    .sort((a, b) => b.n - a.n);
  for (const { ref } of refs.slice(CHECKPOINT_LIMITS[kind])) await git(worktree, ['update-ref', '-d', ref]);
}

/** Records the worktree's state before user turn `turn` starts. */
export async function recordTurnCheckpoint(worktree: string, sessionId: string, turn: number): Promise<string> {
  const commit = await withSnapshot(worktree, (tree, head, env) => commitTree(worktree, tree, head, `gah chat checkpoint: before turn ${turn}`, env));
  await git(worktree, ['update-ref', checkpointRef(sessionId, 'turn', turn), commit]);
  await prune(worktree, sessionId, 'turn');
  return commit;
}

/** The checkpoint commit recorded before `turn`, or null when none exists. */
export async function turnCheckpoint(worktree: string, sessionId: string, turn: number): Promise<string | null> {
  return git(worktree, ['rev-parse', '--verify', '-q', `${checkpointRef(sessionId, 'turn', turn)}^{commit}`]).catch(() => null);
}

/** Paths that differ between `commit` and the worktree now, as
 * `<status>\t<path>` lines (what restoring `commit` would discard). */
export async function changesSince(worktree: string, commit: string): Promise<string[]> {
  return withSnapshot(worktree, async (tree) => {
    const out = await git(worktree, ['diff', '--no-renames', '--name-status', `${commit}^{tree}`, tree]);
    return out ? out.split('\n') : [];
  });
}

/** Restores the worktree's files to `commit`. The current state is first
 * recorded as a `rewind` checkpoint, whose ref is returned so the restore can
 * be undone. Ignored files, the branch, the index and the stash are left alone. */
export async function restoreCheckpoint(worktree: string, sessionId: string, commit: string): Promise<string> {
  return withSnapshot(worktree, async (tree, head, env) => {
    const safety = await commitTree(worktree, tree, head, 'gah chat checkpoint: before rewind', env);
    const ref = checkpointRef(sessionId, 'rewind', Date.now());
    await git(worktree, ['update-ref', ref, safety]);
    await prune(worktree, sessionId, 'rewind');
    // The scratch index matches the worktree exactly, so a two-tree switch
    // updates, adds and deletes just the paths that differ.
    await git(worktree, ['read-tree', '-m', '-u', tree, `${commit}^{tree}`], env);
    return ref;
  });
}

/** Deletes every checkpoint of a session (its storage is being reclaimed). */
export async function dropCheckpoints(repoPath: string, sessionId: string): Promise<void> {
  const refs = await git(repoPath, ['for-each-ref', '--format=%(refname)', refPrefix(sessionId)]);
  for (const ref of refs.split('\n').filter(Boolean)) await git(repoPath, ['update-ref', '-d', ref]);
}
