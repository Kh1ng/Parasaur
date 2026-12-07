/**
 * Chat checkpoints: a snapshot of a session worktree before each user turn,
 * so a rewind can put the files back.
 *
 * Checkpoints live in a private bare repository under the session's own
 * state directory, used with --git-dir/--work-tree and its own persistent
 * index. Nothing is written to the user's repository, nothing here can be
 * pushed from it, and deleting the directory frees the space. The store is
 * self-contained: it never borrows objects from the user's repository, so
 * maintenance there cannot damage a checkpoint.
 *
 * A snapshot holds tracked and untracked files and honours .gitignore. Its
 * `info/attributes` turns off text conversion and filters, so raw bytes
 * round-trip. Each checkpoint commit records, in its message, the file modes
 * git does not keep and the paths it left out: nested repositories
 * (including submodules) and files over CHECKPOINT_MAX_FILE_BYTES. Those are
 * reported, never silently half-restored. Unrelated to
 * src/dispatch/checkpoints.rs.
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { ChatRewindFileChange } from '@git-agent-harness/contracts';

/** Files larger than this are left out of checkpoints and reported. */
export const CHECKPOINT_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Most checkpoints kept per session and kind; the oldest go first. */
export const CHECKPOINT_LIMITS = { turn: 50, rewind: 10 } as const;
/** Most bytes one session's checkpoint store may hold; past it the oldest
 * turn checkpoints are dropped. */
export const CHECKPOINT_STORE_BUDGET_BYTES = 512 * 1024 * 1024;

