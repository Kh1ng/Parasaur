/**
 * Git data caching module. Bounds CLI calls for git/gh/glab operations
 * with an in-memory TTL cache so that UI surfaces render instantly on
 * repeat and never hammer the provider.
 */
import { execFile, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { GitReviewState } from '@git-agent-harness/contracts';
import { AsyncTtlCache } from './asyncTtlCache.js';

const DEFAULT_GIT_CACHE_TTL_MS = 15_000; // 15 seconds TTL for git data
// Bounds on every git/gh/glab subprocess: a hung or chatty provider call
// must not block a request indefinitely or buffer unbounded output.
const SUBPROCESS_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
// Bounds for the /api/git/diff patch: one request deadline, a cap on
// untracked files, a per-file size cap (checked with lstat before spawning),
// and a total patch cap kept under the worker transport's 2 MB JSON limit.
const DIFF_DEADLINE_MS = 15_000;
const MAX_DIFF_UNTRACKED_FILES = 200;
const MAX_DIFF_FILE_BYTES = 512 * 1024;
const MAX_DIFF_PATCH_BYTES = 1_500_000;
// The serialized JSON reply (patch escaping can double backslash runs) must
// stay under the worker transport's 2 MB cap with headroom, so budget by
// UTF-8 bytes of the JSON encoding, not patch characters.
const MAX_DIFF_REPLY_BYTES = 1_900_000;
// End-to-end deadline for one diff request, applied from the route.
export const DIFF_ROUTE_DEADLINE_MS = 20_000;

function envelopeBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8');
}

// A read-only diff must never take index.lock in the agent's worktree
// (a concurrent `git add`/`commit` would otherwise fail).
const GIT_READ_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };

interface GitStatusResult {
  branch: string;
  changes: { status: string; path: string }[];
  cwd: string;
}

interface GitBranchesResult {
  branches: string[];
  current: string;
}

interface GitLogResult {
  commits: { hash: string; short: string; subject: string; author: string; ago: string }[];
}

export interface GitWorktree {
  path: string;
  /** Null for a detached HEAD. */
  branch: string | null;
  head: string;
  /** The profile's own checkout, as opposed to a linked job or chat worktree. */
  main: boolean;
  /** Null when the directory is gone or git could not read it. */
  changedFiles: number | null;
}

interface GitWorktreesResult {
  worktrees: GitWorktree[];
}

interface GitCommitResult {
  hash: string;
}

export type GitWorktreeReview = Omit<GitReviewState,
  'ownerNodeId' | 'ownerNodeName' | 'provider' | 'providerLabel' | 'existing'>;

function gitInDir(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: SUBPROCESS_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, env: GIT_READ_ENV });
  return { ok: result.status === 0, out: result.stdout ?? '', err: result.stderr ?? '' };
}

/** Async git call for diff-sized output. A process that hits its time or
 * buffer limit is reported as failed and its partial output is dropped,
 * never appended. `okExitCodes` covers `git diff --no-index`, which exits 1
 * when the compared files differ. */
async function gitAsync(cwd: string, args: string[], deadlineMs: number, okExitCodes: readonly number[] = [0]): Promise<{ ok: boolean; out: string; failed: boolean }> {
  const remaining = Math.max(1, deadlineMs - Date.now());
  try {
    const options = {
      cwd,
      encoding: 'utf8' as const,
      timeout: Math.min(SUBPROCESS_TIMEOUT_MS, remaining),
      maxBuffer: MAX_DIFF_PATCH_BYTES,
      env: GIT_READ_ENV,
      // Own process group so a timeout kills git's whole tree, not just the
      // direct child.
      detached: true
    };
    const { stdout } = await execFileAsync('git', args, options as unknown as import('node:child_process').ExecFileOptionsWithStringEncoding);
    return { ok: true, out: stdout ?? '', failed: false };
  } catch (error) {
    const exitCode = (error as { code?: unknown }).code;
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof exitCode === 'number' && okExitCodes.includes(exitCode) && typeof stdout === 'string') {
      return { ok: true, out: stdout, failed: false };
    }
    const pid = (error as { pid?: unknown }).pid;
    if (typeof pid === 'number' && pid > 0) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ }
    }
    return { ok: false, out: '', failed: true };
  }
}

