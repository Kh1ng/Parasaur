/**
 * Chat checkpoints: a snapshot of a session worktree before each user turn,
 * so a rewind can put the files back.
 *
 * Checkpoints live in a private bare repository under the session's own
 * state directory, used with --git-dir/--work-tree and its own persistent
 * index. Nothing is written to the user's repository: its branch, index,
 * stash and refs never change, nothing here can be pushed from it, and
 * deleting the directory frees the space. The store borrows the user's
 * objects through `objects/info/alternates`, so unchanged tracked files are
 * not stored twice.
 *
 * A snapshot holds tracked and untracked files and honours .gitignore. Its
 * `info/attributes` turns off text conversion and filters, so raw bytes
 * round-trip, and the commit message records file modes git does not keep.
 * Nested repositories (including submodules) and files over
 * CHECKPOINT_MAX_FILE_BYTES are not covered; they are reported, never
 * silently half-restored. This is unrelated to src/dispatch/checkpoints.rs.
 */

import { execFile } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ChatRewindFileChange } from '@git-agent-harness/contracts';

const execFileAsync = promisify(execFile);

/** Files larger than this are left out of checkpoints and reported. */
export const CHECKPOINT_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Most checkpoints kept per session and kind; the oldest go first. */
export const CHECKPOINT_LIMITS = { turn: 50, rewind: 10 } as const;
type CheckpointKind = keyof typeof CHECKPOINT_LIMITS;
const GIT_TIMEOUT_MS = 120_000;

export interface CheckpointStore {
  /** The private bare repository. */
  dir: string;
  worktree: string;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Parasaur', GIT_AUTHOR_EMAIL: 'parasaur@localhost',
  GIT_COMMITTER_NAME: 'Parasaur', GIT_COMMITTER_EMAIL: 'parasaur@localhost'
};

/** A checkpoint operation failed in git; the details are for server logs. */
export class CheckpointGitError extends Error {}

/** A files rewind would overwrite paths it cannot save first. */
export class CheckpointBlockedError extends Error {
  constructor(readonly paths: string[]) {
    super('Paths in the way of the rewind cannot be saved first.');
  }
}

/** The worktree changed after the preview the caller confirmed. */
export class CheckpointStaleError extends Error {}