function budgetBytes(): number {
  const raw = Number.parseInt(process.env.PARASAUR_CHAT_CHECKPOINT_BUDGET_BYTES ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : CHECKPOINT_STORE_BUDGET_BYTES;
}
type CheckpointKind = keyof typeof CHECKPOINT_LIMITS;
const GIT_TIMEOUT_MS = 120_000;
/** Paths per `git add`: each batch saves the index, so an interrupted
 * snapshot keeps its progress for the next one. */
const ADD_BATCH = 1000;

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

/** A checkpoint lacks objects it needs, so it cannot be restored. */
export class CheckpointDamagedError extends Error {}

/** A restore failed. `rolledBack` says whether the files are as they were. */
export class CheckpointRestoreError extends Error {
  /** Paths that changed while the restore ran, by someone else: neither as
   * the restore wrote them nor as they were saved. Left as they are. */
  leftAsIs: string[] = [];

  constructor(public rolledBack: boolean, readonly safetyRef: string, cause: unknown) {
    super(`Restore failed${rolledBack ? ' and was rolled back' : ''}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

const locks = new Map<string, Promise<unknown>>();

/** Serializes the server's git writers on one worktree: checkpoints,
 * previews, restores and the commit route. */
export function withWorktreeLock<T>(worktree: string, use: () => Promise<T>): Promise<T> {
  const key = resolve(worktree);
  const result = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(use);
  const tail = result.catch(() => undefined);
  locks.set(key, tail);
  void tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return result;
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...IDENTITY };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[name];
  return env;
}

function run(args: string[], cwd: string, options: { input?: string; signal?: AbortSignal; name?: string } = {}): Promise<string> {
  const name = options.name ?? args[0];
  if (options.signal?.aborted) return Promise.reject(new CheckpointGitError(`git ${name} not started: aborted`));
  return new Promise((done, fail) => {
    const child = execFile('git', args, {
      cwd, env: cleanEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8',
      ...(options.signal ? { signal: options.signal } : {})
    }, (error, stdout, stderr) => error
      ? fail(new CheckpointGitError(`git ${name} failed: ${String(stderr).trim() || error.message}`))
      : done(stdout));
    // A child that exits without reading stdin closes the pipe: the write
    // then fails with EPIPE, which is the command's failure, not a crash.
    child.stdin?.on('error', () => undefined);
    if (options.input) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

function git(store: CheckpointStore, args: string[], options: { input?: string; signal?: AbortSignal } = {}): Promise<string> {
  return run(['--git-dir', store.dir, '--work-tree', store.worktree, ...args], store.worktree, { ...options, name: args[0] });
}

/** Test seam for the git runner. */
export const checkpointGit = git;

const nul = (text: string) => text.split('\0').filter(Boolean);
const literal = (path: string) => `:(literal)${path}`;

function stat(store: CheckpointStore, path: string) {
  try { return lstatSync(join(store.worktree, path)); } catch { return null; }
}

/** True when `path` sits inside the worktree by its real parent directory,
 * so touching it cannot reach outside through a symlinked ancestor. */
function insideWorktree(store: CheckpointStore, path: string): boolean {
  try {
    const root = realpathSync(store.worktree);
    const parent = realpathSync(dirname(join(store.worktree, path)));
    return parent === root || parent.startsWith(root + sep);
  } catch {
    return false;
  }
}

async function ensureStore(store: CheckpointStore): Promise<void> {
  if (!existsSync(join(store.dir, 'HEAD'))) {
    mkdirSync(store.dir, { recursive: true, mode: 0o700 });
    await run(['init', '--bare', '--quiet', store.dir], store.worktree);
    for (const [key, value] of [['core.autocrlf', 'false'], ['core.safecrlf', 'false'], ['core.fileMode', 'true'], ['gc.auto', '0']]) {
      await run(['--git-dir', store.dir, 'config', key, value], store.worktree);
    }
    mkdirSync(join(store.dir, 'info'), { recursive: true });
    // Highest-precedence attributes: no eol conversion, filters or encodings.
    writeFileSync(join(store.dir, 'info', 'attributes'), '* -text -eol -filter -ident -diff -merge !working-tree-encoding\n');
  }
  const alternates = join(store.dir, 'objects', 'info', 'alternates');
  if (existsSync(alternates)) {
    // A store from before checkpoints were self-contained: copy what it
    // borrows, then stop borrowing. If the borrowed objects are already
    // gone, its checkpoints cannot be restored: start a fresh store and
    // remember that earlier turns were lost.
    const repacked = await git(store, ['repack', '-a', '-d', '-q']).then(() => true, () => false);
    if (repacked) {
      rmSync(alternates, { force: true });
    } else {
      rmSync(store.dir, { recursive: true, force: true });
      await ensureStore(store);
      writeFileSync(join(store.dir, 'info', 'reset'), `${new Date().toISOString()}\n`);
      return;
    }
  }
  // Only this process writes the store, under the worktree lock, so a lock
  // file left by a killed git is stale.
  rmSync(join(store.dir, 'index.lock'), { force: true });
}

/** True when this session's checkpoint store was found damaged and was
 * started again, so checkpoints from before that are gone. */
export function checkpointStoreWasReset(store: CheckpointStore): boolean {
  return existsSync(join(store.dir, 'info', 'reset'));
}

interface Manifest {
  /** Modes git does not keep (anything but 0644 and 0755), by path. */
  modes: Record<string, number>;
  /** Nested repositories (`path/`) and files over the size limit. */
  notCovered: string[];
}

interface Snapshot extends Manifest {
  tree: string;
}

function abortable(signal: AbortSignal | undefined, index: number): void {
  if (index % 500 === 0) signal?.throwIfAborted();
}

/** Brings the store's index up to the worktree and writes its tree. Only
 * changed paths are hashed again: the index keeps git's stat cache. */
async function snapshot(store: CheckpointStore, signal?: AbortSignal): Promise<Snapshot> {
  await ensureStore(store);
  const changed = [...new Set(nul(await git(store, ['ls-files', '-z', '-m', '-o', '--exclude-standard'], { signal })))];
  const notCovered = changed.filter((path, index) => {
    abortable(signal, index);
    if (path.endsWith('/')) return true; // git lists a nested repository as a directory
    const found = stat(store, path);
    return !!found?.isFile() && found.size > CHECKPOINT_MAX_FILE_BYTES;
  });
  const excluded = new Set(notCovered);
  const left = notCovered.map((path) => path.replace(/\/$/, ''));
  if (left.length > 0) {
    await git(store, ['rm', '-r', '--cached', '-f', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { input: left.map(literal).join('\0'), signal });
  }
  // A path that is gone, or now behind a symlink, cannot be named in a
  // pathspec; it is dropped from the index directly.
  const gone = (path: string) => {
    const parts = path.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      if (!stat(store, parts.slice(0, depth).join('/'))?.isDirectory()) return true;
    }
    return !stat(store, path);
  };
  const removed = changed.filter((path) => !excluded.has(path) && gone(path));
  if (removed.length > 0) await git(store, ['update-index', '--force-remove', '-z', '--stdin'], { input: removed.join('\0'), signal });
  const dropped = new Set(removed);
  const toAdd = changed.filter((path) => !excluded.has(path) && !dropped.has(path));
  for (let start = 0; start < toAdd.length; start += ADD_BATCH) {
    await git(store, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { input: toAdd.slice(start, start + ADD_BATCH).map(literal).join('\0'), signal });
  }
  const tree = (await git(store, ['write-tree'], { signal })).trim();
  return { tree, notCovered: notCovered.sort(), modes: await unusualModes(store, signal) };
}

async function unusualModes(store: CheckpointStore, signal?: AbortSignal): Promise<Record<string, number>> {
  const modes: Record<string, number> = {};
  nul(await git(store, ['ls-files', '-z'], { signal })).forEach((path, index) => {
    abortable(signal, index);
    const found = stat(store, path);
    const mode = (found?.mode ?? 0) & 0o7777;
    if (found?.isFile() && mode !== 0o644 && mode !== 0o755) modes[path] = mode;
  });
  return modes;
}

async function commit(store: CheckpointStore, tree: string, manifest: Manifest, title: string, signal?: AbortSignal): Promise<string> {
  const message = `${title}\n\n${JSON.stringify(manifest)}\n`;
  return (await git(store, ['commit-tree', tree, '-F', '-'], { input: message, signal })).trim();
}

async function readManifest(store: CheckpointStore, ref: string): Promise<Manifest> {
  const body = await git(store, ['log', '-1', '--format=%b', ref]);
  try {
    const parsed = JSON.parse(body.trim()) as Partial<Manifest>;
    return { modes: parsed.modes ?? {}, notCovered: parsed.notCovered ?? [] };
  } catch {
    return { modes: {}, notCovered: [] };
  }
}

/** Every blob of a tree (files and symlinks) by path, with its object id. */
async function treeBlobs(store: CheckpointStore, tree: string): Promise<Map<string, { kind: string; oid: string }>> {
  const blobs = new Map<string, { kind: string; oid: string }>();
  for (const entry of nul(await git(store, ['ls-tree', '-r', '-z', tree]))) {
    const [kind, type, oid] = entry.slice(0, entry.indexOf('\t')).split(' ');
    if (type === 'blob') blobs.set(entry.slice(entry.indexOf('\t') + 1), { kind, oid });
  }
  return blobs;
}

/** Regular-file paths of a tree with the mode each should have on disk. */
function fileModes(blobs: Map<string, { kind: string }>, manifest: Manifest): Map<string, number> {
  const modes = new Map<string, number>();
  for (const [path, { kind }] of blobs) {
    if (kind !== '100644' && kind !== '100755') continue;
    modes.set(path, manifest.modes[path] ?? (kind === '100755' ? 0o755 : 0o644));
  }
  return modes;
}

/** The object id git would give a path's bytes on disk, or null when it is
 * absent or a directory. */
function diskBlob(store: CheckpointStore, path: string, algorithm: string): string | null {
  const found = stat(store, path);
  if (!found || found.isDirectory()) return null;
  const full = join(store.worktree, path);
  const bytes = found.isSymbolicLink() ? Buffer.from(readlinkSync(full)) : readFileSync(full);
  return createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** Fails unless every object `ref` needs is in the store. */
async function assertComplete(store: CheckpointStore, ref: string): Promise<void> {
  const listed = await git(store, ['rev-list', '--objects', '--missing=print', ref]).catch(() => '?');
  if (listed.split('\n').some((line) => line.startsWith('?'))) throw new CheckpointDamagedError(`Checkpoint ${ref} is missing objects.`);
}

const refName = (kind: CheckpointKind, n: number) => `refs/checkpoints/${kind}-${n}`;

async function refs(store: CheckpointStore, kind: CheckpointKind): Promise<{ ref: string; n: number }[]> {
  return (await git(store, ['for-each-ref', '--format=%(refname)', 'refs/checkpoints/'])).split('\n')
    .map((ref) => ({ ref, n: Number(ref.match(new RegExp(`^refs/checkpoints/${kind}-(\\d+)$`))?.[1]) }))
    .filter(({ n }) => Number.isFinite(n))
    .sort((a, b) => b.n - a.n);
}

async function storeBytes(store: CheckpointStore): Promise<number> {
  const counts = Object.fromEntries((await git(store, ['count-objects', '-v'])).split('\n')
    .map((line) => line.split(': ')).map(([key, value]) => [key, Number(value)]));
  return ((counts.size ?? 0) + (counts['size-pack'] ?? 0)) * 1024;
}

/** Keeps the per-kind count cap, never dropping a ref in `keep`. With
 * `budget`, also keeps the store under its byte budget by dropping the
 * oldest turn checkpoints (the newest always stays); safety checkpoints are
 * never dropped for bytes. Never runs during a restore. */
async function retain(store: CheckpointStore, kind: CheckpointKind, options: { keep?: Set<string>; budget?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const { keep = new Set<string>(), signal } = options;
  const stale = (await refs(store, kind)).filter(({ ref }) => !keep.has(ref)).slice(Math.max(0, CHECKPOINT_LIMITS[kind] - keep.size));
  for (const { ref } of stale) await git(store, ['update-ref', '-d', ref], { signal });
  let collect = stale.length > 0;
  for (let round = 0; options.budget && round < 4 && await storeBytes(store) > budgetBytes(); round++) {
    const turns = await refs(store, 'turn');
    const oldest = turns.slice(Math.max(1, Math.ceil(turns.length / 2)));
    for (const { ref } of oldest) await git(store, ['update-ref', '-d', ref], { signal });
    await git(store, ['gc', '--quiet', '--prune=now'], { signal });
    collect = false;
    if (oldest.length === 0) break;
  }
  if (collect) await git(store, ['gc', '--quiet', '--prune=now'], { signal }).catch(() => undefined);
}

/** Brings the store's index and objects up to date while the session is
 * idle, so the snapshot at the next turn start only has to look at what
 * changed. Publishes nothing. Caller holds the worktree lock. */
export async function warmCheckpointStore(store: CheckpointStore, signal?: AbortSignal): Promise<void> {
  await snapshot(store, signal);
}

/** Records the worktree's state before user turn `turn`. Any checkpoint
 * for this turn number or a later one is removed first, so a turn whose
 * snapshot fails or is aborted has none. Caller holds the worktree lock. */
export async function recordTurnCheckpoint(store: CheckpointStore, turn: number, signal?: AbortSignal, published?: () => void): Promise<void> {
  if (existsSync(join(store.dir, 'HEAD'))) {
    for (const { ref, n } of await refs(store, 'turn')) if (n >= turn) await git(store, ['update-ref', '-d', ref]);
  }
  const { tree, ...manifest } = await snapshot(store, signal);
  const id = await commit(store, tree, manifest, `gah chat checkpoint: before turn ${turn}`, signal);
  signal?.throwIfAborted();
  await git(store, ['update-ref', refName('turn', turn), id]);
  published?.();
  // Housekeeping only: the checkpoint already exists, so a failure or an
  // abort here does not take it away.
  await retain(store, 'turn', { budget: true, signal }).catch(() => undefined);
}

/** The checkpoint ref recorded before `turn`, or null when none exists. */
export async function turnCheckpoint(store: CheckpointStore, turn: number): Promise<string | null> {
  if (!existsSync(join(store.dir, 'HEAD'))) return null;
  const ref = refName('turn', turn);
  return git(store, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).then(() => ref, () => null);
}

interface RestorePlan {
  targetTree: string;
  targetBlobs: Map<string, { kind: string; oid: string }>;
  current: Snapshot;
  /** Target file modes; applied to every path the plan changes. */
  targetModes: Map<string, number>;
  changes: ChatRewindFileChange[];
  notCovered: string[];
  /** Paths in the way that will be saved first (ignored or not). */
  inTheWay: string[];
  blocked: string[];
  stateToken: string;
}

/** Paths a restore would overwrite or remove that the current snapshot does
 * not hold: an existing path where the target adds one, and a file or
 * symlink where the target needs a directory. */
async function pathsInTheWay(store: CheckpointStore, created: string[]): Promise<{ inTheWay: string[]; blocked: string[] }> {
  const inTheWay = new Set<string>();
  const blocked = new Set<string>();
  for (const path of created) {
    const parts = path.split('/');
    for (let depth = 1; depth <= parts.length; depth++) {
      const prefix = parts.slice(0, depth).join('/');
      const found = stat(store, prefix);
      if (!found) break;
      if (depth < parts.length && found.isDirectory()) continue;
      inTheWay.add(prefix);
      break;
    }
  }
  for (const path of inTheWay) {
    const files = stat(store, path)!.isDirectory() ? nul(await git(store, ['ls-files', '-z', '-o', '--', literal(path)])) : [path];
    for (const file of files) {
      const found = file.endsWith('/') ? null : stat(store, file);
      if (file.endsWith('/') || (found?.isFile() && found.size > CHECKPOINT_MAX_FILE_BYTES)) blocked.add(path);
    }
  }
  return { inTheWay: [...inTheWay].filter((path) => !blocked.has(path)).sort(), blocked: [...blocked].sort() };
}

/** Everything a stale check must notice: the tree, modes, exclusions, and
 * each path in the way with its size, mode and change time. */
function fingerprint(store: CheckpointStore, targetTree: string, current: Snapshot, inTheWay: string[], blocked: string[]): string {
  const obstructions = [...inTheWay, ...blocked].map((path) => {
    const found = stat(store, path);
    return [path, found?.size ?? null, found?.mtimeMs ?? null, found?.mode ?? null];
  });
  return createHash('sha256').update(JSON.stringify([targetTree, current.tree, current.modes, current.notCovered, obstructions])).digest('hex');
}

async function plan(store: CheckpointStore, targetRef: string): Promise<RestorePlan> {
  await ensureStore(store);
  await assertComplete(store, targetRef);
  const current = await snapshot(store);
  const targetTree = (await git(store, ['rev-parse', `${targetRef}^{tree}`])).trim();
  const target = await readManifest(store, targetRef);
  const targetBlobs = await treeBlobs(store, targetTree);
  const targetModes = fileModes(targetBlobs, target);
  const entries = nul(await git(store, ['diff', '-z', '--no-renames', '--name-status', current.tree, targetTree]));
  const changes: ChatRewindFileChange[] = [];
  for (let index = 0; index + 1 < entries.length; index += 2) {
    const status = entries[index][0];
    changes.push({ action: status === 'A' ? 'create' : status === 'D' ? 'delete' : 'replace', path: entries[index + 1] });
  }
  const changed = new Set(changes.map((change) => change.path));
  for (const [path, mode] of targetModes) {
    const found = stat(store, path);
    if (!changed.has(path) && found?.isFile() && (found.mode & 0o7777) !== mode) changes.push({ action: 'replace', path });
  }
  changes.sort((a, b) => a.path.localeCompare(b.path));
  const { inTheWay, blocked } = await pathsInTheWay(store, changes.filter((change) => change.action === 'create').map((change) => change.path));
  return {
    targetTree, targetBlobs, current, targetModes, changes, inTheWay, blocked,
    notCovered: [...new Set([...current.notCovered, ...target.notCovered])].sort(),
    stateToken: fingerprint(store, targetTree, current, inTheWay, blocked)
  };
}

/** What restoring `targetRef` would do. Writes only to the private store.
 * Caller holds the worktree lock. */
export async function previewRestore(store: CheckpointStore, targetRef: string): Promise<Pick<RestorePlan, 'changes' | 'notCovered' | 'inTheWay' | 'blocked' | 'stateToken'>> {
  const { changes, notCovered, inTheWay, blocked, stateToken } = await plan(store, targetRef);
  return { changes, notCovered, inTheWay, blocked, stateToken };
}

function setModes(store: CheckpointStore, paths: Iterable<string>, modes: Map<string, number>): void {
  for (const path of paths) {
    const mode = modes.get(path);
    if (mode === undefined || !insideWorktree(store, path) || !stat(store, path)?.isFile()) continue;
    chmodSync(join(store.worktree, path), mode);
  }
}

export interface PreparedRestore {
  /** Ref holding the files as they are now; restoring it undoes the restore. */
  safetyRef: string;
  apply(): Promise<void>;
}

/** Saves the worktree as a `rewind` checkpoint, including any path in the
 * way of the restore, ignored or not; an identical existing one is reused.
 * Nothing in the worktree changes until `apply`, so the caller can record
 * the safety ref durably in between. Refuses when the worktree no longer
 * matches `expectedState`, when a path in the way cannot be saved, or when
 * either checkpoint lacks an object. The count cap never drops the target,
 * the safety ref or a ref in `keep`, and no budget pass runs here. Caller
 * holds the worktree lock throughout. */
export async function prepareRestore(store: CheckpointStore, targetRef: string, expectedState?: string | null, keep: string[] = []): Promise<PreparedRestore> {
  const restore = await plan(store, targetRef);
  if (expectedState && restore.stateToken !== expectedState) throw new CheckpointStaleError('The files changed after the preview.');
  if (restore.blocked.length > 0) throw new CheckpointBlockedError(restore.blocked);
  let safetyTree = restore.current.tree;
  if (restore.inTheWay.length > 0) {
    await git(store, ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: restore.inTheWay.map(literal).join('\0') });
    safetyTree = (await git(store, ['write-tree'])).trim();
  }
  const safety: Manifest = { modes: await unusualModes(store), notCovered: restore.current.notCovered };
  let safetyRef: string | null = null;
  for (const { ref } of await refs(store, 'rewind')) {
    const sameTree = (await git(store, ['rev-parse', `${ref}^{tree}`])).trim() === safetyTree;
    if (sameTree && JSON.stringify(await readManifest(store, ref)) === JSON.stringify(safety)) { safetyRef = ref; break; }
  }
  const createdRef = safetyRef === null;
  if (safetyRef === null) {
    safetyRef = refName('rewind', Date.now());
    await git(store, ['update-ref', safetyRef, await commit(store, safetyTree, safety, 'gah chat checkpoint: before rewind')]);
  }
  await assertComplete(store, safetyRef);
  await retain(store, 'rewind', { keep: new Set([...keep, safetyRef, targetRef]) });
  const safetyBlobs = await treeBlobs(store, safetyTree);
  const safetyModes = fileModes(safetyBlobs, safety);
  const algorithm = (await git(store, ['rev-parse', '--show-object-format'])).trim() === 'sha256' ? 'sha256' : 'sha1';
  const touched = restore.changes.map((change) => change.path);
  const ref = safetyRef;
  return {
    safetyRef: ref,
    async apply() {
      try {
        // The index holds the safety tree and matches the worktree, so a
        // two-tree switch touches only the paths that differ. Git refuses,
        // changing nothing, if one of them changed since the snapshot.
        await git(store, ['read-tree', '-m', '-u', safetyTree, restore.targetTree]);
        setModes(store, touched, restore.targetModes);
      } catch (error) {
        const failure = new CheckpointRestoreError(false, ref, error);
        try {
          // Undo only what the restore wrote: a path whose bytes are exactly
          // the target's. A path still as saved was not touched; anything
          // else changed meanwhile and is left as it is.
          const created: string[] = [];
          const rewritten: string[] = [];
          for (const path of touched) {
            const disk = diskBlob(store, path, algorithm);
            const saved = safetyBlobs.get(path)?.oid ?? null;
            const target = restore.targetBlobs.get(path)?.oid ?? null;
            if (disk === saved) continue;
            if (disk === target) (saved === null ? created : rewritten).push(path);
            else failure.leftAsIs.push(path);
          }
          // Remove created paths before any original symlink comes back,
          // without following links and never through a symlinked parent.
          for (const path of created) {
            if (insideWorktree(store, path) && !stat(store, path)?.isDirectory()) unlinkSync(join(store.worktree, path));
          }
          await git(store, ['read-tree', safetyTree]);
          if (rewritten.length > 0) await git(store, ['checkout-index', '-f', '-z', '--stdin'], { input: rewritten.join('\0') });
          // Modes the restore set on paths whose content it left alone.
          const modeOnly = touched.filter((path) => !rewritten.includes(path) && !failure.leftAsIs.includes(path)
            && (stat(store, path)?.mode ?? 0) % 0o10000 === restore.targetModes.get(path));
          setModes(store, [...rewritten, ...modeOnly], safetyModes);
          failure.rolledBack = true;
          if (createdRef) await git(store, ['update-ref', '-d', ref]).catch(() => undefined);
        } catch { /* the safety ref still holds everything */ }
        throw failure;
      }
    }
  };
}