/** Diff args shared by the helper and viewer paths: no external diff or
 * text converters, raw (unquoted) non-ASCII paths. */
function trackedDiffArgs(whitespace: string[], ref: string, files: string[]): string[] {
  return ['-c', 'core.quotePath=false', '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', ...whitespace, ref, '--', ...files];
}

function untrackedDiffArgs(whitespace: string[], path: string): string[] {
  return ['-c', 'core.quotePath=false', '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', ...whitespace, '--no-index', '--', '/dev/null', path];
}

function branchDiffArgs(whitespace: string[], ref: string): string[] {
  return ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', ...whitespace, `${ref}...HEAD`];
}

function gitOutput(cwd: string, args: string[]): string {
  const result = gitInDir(cwd, args);
  if (!result.ok) throw new Error(result.err || result.out || `git ${args[0]} failed`);
  return result.out;
}

function nulList(value: string): string[] {
  return value.split('\0').filter(Boolean);
}

function changedFiles(cwd: string) {
  const staged = new Set(nulList(gitOutput(cwd, ['diff', '--cached', '--name-only', '-z', '--no-renames'])));
  const unstaged = new Set(nulList(gitOutput(cwd, ['diff', '--name-only', '-z', '--no-renames'])));
  const untracked = new Set(nulList(gitOutput(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])));
  const paths = [...new Set([...staged, ...unstaged, ...untracked])].sort();
  return {
    paths,
    staged,
    unstaged,
    untracked,
    files: paths.map(path => ({ path, staged: staged.has(path), unstaged: unstaged.has(path), untracked: untracked.has(path) }))
  };
}

/** Async variant of changedFiles for the diff path: the whole prelude of a
 * diff request is async so a slow git never blocks the event loop. */
async function changedFilesAsync(cwd: string, deadline: number) {
  const [stagedR, unstagedR, untrackedR] = await Promise.all([
    gitAsync(cwd, ['diff', '--cached', '--name-only', '-z', '--no-renames'], deadline),
    gitAsync(cwd, ['diff', '--name-only', '-z', '--no-renames'], deadline),
    gitAsync(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], deadline)
  ]);
  if (stagedR.failed || unstagedR.failed || untrackedR.failed) throw new Error('git change listing failed or timed out');
  const staged = new Set(nulList(stagedR.out));
  const unstaged = new Set(nulList(unstagedR.out));
  const untracked = new Set(nulList(untrackedR.out));
  const paths = [...new Set([...staged, ...unstaged, ...untracked])].sort();
  return {
    paths,
    staged,
    unstaged,
    untracked,
    files: paths.map(path => ({ path, staged: staged.has(path), unstaged: unstaged.has(path), untracked: untracked.has(path) }))
  };
}

function selectedChanges(cwd: string, files: string[]) {
  const selected = [...new Set(files)];
  if (selected.length === 0 || selected.some(path => !path || /[\0\r\n]/.test(path))) throw new Error('Select at least one valid changed file');
  const changes = changedFiles(cwd);
  if (selected.some(path => !changes.paths.includes(path))) throw new Error('Selected files must be current worktree changes');
  return { selected, changes };
}

/** The repo's sensitive-path rule, shared by helper input and diff reads:
 * credential and key material is never included in a patch. */
export function helperSafePath(path: string): boolean {
  const name = path.split('/').at(-1) ?? path;
  const ordinarySource = /\.(?:[cm]?[jt]sx?|css|s[ac]ss|less|html?|mdx?|vue|svelte)$/i.test(name);
  return !/^\.env(?:\.|$)/i.test(name)
    && (ordinarySource || !/^(?:auth|credentials?|secrets?|tokens?)(?:[._-]|$)/i.test(name))
    && !/\.(?:key|pem|p12|pfx)$/i.test(name)
    && !/^(?:\.npmrc|\.pypirc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519))$/i.test(name);
}