/** A restore failed. `rolledBack` says whether the files are as they were. */
export class CheckpointRestoreError extends Error {
  constructor(readonly rolledBack: boolean, readonly safetyRef: string, cause: unknown) {
    super(`Restore failed${rolledBack ? ' and was rolled back' : ''}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

const locks = new Map<string, Promise<unknown>>();

/** Serializes the server's git writers on one worktree: checkpoints,
 * previews, restores and the commit route. */
export function withWorktreeLock<T>(worktree: string, use: () => Promise<T>): Promise<T> {
  const key = resolve(worktree);
  const run = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(use);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  void tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...IDENTITY };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[name];
  return env;
}

function git(store: CheckpointStore, args: string[], options: { input?: string; signal?: AbortSignal } = {}): Promise<string> {
  return new Promise((done, fail) => {
    const child = execFile('git', ['--git-dir', store.dir, '--work-tree', store.worktree, ...args], {
      cwd: store.worktree, env: cleanEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8',
      ...(options.signal ? { signal: options.signal } : {})
    }, (error, stdout, stderr) => error
      ? fail(new CheckpointGitError(`git ${args[0]} failed: ${String(stderr).trim() || error.message}`))
      : done(stdout));
    child.stdin?.end(options.input ?? '');
  });
}

const nul = (text: string) => text.split('\0').filter(Boolean);

async function ensureStore(store: CheckpointStore): Promise<void> {
  if (!existsSync(join(store.dir, 'HEAD'))) {
    mkdirSync(store.dir, { recursive: true, mode: 0o700 });
    await execFileAsync('git', ['init', '--bare', '--quiet', store.dir], { env: cleanEnv() });
    for (const [key, value] of [['core.autocrlf', 'false'], ['core.safecrlf', 'false'], ['core.fileMode', 'true'], ['gc.auto', '1000']]) {
      await execFileAsync('git', ['--git-dir', store.dir, 'config', key, value], { env: cleanEnv() });
    }
    mkdirSync(join(store.dir, 'info'), { recursive: true });
    // Highest-precedence attributes: no eol conversion, filters or encodings.
    writeFileSync(join(store.dir, 'info', 'attributes'), '* -text -eol -filter -ident -diff -merge !working-tree-encoding\n');
    const common = (await execFileAsync('git', ['rev-parse', '--git-common-dir'], { cwd: store.worktree, env: cleanEnv() })).stdout.trim();
    const objects = join(isAbsolute(common) ? common : resolve(store.worktree, common), 'objects');
    if (existsSync(objects)) writeFileSync(join(store.dir, 'objects', 'info', 'alternates'), `${objects}\n`);
  }
  // Only this process writes the store, under the worktree lock, so a lock
  // file left by a killed git is stale.
  rmSync(join(store.dir, 'index.lock'), { force: true });
}

interface Snapshot {
  tree: string;
  /** Nested repositories (`path/`) and files over the size limit. */
  notCovered: string[];
}

/** Brings the store's index up to the worktree and writes its tree. Only
 * changed paths are hashed again: the index keeps git's stat cache. */
async function snapshot(store: CheckpointStore, signal?: AbortSignal): Promise<Snapshot> {
  await ensureStore(store);
  const changed = [...new Set(nul(await git(store, ['ls-files', '-z', '-m', '-o', '--exclude-standard'], { signal })))];
  const notCovered = changed.filter((path) => {
    if (path.endsWith('/')) return true; // git lists a nested repository as a directory
    try {
      const stat = lstatSync(join(store.worktree, path));
      return stat.isFile() && stat.size > CHECKPOINT_MAX_FILE_BYTES;
    } catch {
      return false;
    }
  });
  const literal = notCovered.map((path) => path.replace(/\/$/, ''));
  if (literal.length > 0) {
    await git(store, ['rm', '-r', '--cached', '-f', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { input: literal.map((path) => `:(literal)${path}`).join('\0'), signal });
  }
  // `add -A` skips ignored paths by itself, and naming one, even to exclude
  // it, is an error.
  const ignored = new Set(literal.length === 0 ? [] : nul(await git(store, ['check-ignore', '-z', '--stdin'], { input: literal.join('\0'), signal }).catch(() => '')));
  await git(store, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
    { input: ['.', ...literal.filter((path) => !ignored.has(path)).map((path) => `:(exclude,literal)${path}`)].join('\0'), signal });
  return { tree: (await git(store, ['write-tree'], { signal })).trim(), notCovered };
}

/** File modes git does not keep (anything but 0644 and 0755). */
async function unusualModes(store: CheckpointStore, signal?: AbortSignal): Promise<Record<string, number>> {
  const modes: Record<string, number> = {};
  for (const path of nul(await git(store, ['ls-files', '-z'], { signal }))) {
    try {
      const stat = lstatSync(join(store.worktree, path));
      const mode = stat.mode & 0o7777;
      if (stat.isFile() && mode !== 0o644 && mode !== 0o755) modes[path] = mode;
    } catch { /* removed meanwhile */ }
  }
  return modes;
}

async function commit(store: CheckpointStore, tree: string, title: string, signal?: AbortSignal): Promise<string> {
  const message = `${title}\n\n${JSON.stringify({ modes: await unusualModes(store, signal) })}\n`;
  return (await git(store, ['commit-tree', tree, '-F', '-'], { input: message, signal })).trim();
}

async function recordedModes(store: CheckpointStore, ref: string): Promise<Record<string, number>> {
  const body = await git(store, ['log', '-1', '--format=%b', ref]);
  try { return (JSON.parse(body.trim()) as { modes?: Record<string, number> }).modes ?? {}; } catch { return {}; }
}

const refName = (kind: CheckpointKind, n: number) => `refs/checkpoints/${kind}-${n}`;

async function refs(store: CheckpointStore, kind: CheckpointKind): Promise<{ ref: string; n: number }[]> {
  return (await git(store, ['for-each-ref', '--format=%(refname)', 'refs/checkpoints/'])).split('\n')
    .map((ref) => ({ ref, n: Number(ref.match(new RegExp(`^refs/checkpoints/${kind}-(\\d+)$`))?.[1]) }))
    .filter(({ n }) => Number.isFinite(n))
    .sort((a, b) => b.n - a.n);
}

async function prune(store: CheckpointStore, kind: CheckpointKind): Promise<void> {
  const stale = (await refs(store, kind)).slice(CHECKPOINT_LIMITS[kind]);
  for (const { ref } of stale) await git(store, ['update-ref', '-d', ref]);
  if (stale.length > 0) await git(store, ['gc', '--auto', '--prune=now', '--quiet']).catch(() => undefined);
}

/** Records the worktree's state before user turn `turn`. Any checkpoint
 * for this turn number or a later one is removed first, so a turn whose
 * snapshot fails has none. Caller holds the worktree lock. */
export async function recordTurnCheckpoint(store: CheckpointStore, turn: number, signal?: AbortSignal): Promise<void> {
  if (existsSync(join(store.dir, 'HEAD'))) {
    for (const { ref, n } of await refs(store, 'turn')) if (n >= turn) await git(store, ['update-ref', '-d', ref]);
  }
  const { tree } = await snapshot(store, signal);
  const id = await commit(store, tree, `gah chat checkpoint: before turn ${turn}`, signal);
  signal?.throwIfAborted();
  await git(store, ['update-ref', refName('turn', turn), id]);
  await prune(store, 'turn');
}

/** The checkpoint ref recorded before `turn`, or null when none exists. */
export async function turnCheckpoint(store: CheckpointStore, turn: number): Promise<string | null> {
  if (!existsSync(join(store.dir, 'HEAD'))) return null;
  const ref = refName('turn', turn);
  return git(store, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).then(() => ref, () => null);
}

interface RestorePlan {
  targetRef: string;
  /** The worktree's tree before any path in the way was saved. */
  stateToken: string;
  safetyTree: string;
  changes: ChatRewindFileChange[];
  notCovered: string[];
  /** Paths in the way that will be saved first (ignored or not). */
  inTheWay: string[];
  blocked: string[];
}

/** Paths a restore to `targetTree` would overwrite or remove that the
 * current snapshot does not hold: an existing path where the target adds
 * one, and a file where the target needs a directory. */
async function pathsInTheWay(store: CheckpointStore, created: string[]): Promise<{ inTheWay: string[]; blocked: string[] }> {
  const inTheWay = new Set<string>();
  const blocked = new Set<string>();
  const exists = (path: string) => { try { return lstatSync(join(store.worktree, path)); } catch { return null; } };
  for (const path of created) {
    const parts = path.split('/');
    for (let depth = 1; depth <= parts.length; depth++) {
      const prefix = parts.slice(0, depth).join('/');
      const stat = exists(prefix);
      if (!stat) break;
      if (depth < parts.length && stat.isDirectory()) continue;
      inTheWay.add(prefix);
      break;
    }
  }
  for (const path of inTheWay) {
    const stat = exists(path)!;
    const files = stat.isDirectory()
      ? nul(await git(store, ['ls-files', '-z', '-o', '--', `:(literal)${path}`]))
      : [path];
    for (const file of files) {
      const fileStat = file.endsWith('/') ? null : exists(file);
      if (file.endsWith('/') || (fileStat?.isFile() && fileStat.size > CHECKPOINT_MAX_FILE_BYTES)) blocked.add(path);
    }
  }
  return { inTheWay: [...inTheWay].filter((path) => !blocked.has(path)), blocked: [...blocked] };
}

async function plan(store: CheckpointStore, targetRef: string): Promise<RestorePlan> {
  const current = await snapshot(store);
  const targetTree = (await git(store, ['rev-parse', `${targetRef}^{tree}`])).trim();
  const entries = nul(await git(store, ['diff', '-z', '--no-renames', '--name-status', current.tree, targetTree]));
  const changes: ChatRewindFileChange[] = [];
  for (let index = 0; index + 1 < entries.length; index += 2) {
    const status = entries[index][0];
    changes.push({ action: status === 'A' ? 'create' : status === 'D' ? 'delete' : 'replace', path: entries[index + 1] });
  }
  const { inTheWay, blocked } = await pathsInTheWay(store, changes.filter((change) => change.action === 'create').map((change) => change.path));
  return { targetRef, stateToken: current.tree, safetyTree: current.tree, changes, notCovered: current.notCovered, inTheWay, blocked };
}

/** What restoring `targetRef` would do. Writes only to the private store.
 * Caller holds the worktree lock. */
export async function previewRestore(store: CheckpointStore, targetRef: string): Promise<Omit<RestorePlan, 'safetyTree' | 'targetRef'>> {
  const { targetRef: _target, safetyTree: _safety, ...preview } = await plan(store, targetRef);
  return preview;
}

export interface PreparedRestore {
  /** Ref holding the files as they are now; restoring it undoes the restore. */
  safetyRef: string;
  apply(): Promise<void>;
}

/** Saves the worktree as a `rewind` checkpoint, including any path in the
 * way of the restore, ignored or not. Nothing in the worktree changes until
 * `apply`, so the caller can record the safety ref durably in between.
 * Refuses when the worktree no longer matches `expectedState` or when a path
 * in the way cannot be saved. Caller holds the worktree lock throughout. */
export async function prepareRestore(store: CheckpointStore, targetRef: string, expectedState?: string | null): Promise<PreparedRestore> {
  const restore = await plan(store, targetRef);
  if (expectedState && restore.stateToken !== expectedState) throw new CheckpointStaleError('The files changed after the preview.');
  if (restore.blocked.length > 0) throw new CheckpointBlockedError(restore.blocked);
  if (restore.inTheWay.length > 0) {
    await git(store, ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: restore.inTheWay.map((path) => `:(literal)${path}`).join('\0') });
    restore.safetyTree = (await git(store, ['write-tree'])).trim();
  }
  const safetyRef = refName('rewind', Date.now());
  await git(store, ['update-ref', safetyRef, await commit(store, restore.safetyTree, 'gah chat checkpoint: before rewind')]);
  await prune(store, 'rewind');
  const targetTree = (await git(store, ['rev-parse', `${targetRef}^{tree}`])).trim();
  const setModes = async (ref: string, paths: string[]) => {
    const modes = await recordedModes(store, ref);
    for (const path of paths) if (modes[path] !== undefined) chmodSync(join(store.worktree, path), modes[path]);
  };
  return {
    safetyRef,
    async apply() {
      try {
        // The index holds the safety tree and matches the worktree, so a
        // two-tree switch touches only the paths that differ.
        await git(store, ['read-tree', '-m', '-u', restore.safetyTree, targetTree]);
        await setModes(targetRef, restore.changes.filter((change) => change.action !== 'delete').map((change) => change.path));
      } catch (error) {
        let rolledBack = false;
        try {
          // Put back only what differs from the safety tree; a path git
          // could not touch is still as it was.
          await git(store, ['read-tree', restore.safetyTree]);
          await git(store, ['update-index', '-q', '--refresh']).catch(() => undefined);
          const differ = nul(await git(store, ['diff-files', '--name-only', '-z']));
          if (differ.length > 0) await git(store, ['checkout-index', '-f', '-z', '--stdin'], { input: differ.join('\0') });
          const saved = new Set(restore.inTheWay);
          for (const change of restore.changes) {
            if (change.action === 'create' && !saved.has(change.path)) rmSync(join(store.worktree, change.path), { force: true, recursive: true });
          }
          await setModes(safetyRef, differ);
          rolledBack = true;
        } catch { /* the safety ref still holds everything */ }
        throw new CheckpointRestoreError(rolledBack, safetyRef, error);
      }
    }
  };
}
