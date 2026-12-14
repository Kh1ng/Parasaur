/**
 * Git data caching module. Bounds CLI calls for git/gh/glab operations
 * with an in-memory TTL cache so that UI surfaces render instantly on
 * repeat and never hammer the provider.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ChatPrCheckItem, ChatPrChecksSummary, GitReviewState } from '@git-agent-harness/contracts';
import { AsyncTtlCache } from './asyncTtlCache.js';

const DEFAULT_GIT_CACHE_TTL_MS = 15_000; // 15 seconds TTL for git data
// Bounds on every git/gh/glab subprocess: a hung or chatty provider call
// must not block a request indefinitely or buffer unbounded output.
const SUBPROCESS_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
// Bounds for the /api/git/diff patch: one request deadline, a cap on
// untracked files, a per-file size cap (checked with lstat before spawning),
// and a total patch cap.
const DIFF_DEADLINE_MS = 20_000;
const MAX_DIFF_UNTRACKED_FILES = 200;
const MAX_DIFF_FILE_BYTES = 512 * 1024;
const MAX_DIFF_PATCH_BYTES = 2_000_000;

// A read-only diff must never take index.lock in the agent's worktree
// (a concurrent `git add`/`commit` would otherwise fail). Built per call so
// the PATH in effect at call time finds git.
const gitReadEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0' });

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
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: SUBPROCESS_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, env: gitReadEnv() });
  return { ok: result.status === 0, out: result.stdout ?? '', err: result.stderr ?? '' };
}

/** Async git call for diff-sized output, in its own process group. On the
 * deadline or the output cap the whole group is killed (git and anything it
 * started) and the call fails; partial output is never returned.
 * `okExitCodes` covers `git diff --no-index`, which exits 1 when the files
 * differ. */
function gitAsync(cwd: string, args: string[], deadline: number, okExitCodes: readonly number[] = [0], { maxBytes = MAX_DIFF_PATCH_BYTES } = {}): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, env: gitReadEnv(), detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (ok: boolean, kill: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (kill && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      }
      resolve(ok ? { ok, out: Buffer.concat(chunks).toString('utf8') } : { ok, out: '' });
    };
    const timer = setTimeout(() => finish(false, true), Math.max(1, Math.min(SUBPROCESS_TIMEOUT_MS, deadline - Date.now())));
    child.stdout!.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) finish(false, true);
      else chunks.push(chunk);
    });
    child.on('error', () => finish(false, true));
    // 'close' waits for stdout to close, so a descendant still holding it
    // keeps the call open until the deadline kills the group.
    child.on('close', (code) => finish(code !== null && okExitCodes.includes(code), false));
  });
}

/** Diff args shared by the helper and viewer paths: no external diff or
 * text converters, raw (unquoted) non-ASCII paths, fixed a/ b/ prefixes.
 * The viewer compares HEAD with the worktree through `diff-index`: porcelain
 * `git diff` refreshes and rewrites the index even with GIT_OPTIONAL_LOCKS=0. */
const diffArgs = (command: 'diff' | 'diff-index' = 'diff') => ['-c', 'core.quotePath=false', '--literal-pathspecs', command, '-p', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];

function trackedDiffArgs(whitespace: string[], ref: string, files: string[]): string[] {
  return [...diffArgs(), ...whitespace, ref, '--', ...files];
}