/** Exact working diff for a reviewed file selection. Unrelated dirty files
 * never enter helper-model input. */
export function getSelectedChangesForHelper(cwd: string, files: string[]) {
  const { selected, changes } = selectedChanges(cwd, files);
  const safe = selected.filter(helperSafePath);
  const skippedFiles = selected.filter(path => !helperSafePath(path)).slice(0, 100).map(path => path.slice(0, 300));
  const tracked = safe.filter(path => !changes.untracked.has(path));
  const chunks = tracked.length > 0 ? [gitOutput(cwd, trackedDiffArgs([], 'HEAD', tracked))] : [];
  for (const path of safe.filter(candidate => changes.untracked.has(candidate))) {
    const diff = gitInDir(cwd, untrackedDiffArgs([], path));
    if (diff.ok || diff.out) chunks.push(diff.out);
  }
  return {
    files: changes.files.filter(file => safe.includes(file.path)),
    patch: chunks.join('\n'),
    skippedFiles
  };
}

export function getSelectedChangesPatch(cwd: string, files: string[]): string {
  return getSelectedChangesForHelper(cwd, files).patch;
}

export interface DiffOptions {
  /** Pass -w to git: whitespace-only changes are omitted from the patch. */
  whitespace?: boolean;
  /** Absolute ms deadline for the whole diff request, set by the route. */
  deadline?: number;
}

/** Client errors in diff preparation (invalid/unavailable base, detached HEAD
 * in base mode): these are 4xx, never 502. Base names may contain any
 * character (including apostrophes), so errors are typed, not string-matched. */
export class GitDiffClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitDiffClientError';
  }
}

export interface WorktreeDiffResult {
  /** Null on a detached HEAD. */
  branch: string | null;
  patch: string;
  /** True when the file/byte/time budget cut the patch short. */
  truncated: boolean;
  /** Changed files omitted by the sensitive-path rule; content never read. */
  hiddenFiles: string[];
}

export interface BranchDiffResult {
  branch: string;
  base: string;
  patch: string;
  truncated: boolean;
  hiddenFiles: string[];
}

/** An untracked path is read only when it is a regular file (a symlink is
 * followed and must land on one); a symlink to a directory would make
 * `git diff --no-index` read from outside the worktree. */
function untrackedFileSize(cwd: string, path: string): number | null {
  try {
    const full = join(cwd, path);
    const stats = lstatSync(full);
    const target = stats.isSymbolicLink() ? statSync(full) : stats;
    if (!target.isFile()) return null;
    return target.size;
  } catch {
    return null;
  }
}

function hiddenNames(paths: string[]): string[] {
  return paths.filter((path) => !helperSafePath(path)).slice(0, 100).map((path) => path.slice(0, 300));
}

/** Full uncommitted diff of a checkout: tracked changes against HEAD plus
 * untracked files as new-file diffs. Fully async with one request deadline
 * and budgeted output so one request can never stall the event loop;
 * read-only, never stages anything. Chunks are joined without a separator
 * (each chunk already ends in a newline) so the browser parser sees no
 * phantom blank line between files. */