function untrackedDiffArgs(whitespace: string[], path: string): string[] {
  return [...diffArgs(), ...whitespace, '--no-index', '--', '/dev/null', path];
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

function selectedChanges(cwd: string, files: string[]) {
  const selected = [...new Set(files)];
  if (selected.length === 0 || selected.some(path => !path || /[\0\r\n]/.test(path))) throw new Error('Select at least one valid changed file');
  const changes = changedFiles(cwd);
  if (selected.some(path => !changes.paths.includes(path))) throw new Error('Selected files must be current worktree changes');
  return { selected, changes };
}

/** The repo's sensitive-path rule, shared by helper input and diff reads:
 * credential and key material is never included in a patch. */
function helperSafePath(path: string): boolean {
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
  /** Absolute ms deadline for the whole diff request. */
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

export interface DiffResult {
  /** Null on a detached HEAD. */
  branch: string | null;
  patch: string;
  /** True when the file/byte/time budget cut the patch short. */
  truncated: boolean;
  /** Changed files withheld by the sensitive-path rule, including copies or moves of protected content. */
  hiddenFiles: string[];
}

/** Check the file itself before opening it or passing it to a diff. */
function regularFileSize(full: string): number | null {
  try {
    const stats = lstatSync(full);
    return stats.isFile() ? stats.size : null;
  } catch {
    return null;
  }
}

/** Hash a literal worktree filename using Git's blob header and raw bytes.
 * A file that changes size, cannot be read or runs past the deadline is skipped. */
async function worktreeBlob(full: string, size: number, algorithm: 'sha1' | 'sha256', deadline: number): Promise<string | null> {
  try {
    const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await file.stat();
      if (!stats.isFile() || stats.size !== size) return null;
      const hash = createHash(algorithm).update(`blob ${size}\0`);
      const buffer = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
      let offset = 0;
      while (offset < size) {
        if (Date.now() >= deadline) return null;
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (bytesRead === 0) return null;
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const after = await file.stat();
      return after.size === size && after.mtimeMs === stats.mtimeMs ? hash.digest('hex') : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

const hiddenNames = (paths: string[]) => paths.slice(0, 100).map((path) => path.slice(0, 300));
// Path listings (ls-tree, ls-files) of a large repository exceed the patch cap.
const LISTING = { maxBytes: 64 * 1024 * 1024 };
const zeroSha = (sha: string) => /^0+$/.test(sha);

/** Decides which changed paths of a diff may show content. A path is
 * withheld when it is protected; when its old or new content is
 * byte-identical to a protected file in the compared trees, the index or the
 * worktree; or when git's copy detection (`-C --find-copies-harder`) pairs
 * it with a protected path. The listing itself runs with rename detection
 * off, so a protected file always appears under its own name. Identical
 * content is certain; similar content relies on git's heuristic, which does
 * not see untracked files. */
async function withholdProtected(cwd: string, deadline: number, command: 'diff' | 'diff-index', range: string, trees: string[], untracked: string[]) {
  const fail = () => { throw new Error('git change listing failed or timed out'); };
  const raw = await gitAsync(cwd, ['-c', 'core.quotePath=false', command, '--raw', '-z', '--no-renames', '--no-abbrev', range], deadline, [0], LISTING);
  if (!raw.ok) fail();
  const entries: { path: string; newMode: string; oldSha: string; newSha: string }[] = [];
  const tokens = nulList(raw.out);
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [, newMode, oldSha, newSha] = tokens[i].split(' ');
    entries.push({ path: tokens[i + 1], newMode, oldSha, newSha });
  }

  // Blobs of every protected file on either side of the diff.
  const protectedBlobs = new Set<string>();
  let algorithm: 'sha1' | 'sha256' = entries[0]?.oldSha.length === 64 ? 'sha256' : 'sha1';
  const listings = [...trees.map((tree) => ['ls-tree', '-r', '-z', '--full-tree', tree]), ...(command === 'diff-index' ? [['ls-files', '-s', '-z']] : [])];
  for (const args of listings) {
    const listed = await gitAsync(cwd, ['-c', 'core.quotePath=false', ...args], deadline, [0], LISTING);
    if (!listed.ok) fail();
    for (const line of nulList(listed.out)) {
      const tab = line.indexOf('\t');
      if (!helperSafePath(line.slice(tab + 1))) {
        const sha = line.slice(0, tab).split(' ')[args[0] === 'ls-tree' ? 2 : 1];
        protectedBlobs.add(sha);
        if (sha.length === 64) algorithm = 'sha256';
      }
    }
  }
  const withheld = new Set<string>();
  const skipped = new Set<string>();
  const paired = await gitAsync(cwd, ['-c', 'core.quotePath=false', command, '--name-status', '-z', '-C', '--find-copies-harder', range], deadline, [0], LISTING);
  if (!paired.ok) fail();
  const pairTokens = nulList(paired.out);
  for (let i = 0; i < pairTokens.length;) {
    const paths = pairTokens.slice(i + 1, i + (/^[RC]/.test(pairTokens[i]) ? 3 : 2));
    i += paths.length + 1;
    if (!paths.every(helperSafePath)) paths.forEach((path) => withheld.add(path));
  }

  if (command === 'diff-index') {
    const trackedFiles = entries.filter((entry) => entry.newMode.startsWith('100')).map((entry) => entry.path);
    const untrackedPaths = new Set(untracked);
    const paths = [...trackedFiles, ...untracked];
    const uncheckedProtectedSizes = new Set<number>();
    let unknownProtectedSize = false;
    let untrackedReads = 0;
    // Collect protected blobs first so ordinary files can be checked as they are read.
    for (const path of [...paths.filter((path) => !helperSafePath(path)), ...paths.filter(helperSafePath)]) {
      const safe = helperSafePath(path);
      if (safe && withheld.has(path)) continue;
      const isUntracked = untrackedPaths.has(path);
      const withinBudget = Date.now() < deadline && (!isUntracked || untrackedReads < MAX_DIFF_UNTRACKED_FILES);
      if (safe && (!withinBudget || unknownProtectedSize)) {
        skipped.add(path);
        continue;
      }
      const full = join(cwd, path);
      const size = regularFileSize(full);
      if (size === null) {
        if (safe) skipped.add(path);
        else if (!isUntracked) unknownProtectedSize = true;
        continue;
      }
      if (safe && uncheckedProtectedSizes.has(size)) {
        skipped.add(path);
        continue;
      }
      let sha: string | null = null;
      if (withinBudget && (!isUntracked || size <= MAX_DIFF_FILE_BYTES)) {
        if (isUntracked) untrackedReads += 1;
        sha = await worktreeBlob(full, size, algorithm, deadline);
      }
      if (!sha) {
        skipped.add(path);
        // An unread protected file could still match another file of the same size.
        if (!safe) uncheckedProtectedSizes.add(size);
      } else if (!safe) {
        protectedBlobs.add(sha);
      } else if (protectedBlobs.has(sha)) {
        withheld.add(path);
      }
    }
  }

  const withhold = (path: string, ...shas: (string | undefined)[]) => {
    if (!helperSafePath(path) || shas.some((sha) => sha && !zeroSha(sha) && protectedBlobs.has(sha))) withheld.add(path);
  };
  for (const entry of entries) withhold(entry.path, entry.oldSha, entry.newSha);
  for (const path of untracked) withhold(path);
  const mayShow = (path: string) => !withheld.has(path) && !skipped.has(path);
  return {
    tracked: entries.map((entry) => entry.path).filter(mayShow),
    untracked: untracked.filter(mayShow),
    hidden: [...withheld],
    truncated: skipped.size > 0
  };
}

/** Patch of the permitted tracked paths; copy detection runs only among them. */
async function trackedPatch(cwd: string, command: 'diff' | 'diff-index', range: string, paths: string[], ws: string[], deadline: number) {
  const result = paths.length > 0 ? await gitAsync(cwd, [...diffArgs(command), ...ws, '-C', range, '--', ...paths], deadline) : { ok: true, out: '' };
  return { patch: result.out, truncated: !result.ok };
}

/** Full uncommitted diff of a checkout: tracked changes against HEAD plus
 * untracked files as new-file diffs. Async with one request deadline and a
 * total byte budget; read-only, never stages anything. Chunks are joined
 * without a separator (each already ends in a newline). */
export async function getWorktreeDiff(cwd: string, opts: DiffOptions = {}): Promise<DiffResult> {
  const deadline = opts.deadline ?? Date.now() + DIFF_DEADLINE_MS;
  const ws = opts.whitespace ? ['-w'] : [];
  const branchResult = await gitAsync(cwd, ['branch', '--show-current'], deadline);
  const branch = branchResult.out.trim() || null;
  const listed = await gitAsync(cwd, ['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '-z'], deadline, [0], LISTING);
  if (!listed.ok) throw new Error('git change listing failed or timed out');
  const allowed = await withholdProtected(cwd, deadline, 'diff-index', 'HEAD', ['HEAD'], nulList(listed.out));
  const tracked = await trackedPatch(cwd, 'diff-index', 'HEAD', allowed.tracked, ws, deadline);

  let truncated = allowed.truncated || tracked.truncated;
  let bytes = Buffer.byteLength(tracked.patch);
  const chunks = [tracked.patch];
  for (const path of allowed.untracked) {
    if (Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const size = regularFileSize(join(cwd, path));
    if (size === null || size > MAX_DIFF_FILE_BYTES) {
      // Not a regular file, unreadable or oversized: skipped, never read.
      truncated = true;
      continue;
    }
    const result = await gitAsync(cwd, untrackedDiffArgs(ws, path), deadline, [0, 1]);
    const cost = Buffer.byteLength(result.out);
    if (!result.ok || bytes + cost > MAX_DIFF_PATCH_BYTES) {
      truncated = true;
      continue;
    }
    bytes += cost;
    chunks.push(result.out);
  }
  return { branch, patch: chunks.join(''), truncated, hiddenFiles: hiddenNames(allowed.hidden) };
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

/** Committed branch diff against the review base, filtered like the
 * worktree diff. Never fetches, stages, or pushes. */
export async function getBranchDiff(cwd: string, requestedBase?: string, opts: DiffOptions = {}): Promise<DiffResult & { base: string }> {
  const deadline = opts.deadline ?? Date.now() + DIFF_DEADLINE_MS;
  const branchResult = await gitAsync(cwd, ['branch', '--show-current'], deadline);
  const branch = branchResult.out.trim();
  if (!branch) throw new GitDiffClientError('A named branch is required');
  const { base, ref } = await reviewBaseAsync(cwd, requestedBase, deadline);
  const mergeBase = await gitAsync(cwd, ['merge-base', ref, 'HEAD'], deadline);
  if (!mergeBase.ok) throw new GitDiffClientError(`Branch has no common history with '${base}'`);
  const range = `${ref}...HEAD`;
  const allowed = await withholdProtected(cwd, deadline, 'diff', range, [mergeBase.out.trim(), 'HEAD'], []);
  const diff = await trackedPatch(cwd, 'diff', range, allowed.tracked, opts.whitespace ? ['-w'] : [], deadline);
  return { branch, base, patch: diff.patch, truncated: diff.truncated, hiddenFiles: hiddenNames(allowed.hidden) };
}

/** Committed diff for helper input, excluding credential and environment files. */
export function getReviewChangesForHelper(cwd: string, requestedBase?: string) {
  const { ref } = reviewBase(cwd, requestedBase);
  const changed = nulList(gitOutput(cwd, ['diff', '--name-only', '-z', '--no-renames', `${ref}...HEAD`]));
  const files = changed.filter(helperSafePath);
  return {
    patch: files.length === 0 ? '' : gitOutput(cwd, trackedDiffArgs(['--no-renames'], `${ref}...HEAD`, files)),
    skippedFiles: changed.filter(path => !helperSafePath(path)).slice(0, 100).map(path => path.slice(0, 300))
  };
}

export function getReviewHelperPatch(cwd: string, requestedBase?: string): string {
  return getReviewChangesForHelper(cwd, requestedBase).patch;
}

const prChecksCache = new AsyncTtlCache<string, ChatPrChecksSummary>(DEFAULT_GIT_CACHE_TTL_MS);

/** Pure parser for GitHub `gh pr view --json number,title,url,headRefName,statusCheckRollup`. */
export function parseGhPrChecksJson(raw: string, fallbackBranch: string | null): ChatPrChecksSummary {
  const empty: ChatPrChecksSummary = { prNumber: null, prTitle: null, prUrl: null, branch: fallbackBranch, checks: [], passed: 0, failed: 0, pending: 0 };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== 'object') return empty;
  const rollup = Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [];
  const checks: ChatPrCheckItem[] = [];
  let passed = 0;
  let failed = 0;
  let pending = 0;
  for (const item of rollup) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const name = typeof entry.name === 'string' ? entry.name : typeof entry.context === 'string' ? entry.context : null;
    if (!name) continue;
    const conclusion = typeof entry.conclusion === 'string' ? entry.conclusion.toUpperCase() : '';
    const state = typeof entry.state === 'string' ? entry.state.toUpperCase() : '';
    const statusRaw = typeof entry.status === 'string' ? entry.status.toUpperCase() : '';
    let status: ChatPrCheckItem['status'] = 'pending';
    if (conclusion === 'SUCCESS' || state === 'SUCCESS') {
      status = 'pass';
      passed += 1;
    } else if (
      conclusion === 'FAILURE' || conclusion === 'ERROR' || conclusion === 'TIMED_OUT'
      || conclusion === 'STARTUP_FAILURE' || conclusion === 'ACTION_REQUIRED' || conclusion === 'CANCELLED'
      || state === 'FAILURE' || state === 'ERROR'
    ) {
      status = 'fail';
      failed += 1;
    } else if (conclusion === 'SKIPPED' || conclusion === 'NEUTRAL') {
      status = 'skipped';
    } else if (statusRaw === 'COMPLETED' && !conclusion) {
      status = 'pass';
      passed += 1;
    } else {
      status = 'pending';
      pending += 1;
    }
    const url = typeof entry.detailsUrl === 'string' ? entry.detailsUrl
      : typeof entry.targetUrl === 'string' ? entry.targetUrl : null;
    const workflow = typeof entry.workflowName === 'string' ? entry.workflowName : null;
    checks.push({ name, status, url, workflow });
  }
  return {
    prNumber: typeof parsed.number === 'number' ? parsed.number : null,
    prTitle: typeof parsed.title === 'string' ? parsed.title : null,
    prUrl: typeof parsed.url === 'string' ? parsed.url : null,
    branch: typeof parsed.headRefName === 'string' ? parsed.headRefName : fallbackBranch,
    checks,
    passed,
    failed,
    pending
  };
}

/** Fetches live PR CI check rollup for a branch using `gh pr view`. Degrades
 * cleanly to an empty summary if no PR exists or `gh` is unavailable. */
export async function getPrChecksForBranch(cwd: string, explicitBranch?: string | null): Promise<ChatPrChecksSummary> {
  let branch = explicitBranch?.trim() || null;
  if (!branch) {
    const out = gitInDir(cwd, ['branch', '--show-current']);
    branch = out.ok && out.out.trim() ? out.out.trim() : null;
  }
  if (!branch || branch.startsWith('-')) {
    return { prNumber: null, prTitle: null, prUrl: null, branch: null, checks: [], passed: 0, failed: 0, pending: 0 };
  }
  const cacheKey = `${cwd}\0${branch}`;
  return prChecksCache.get(cacheKey, async () => {
    try {
      const { stdout } = await promisify(execFile)(
        'gh',
        ['pr', 'view', branch!, '--json', 'number,title,url,headRefName,statusCheckRollup'],
        { cwd, timeout: SUBPROCESS_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES }
      );
      return parseGhPrChecksJson(stdout, branch);
    } catch {
      return { prNumber: null, prTitle: null, prUrl: null, branch, checks: [], passed: 0, failed: 0, pending: 0 };
    }
  });
}

function reviewBase(cwd: string, requested?: string): { base: string; ref: string } {
  let base = requested?.trim().replace(/^origin\//, '') ?? '';
  if (base) {
    if (!gitInDir(cwd, ['check-ref-format', '--branch', base]).ok) throw new Error('Invalid base branch');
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
  if (!gitInDir(cwd, ['rev-parse', '--verify', '--quiet', ref]).ok) throw new Error(`Base branch '${base}' is unavailable locally`);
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
  const deadline = opts.deadline ?? Date.now() + DIFF_DEADLINE_MS;
  const mergeBaseResult = await gitAsync(cwd, ['merge-base', ref, 'HEAD'], deadline);
  let patch = '';
  if (mergeBaseResult.ok && mergeBaseResult.out.trim()) {
    const allowed = await withholdProtected(cwd, deadline, 'diff', `${ref}...HEAD`, [mergeBaseResult.out.trim(), 'HEAD'], []);
    const diff = await trackedPatch(cwd, 'diff', `${ref}...HEAD`, allowed.tracked, opts.whitespace ? ['-w'] : [], deadline);
    patch = diff.patch;
  }
  return {
    branch,
    base,
    upstream,
    ahead,
    behind,
    files: changes.files,
    commits,
    changedFiles: nulList(gitOutput(cwd, ['diff', '--name-only', '-z', '--no-renames', `${ref}...HEAD`])).sort(),
    patch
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