export async function getWorktreeDiff(cwd: string, opts: DiffOptions = {}): Promise<WorktreeDiffResult> {
  const deadline = opts.deadline ?? Date.now() + DIFF_DEADLINE_MS;
  const ws = opts.whitespace ? ['-w'] : [];
  const branchResult = await gitAsync(cwd, ['branch', '--show-current'], deadline);
  const branch = branchResult.failed ? null : branchResult.out.trim() || null;
  const changes = await changedFilesAsync(cwd, deadline);
  const hidden = hiddenNames(changes.paths);
  const readable = changes.paths.filter((path) => helperSafePath(path));
  const tracked = readable.filter((path) => !changes.untracked.has(path));
  const untracked = readable.filter((path) => changes.untracked.has(path));

  let truncated = false;
  let replyBytes = 0;
  const chunks: string[] = [];
  // Budget by UTF-8 bytes of the serialized JSON chunk, not characters:
  // escaping can roughly double backslash-heavy content.
  const addChunk = (out: string): boolean => {
    if (!out) return true;
    const cost = envelopeBytes(out);
    if (replyBytes + cost > MAX_DIFF_REPLY_BYTES) {
      truncated = true;
      return false;
    }
    replyBytes += cost;
    chunks.push(out);
    return true;
  };

  if (tracked.length > 0) {
    const result = await gitAsync(cwd, trackedDiffArgs(ws, 'HEAD', tracked), deadline);
    if (result.failed) truncated = true;
    else if (!addChunk(result.out)) truncated = true;
  }
  let untrackedSeen = 0;
  for (const path of untracked) {
    if (untrackedSeen >= MAX_DIFF_UNTRACKED_FILES || Date.now() > deadline) {
      truncated = true;
      break;
    }
    const size = untrackedFileSize(cwd, path);
    if (size === null || size > MAX_DIFF_FILE_BYTES) {
      // Not a regular file (or unreadable/oversized): skipped, never read.
      truncated = true;
      continue;
    }
    const result = await gitAsync(cwd, untrackedDiffArgs(ws, path), deadline, [0, 1]);
    if (result.failed) {
      truncated = true;
      continue;
    }
    untrackedSeen += 1;
    if (!addChunk(result.out)) break;
  }
  return { branch, patch: chunks.join(''), truncated, hiddenFiles: hidden };
}

/** Async reviewBase for the diff path. */
async function reviewBaseAsync(cwd: string, requested: string | undefined, deadline: number): Promise<{ base: string; ref: string }> {
  let base = requested?.trim().replace(/^origin\//, '') ?? '';
  if (base) {
    const check = await gitAsync(cwd, ['check-ref-format', '--branch', base], deadline);
    if (!check.ok) throw new GitDiffClientError('Invalid base branch');
  } else {
    const symbolic = await gitAsync(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], deadline);
    base = symbolic.ok ? symbolic.out.trim().replace(/^origin\//, '') : '';
    if (!base) {
      const main = await gitAsync(cwd, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'], deadline);
      const master = await gitAsync(cwd, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/master'], deadline);
      const current = await gitAsync(cwd, ['branch', '--show-current'], deadline);
      base = main.ok ? 'main' : master.ok ? 'master' : current.out.trim();
    }
  }
  const remote = `refs/remotes/origin/${base}`;
  const remoteCheck = await gitAsync(cwd, ['rev-parse', '--verify', '--quiet', remote], deadline);
  const ref = remoteCheck.ok ? remote : base;
  const refCheck = await gitAsync(cwd, ['rev-parse', '--verify', '--quiet', ref], deadline);
  if (!refCheck.ok) throw new GitDiffClientError(`Base branch '${base}' is unavailable locally`);
  return { base, ref };
}

/** Committed branch diff against the review base. The sensitive-path filter
 * applies to the committed comparison too: changed paths are enumerated
 * first (with --no-renames a rename lists both endpoints, so both are
 * filtered) and only permitted files enter the patch. Async and budgeted;
 * never fetches, stages, or pushes. */
export async function getBranchDiff(cwd: string, requestedBase?: string, opts: DiffOptions = {}): Promise<BranchDiffResult> {
  const deadline = opts.deadline ?? Date.now() + DIFF_DEADLINE_MS;
  const branchResult = await gitAsync(cwd, ['branch', '--show-current'], deadline);
  const branch = branchResult.out.trim();
  if (!branch) throw new GitDiffClientError('A named branch is required');
  const { base, ref } = await reviewBaseAsync(cwd, requestedBase, deadline);
  const ws = opts.whitespace ? ['-w'] : [];
  const changedResult = await gitAsync(cwd, ['diff', '--name-only', '-z', '--no-renames', `${ref}...HEAD`], deadline);
  if (changedResult.failed) return { branch, base, patch: '', truncated: true, hiddenFiles: [] };
  const changed = nulList(changedResult.out);
  const hiddenFiles = hiddenNames(changed);
  const safe = changed.filter((path) => helperSafePath(path));
  if (safe.length === 0) return { branch, base, patch: '', truncated: false, hiddenFiles };
  const result = await gitAsync(cwd, trackedDiffArgs(ws, `${ref}...HEAD`, safe), deadline);
  if (result.failed) return { branch, base, patch: '', truncated: true, hiddenFiles };
  const truncated = envelopeBytes(result.out) > MAX_DIFF_REPLY_BYTES;
  return { branch, base, patch: truncated ? '' : result.out, truncated, hiddenFiles };
}

/** Committed diff for helper input, excluding credential and environment files. */
export function getReviewChangesForHelper(cwd: string, requestedBase?: string) {
  const { ref } = reviewBase(cwd, requestedBase);
  const changed = nulList(gitOutput(cwd, ['diff', '--name-only', '-z', '--no-renames', `${ref}...HEAD`]));
  const files = changed.filter(helperSafePath);
  return {
    patch: files.length === 0 ? '' : gitOutput(cwd, trackedDiffArgs([], `${ref}...HEAD`, files)),
    skippedFiles: changed.filter(path => !helperSafePath(path)).slice(0, 100).map(path => path.slice(0, 300))
  };
}

export function getReviewHelperPatch(cwd: string, requestedBase?: string): string {
  return getReviewChangesForHelper(cwd, requestedBase).patch;
}

function reviewBase(cwd: string, requested?: string): { base: string; ref: string } {
  let base = requested?.trim().replace(/^origin\//, '') ?? '';
  if (base) {
    if (!gitInDir(cwd, ['check-ref-format', '--branch', base]).ok) throw new GitDiffClientError('Invalid base branch');
  } else {
    const symbolic = gitInDir(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
    base = symbolic.ok ? symbolic.out.trim().replace(/^origin\//, '') : '';
    if (!base) {
      base = gitInDir(cwd, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']).ok ? 'main'
        : gitInDir(cwd, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/master']).ok ? 'master'
          : gitOutput(cwd, ['branch', '--show-current']).trim();
    }
  }
  const remote = `refs/remotes/origin/${base}`;
  const ref = gitInDir(cwd, ['rev-parse', '--verify', '--quiet', remote]).ok ? remote : base;
  if (!gitInDir(cwd, ['rev-parse', '--verify', '--quiet', ref]).ok) throw new GitDiffClientError(`Base branch '${base}' is unavailable locally`);
  return { base, ref };
}

/** Returns the committed and uncommitted state that a user must review before
 * committing or publishing. This function never fetches, stages, or pushes. */
export async function getGitReviewState(cwd: string, requestedBase?: string, opts: DiffOptions = {}): Promise<GitWorktreeReview> {
  const branch = gitOutput(cwd, ['branch', '--show-current']).trim();
  if (!branch) throw new Error('A named branch is required');
  const { base, ref } = reviewBase(cwd, requestedBase);
  const upstreamResult = gitInDir(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const upstream = upstreamResult.ok ? upstreamResult.out.trim() : null;
  let ahead = 0;
  let behind = 0;
  if (upstream) {
    const counts = gitOutput(cwd, ['rev-list', '--left-right', '--count', `${upstream}...HEAD`]).trim().split(/\s+/).map(Number);
    behind = counts[0] || 0;
    ahead = counts[1] || 0;
  }
  const records = gitOutput(cwd, ['log', `${ref}..HEAD`, '--format=%H%x1f%h%x1f%s%x1e'])
    .split('\x1e').map(record => record.trim()).filter(Boolean);
  const commits = records.map(record => {
    const [hash, short, ...subject] = record.split('\x1f');
    return { hash, short, subject: subject.join('\x1f') };
  });
  const changes = changedFiles(cwd);
  return {
    branch,
    base,
    upstream,
    ahead,
    behind,
    files: changes.files,
    commits,
    changedFiles: nulList(gitOutput(cwd, ['diff', '--name-only', '-z', '--no-renames', `${ref}...HEAD`])).sort(),
    patch: gitOutput(cwd, branchDiffArgs(opts.whitespace ? ['-w'] : [], ref))
  };
}

/** Runs a provider mutation with the same timeout/output bounds as git. */
export function cliInDir(bin: string, args: string[], cwd: string): { ok: boolean; out: string } {
  const result = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: SUBPROCESS_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES });
  return { ok: result.status === 0, out: result.stdout ?? '' };
}

// Singleton caches for each operation type
const gitStatusCache = new AsyncTtlCache<string, GitStatusResult>(DEFAULT_GIT_CACHE_TTL_MS);
const gitBranchesCache = new AsyncTtlCache<string, GitBranchesResult>(DEFAULT_GIT_CACHE_TTL_MS);
const gitLogCache = new AsyncTtlCache<string, GitLogResult>(DEFAULT_GIT_CACHE_TTL_MS);
const gitWorktreesCache = new AsyncTtlCache<string, GitWorktreesResult>(DEFAULT_GIT_CACHE_TTL_MS);

function statusCacheKey(profile: string, sessionId?: string): string {
  return sessionId ? `${profile}:${sessionId}` : profile;
}

/**
 * Cached git status: branch + changes for a profile's checkout, or for a
 * chat session's own worktree when sessionId is given.
 * Key: profile, or profile:sessionId
 */
export async function getGitStatusCached(profile: string, cwd: string, sessionId?: string): Promise<GitStatusResult> {
  return gitStatusCache.get(statusCacheKey(profile, sessionId), async () => {
    const { ok, out, err } = gitInDir(cwd, ['status', '--porcelain', '-b']);
    if (!ok) throw new Error(err);
    const lines = out.split('\n').filter(Boolean);
    const branchLine = lines[0]?.replace(/^## /, '') ?? '';
    // The `-b` header is `branch...origin/branch [ahead N, behind M]` (or
    // just `branch` with no upstream) -- strip the tracking/ahead-behind
    // suffix down to the branch name alone.
    const branch = branchLine.split('...')[0].split(' ')[0];
    const changes = lines.slice(1).map((l) => ({ status: l.slice(0, 2).trim(), path: l.slice(3) }));
    return { branch, changes, cwd };
  });
}

/**
 * Cached git branches: all branches + current for a profile's checkout.
 * Key: profile
 */
export async function getGitBranchesCached(profile: string, cwd: string): Promise<GitBranchesResult> {
  return gitBranchesCache.get(profile, async () => {
    const { ok, out, err } = gitInDir(cwd, ['branch', '-a', '--format=%(refname:short)']);
    if (!ok) throw new Error(err);
    const branches = out.split('\n').filter(Boolean);
    const current = gitInDir(cwd, ['branch', '--show-current']).out.trim();
    return { branches, current };
  });
}

/** Parses `git worktree list --porcelain`, skipping bare entries. */
export function parseWorktreeList(porcelain: string): Omit<GitWorktree, 'changedFiles' | 'main'>[] {
  return porcelain.split(/\n\s*\n/).flatMap((block) => {
    const fields = new Map(block.split('\n').filter(Boolean).map((line) => {
      const space = line.indexOf(' ');
      return space === -1 ? [line, ''] as const : [line.slice(0, space), line.slice(space + 1)] as const;
    }));
    const path = fields.get('worktree');
    if (!path || fields.has('bare')) return [];
    const ref = fields.get('branch');
    return [{ path, branch: ref ? ref.replace(/^refs\/heads\//, '') : null, head: fields.get('HEAD') ?? '' }];
  });
}

const execFileAsync = promisify(execFile);

function realpathOr(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/**
 * Cached worktrees of a profile's repository: its own checkout plus every
 * linked worktree agents and chats work in, with a changed-file count each.
 * Async so a repo with many worktrees doesn't block the event loop, and
 * `--no-optional-locks` so the status read never takes index.lock out from
 * under an agent committing in that worktree.
 * Key: profile
 */
export async function getGitWorktreesCached(profile: string, cwd: string): Promise<GitWorktreesResult> {
  return gitWorktreesCache.get(profile, async () => {
    const git = (dir: string, args: string[]) =>
      execFileAsync('git', ['--no-optional-locks', ...args], { cwd: dir, encoding: 'utf8', timeout: SUBPROCESS_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES });
    const { stdout } = await git(cwd, ['worktree', 'list', '--porcelain']);
    const own = realpathOr(cwd);
    const worktrees = await Promise.all(parseWorktreeList(stdout).map(async (worktree) => {
      const changedFiles = await git(worktree.path, ['status', '--porcelain'])
        .then(({ stdout: out }) => out.split('\n').filter(Boolean).length, () => null);
      return { ...worktree, main: realpathOr(worktree.path) === own, changedFiles };
    }));
    return { worktrees };
  });
}

/**
 * Cached git log: commits for a profile's checkout.
 * Key: profile:limit
 */
export async function getGitLogCached(profile: string, cwd: string, limit: number): Promise<GitLogResult> {
  const key = `${profile}:${limit}`;
  return gitLogCache.get(key, async () => {
    const safeLimit = Math.min(50, Math.max(1, limit));
    const { ok, out, err } = gitInDir(cwd, ['log', `--max-count=${safeLimit}`, '--pretty=format:%H|%h|%s|%an|%ar']);
    if (!ok) throw new Error(err);
    const commits = out.split('\n').filter(Boolean).map((l) => {
      const [hash, short, subject, author, ago] = l.split('|');
      return { hash, short, subject, author, ago };
    });
    return { commits };
  });
}

/**
 * Commits all changes or only the selected files. `git commit --only` keeps
 * unrelated staged files staged, which is the native partial-commit contract.
 * Not cached -- it's a mutation, not an observation --
 * but it drops the status/log cache entries it just invalidated so the next
 * strip refresh doesn't serve a stale pre-commit snapshot for the rest of
 * the TTL window.
 */
export async function commitGitChanges(
  profile: string,
  cwd: string,
  message: string,
  sessionId?: string,
  files?: string[]
): Promise<GitCommitResult> {
  let commit;
  if (files === undefined) {
    const add = gitInDir(cwd, ['add', '-A']);
    if (!add.ok) throw new Error(add.err || 'git add failed');
    commit = gitInDir(cwd, ['commit', '-m', message]);
  } else {
    const { selected, changes } = selectedChanges(cwd, files);
    const untracked = selected.filter(path => changes.untracked.has(path));
    if (untracked.length > 0) {
      const intent = gitInDir(cwd, ['--literal-pathspecs', 'add', '--intent-to-add', '--', ...untracked]);
      if (!intent.ok) throw new Error(intent.err || 'git add failed');
    }
    commit = gitInDir(cwd, ['--literal-pathspecs', 'commit', '--only', '-m', message, '--', ...selected]);
  }
  if (!commit.ok) throw new Error(commit.err || commit.out || 'git commit failed');
  gitStatusCache.delete(statusCacheKey(profile, sessionId));
  for (const key of gitLogCache.keys()) {
    if (key === profile || key.startsWith(`${profile}:`)) gitLogCache.delete(key);
  }
  gitWorktreesCache.delete(profile);
  const rev = gitInDir(cwd, ['rev-parse', 'HEAD']);
  return { hash: rev.ok ? rev.out.trim() : '' };
}
